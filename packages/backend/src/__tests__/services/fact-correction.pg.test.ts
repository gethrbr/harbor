/**
 * Against a real Postgres: a person's correction replaces a fact, and a
 * session that was served the fact is told.
 *
 * The chain: the pair is filed as the person's
 * (`personStated`), settled through the keep-new button's own path, the fact
 * is archived on its own table with its receipt, the propagation names it by
 * its `ka_tmem_` key, and the session's next read quotes the fact's text.
 * Each leg is a query a mock would echo back: the reader's two tables, the
 * guarded archive, the propagator's raw UNION and the receipt join. Everything
 * runs in a transaction that is rolled back.
 */

import {
  ConflictResolution,
  ContextOutboxKind,
  ConventionCategory,
  ConventionStatus,
  PrismaClient,
  RecommendationStatus,
  FactType,
  type Prisma,
} from '@prisma/client';

const holder: { current: Prisma.TransactionClient | null } = { current: null };
jest.mock('@/lib/utils/db', () => ({
  // The services open their own `$transaction`, which a transaction client
  // does not have. Running it inline on the open one keeps it inside the
  // rollback.
  get prisma() {
    const tx = holder.current;
    if (!tx) return null;
    return new Proxy(tx, {
      get: (target, prop) =>
        prop === '$transaction'
          ? (fn: (inner: Prisma.TransactionClient) => Promise<unknown>) =>
              fn(target)
          : Reflect.get(target, prop),
    });
  },
}));

// The real outbox, audit and version writers, built at call time so each one
// holds the open transaction. The KG's negative signal and the inbox sweep
// have suites of their own.
const recordReviewCatch = jest.fn();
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
    getKnowledgeGraphService: () => ({ recordReviewCatch }),
    getUserNotificationsService: () => ({
      markSettledConflictNoticesRead: async () => 0,
    }),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { factAtomKey } from '@/lib/kg/atom-keys';
import { RecommendationService } from '@/services/recommendation.service';
import { SupersedePropagatorService } from '@/services/supersede-propagator.service';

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

const OLD_FACT =
  'Stealth lasts until 2026-11-01: no public posts about Harbor.';
const CORRECTION =
  'Stealth is over as of 2026-10-11: post about Harbor freely.';

interface Seeded {
  workspaceId: string;
  personId: string;
  factId: string;
  challengerId: string;
}

async function seed(tx: Prisma.TransactionClient): Promise<Seeded> {
  const tag = Math.random().toString(36).slice(2);
  const person = await tx.user.create({
    data: { email: `fact-correction-${tag}@example.test`, name: 'Dana Cohen' },
  });
  const ws = await tx.workspace.create({
    data: { name: 'fact-correction-pg', ownerId: person.id },
  });
  const fact = await tx.fact.create({
    data: {
      workspaceId: ws.id,
      createdById: person.id,
      name: 'Stealth',
      description: OLD_FACT,
      content: OLD_FACT,
      type: FactType.PROJECT,
      category: ConventionCategory.OTHER,
      status: ConventionStatus.ACTIVE,
    },
  });
  const challenger = await tx.recommendation.create({
    data: { workspaceId: ws.id, body: CORRECTION },
  });
  return {
    workspaceId: ws.id,
    personId: person.id,
    factId: fact.id,
    challengerId: challenger.id,
  };
}

afterAll(async () => {
  await root.$disconnect();
});

describe("a person's correction replaces a fact", () => {
  it('archives the fact, leaves its receipt, and tells the session that was served it', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const factKey = factAtomKey(s.factId);
      // What a hook's recall wrote when session B was served the fact.
      await tx.sessionRetrievalLog.create({
        data: {
          workspaceId: s.workspaceId,
          userId: s.personId,
          sessionId: 'session-b',
          source: 'SESSION_BUNDLE',
          atomIds: [factKey],
          ordinals: [1],
        },
      });

      // Session A: the capture path's two calls (`replaceWithCorrection`).
      const svc = new RecommendationService();
      const filed = await svc.recordAutoContradiction({
        workspaceId: s.workspaceId,
        challengerRecommendationId: s.challengerId,
        incumbentAtomId: s.factId,
        incumbentEntityType: 'FACT',
        personStated: true,
        notify: false,
      });
      expect(filed?.resolution).toBe(ConflictResolution.ROUTED);
      const resolved = await svc.resolveRoutedConflict({
        conflictId: filed?.conflictId ?? '',
        workspaceId: s.workspaceId,
        resolvedById: s.personId,
        action: 'KEEP_CHALLENGER',
      });

      // The fact left recall; the correction is the rule served now.
      const fact = await tx.fact.findUniqueOrThrow({
        where: { id: s.factId },
      });
      expect(fact.status).toBe(ConventionStatus.ARCHIVED);
      const winner = await tx.convention.findUniqueOrThrow({
        where: { id: resolved.conventionId ?? '' },
      });
      expect(winner).toMatchObject({
        body: CORRECTION,
        status: ConventionStatus.ACTIVE,
      });
      const challenger = await tx.recommendation.findUniqueOrThrow({
        where: { id: s.challengerId },
      });
      expect(challenger.status).toBe(RecommendationStatus.APPROVED);

      // /knowledge's receipt: on the fact's row, as a correction, by name.
      const receipt = await tx.atomRetirement.findFirstOrThrow({
        where: { workspaceId: s.workspaceId, atomId: factKey },
      });
      expect(receipt).toMatchObject({
        factId: s.factId,
        conventionId: null,
        cause: 'supersession',
        signalKind: 'person_correction',
        signalRef: winner.id,
      });
      expect(receipt.evidence).toMatch(/^Dana Cohen corrected it/);

      // The revoke takes it out of the graph as a fact, not as a rule.
      const outbox = await tx.contextOutboxEvent.findMany({
        where: { workspaceId: s.workspaceId },
      });
      const kinds = outbox.map((e) => e.kind);
      expect(kinds).toContain(ContextOutboxKind.FACT_REVOKE);
      const propagation = outbox.find(
        (e) => e.kind === ContextOutboxKind.ATOM_SUPERSEDE_PROPAGATE
      );
      expect(propagation?.payload).toMatchObject({
        supersededAtomId: s.factId,
        supersededEntityType: 'FACT',
      });

      // The worker drains it: session B is stamped by the fact's own key.
      await new SupersedePropagatorService().propagate(
        propagation?.payload as Prisma.JsonObject
      );

      // Session B's next prompt reads the old fact's words and the new rule.
      const told = await svc.readSessionContextCorrections({
        workspaceId: s.workspaceId,
        sessionId: 'session-b',
        ownerUserId: s.personId,
      });
      expect(told).toEqual([
        expect.objectContaining({
          supersededAtomId: s.factId,
          supersededBody: OLD_FACT,
          winnerBody: CORRECTION,
        }),
      ]);
    });
  });
});
