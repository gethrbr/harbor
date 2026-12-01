import {
  ConflictDecider,
  ConflictDetector,
  ConflictEntityType,
  ConflictLabel,
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  PrismaClient,
  RecommendationStatus,
  RecommendationType,
  type Prisma,
} from '@prisma/client';

const holder: { current: Prisma.TransactionClient | null } = { current: null };
let savepoints = 0;
jest.mock('@/lib/utils/db', () => ({
  get prisma() {
    const tx = holder.current;
    if (!tx) return null;
    return new Proxy(tx, {
      get: (target, prop) =>
        prop === '$transaction'
          ? async (
              fn: (inner: Prisma.TransactionClient) => Promise<unknown>
            ) => {
              const name = `svc_tx_${++savepoints}`;
              await target.$executeRawUnsafe(`SAVEPOINT ${name}`);
              try {
                const result = await fn(target);
                await target.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
                return result;
              } catch (err) {
                await target.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
                throw err;
              }
            }
          : Reflect.get(target, prop),
    });
  },
}));

// The real outbox, audit and version writers, built at call time so each one
// holds the open transaction. The KG hooks and the inbox sweep have suites of
// their own.
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextOutboxService: () =>
      new (jest.requireActual(
        '@/services/context-outbox.service'
      ).ContextOutboxService)(),
    getContextEventService: () =>
      new (jest.requireActual(
        '@/services/context-event.service'
      ).ContextEventService)(),
    getContextVersionService: () =>
      new (jest.requireActual(
        '@/services/context-version.service'
      ).ContextVersionService)(),
    getKnowledgeGraphService: () => ({
      recordReviewCatch: jest.fn(),
      onConventionUpserted: jest.fn(),
    }),
    getUserNotificationsService: () => ({
      markSettledConflictNoticesRead: async () => 0,
    }),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { RecommendationService } from '@/services/recommendation.service';

const root = new PrismaClient();

class Rollback extends Error {}

async function inRolledBackTx(
  fn: (tx: Prisma.TransactionClient) => Promise<void>
): Promise<void> {
  try {
    await root.$transaction(
      async (tx) => {
        holder.current = tx;
        await fn(tx);
        throw new Rollback();
      },
      { timeout: 30_000 }
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    holder.current = null;
  }
}

const OLD_RULE = 'Account deletion removes the User row.';
const NEW_RULE =
  'Account deletion never deletes the User row: it anonymises it in place.';

interface Seeded {
  workspaceId: string;
  userId: string;
  incumbentId: string;
  recId: string;
  conflictId: string;
}

/** One live rule, one pending capture contradicting it, the ROUTED pair. */
async function seed(tx: Prisma.TransactionClient): Promise<Seeded> {
  const tag = Math.random().toString(36).slice(2);
  const user = await tx.user.create({
    data: { email: `orphan-conflict-${tag}@example.test`, name: 'Dana Cohen' },
  });
  const ws = await tx.workspace.create({
    data: { name: 'orphan-conflict-pg', ownerId: user.id },
  });
  const incumbent = await tx.convention.create({
    data: {
      workspaceId: ws.id,
      createdById: user.id,
      category: ConventionCategory.OTHER,
      body: OLD_RULE,
    },
  });
  const rec = await tx.recommendation.create({
    data: {
      workspaceId: ws.id,
      type: RecommendationType.CONVENTION,
      category: ConventionCategory.OTHER,
      body: NEW_RULE,
    },
  });
  const conflict = await tx.atomConflict.create({
    data: {
      workspaceId: ws.id,
      entityType: ConflictEntityType.CONVENTION,
      incumbentId: incumbent.id,
      challengerRecommendationId: rec.id,
      label: ConflictLabel.CONTRADICTS,
      resolution: ConflictResolution.ROUTED,
      decidedBy: ConflictDecider.LADDER_RECENCY,
      detector: ConflictDetector.LLM,
      scopeLevel: ContextScopeLevel.WORKSPACE,
    },
  });
  return {
    workspaceId: ws.id,
    userId: user.id,
    incumbentId: incumbent.id,
    recId: rec.id,
    conflictId: conflict.id,
  };
}

afterAll(async () => {
  await root.$disconnect();
});

describe('Approve on a proposal whose conflict partner is gone', () => {
  it('approves it, and closes the pair without claiming it retired anything', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      // The old rule leaves some other way: archived on /knowledge.
      await tx.convention.update({
        where: { id: s.incumbentId },
        data: { status: ConventionStatus.ARCHIVED },
      });

      const result = await new RecommendationService().approve(
        s.recId,
        s.workspaceId,
        s.userId
      );

      const rec = await tx.recommendation.findUniqueOrThrow({
        where: { id: s.recId },
      });
      expect(rec.status).toBe(RecommendationStatus.APPROVED);
      const minted = await tx.convention.findUniqueOrThrow({
        where: { id: result.conventionId ?? '' },
      });
      expect(minted).toMatchObject({
        body: NEW_RULE,
        status: ConventionStatus.ACTIVE,
      });

      const conflict = await tx.atomConflict.findUniqueOrThrow({
        where: { id: s.conflictId },
      });
      expect(conflict.resolution).toBe(ConflictResolution.KEEP_CHALLENGER);
      expect(conflict.resolvedAt).not.toBeNull();
      expect(conflict.resolvedById).toBe(s.userId);
      // Nobody decided this pair, and it retired nothing: /knowledge must not
      // say the new rule replaced the old one, and the rubber-stamp telemetry
      // must not count a decision.
      expect(conflict.decidedBy).toBe(ConflictDecider.LADDER_RECENCY);
      expect(conflict.supersededAtomId).toBeNull();
      expect(
        await tx.atomRetirement.count({
          where: { workspaceId: s.workspaceId },
        })
      ).toBe(0);
    });
  });

  it('still retires a live old rule through the pair, as the card would', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);

      const result = await new RecommendationService().approve(
        s.recId,
        s.workspaceId,
        s.userId
      );

      const old = await tx.convention.findUniqueOrThrow({
        where: { id: s.incumbentId },
      });
      expect(old.status).toBe(ConventionStatus.ARCHIVED);
      const conflict = await tx.atomConflict.findUniqueOrThrow({
        where: { id: s.conflictId },
      });
      expect(conflict).toMatchObject({
        resolution: ConflictResolution.KEEP_CHALLENGER,
        decidedBy: ConflictDecider.OWNER,
        supersededAtomId: s.incumbentId,
        challengerId: result.conventionId,
      });
    });
  });
});
