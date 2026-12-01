import {
  ContextOutboxKind,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  PrismaClient,
  type Prisma,
} from '@prisma/client';

const holder: { current: Prisma.TransactionClient | null } = { current: null };
jest.mock('@/lib/utils/db', () => ({
  get prisma() {
    return holder.current;
  },
}));

const enqueue = jest.fn();
const bump = jest.fn();
const services: Record<string, unknown> = {};
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: new Proxy(
    {},
    {
      get: (_target, name: string) => () => {
        if (!(name in services)) {
          throw new Error(`serviceRegistry.${name} is not wired in this test`);
        }
        return services[name];
      },
    }
  ),
}));

import { ConventionService } from '@/services/convention.service';

const root = new PrismaClient();
class Rollback extends Error {}

async function inRolledBackTx(
  fn: (
    tx: Prisma.TransactionClient,
    conventions: ConventionService
  ) => Promise<void>
): Promise<void> {
  try {
    await root.$transaction(
      async (tx) => {
        holder.current = tx;
        services.getContextOutboxService = { enqueue };
        services.getContextVersionService = { bump };
        await fn(tx, new ConventionService());
        throw new Rollback();
      },
      { timeout: 30_000 }
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    holder.current = null;
    for (const key of Object.keys(services)) delete services[key];
  }
}

async function seedRule(
  tx: Prisma.TransactionClient,
  rule: { autoProvisional: boolean; status?: ConventionStatus }
): Promise<{ workspaceId: string; conventionId: string }> {
  const tag = Math.random().toString(36).slice(2);
  const owner = await tx.user.create({
    data: { email: `mark-reviewed-${tag}@example.test` },
  });
  const ws = await tx.workspace.create({
    data: { name: 'mark-reviewed', ownerId: owner.id },
  });
  const convention = await tx.convention.create({
    data: {
      workspaceId: ws.id,
      createdById: owner.id,
      category: ConventionCategory.OTHER,
      body: 'Run the migrations before the seed script.',
      status: rule.status ?? ConventionStatus.ACTIVE,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      autoApproved: true,
      autoProvisional: rule.autoProvisional,
    },
  });
  return { workspaceId: ws.id, conventionId: convention.id };
}

/** Let the fire-and-forget KG hook enqueue before asserting on it. */
const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue(undefined);
  bump.mockReset().mockResolvedValue(undefined);
});

afterAll(async () => {
  await root.$disconnect();
});

describe('a person marks a live agent rule reviewed', () => {
  it('clears the provisional state, stamps the review and re-upserts the atom without it', async () => {
    await inRolledBackTx(async (tx, conventions) => {
      const { workspaceId, conventionId } = await seedRule(tx, {
        autoProvisional: true,
      });

      const reviewed = await conventions.markReviewed(
        conventionId,
        workspaceId
      );
      await flush();

      expect(reviewed?.autoProvisional).toBe(false);
      const row = await tx.convention.findUniqueOrThrow({
        where: { id: conventionId },
      });
      expect(row.autoProvisional).toBe(false);
      expect(row.lastReviewedAt).toBeInstanceOf(Date);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: ContextOutboxKind.CONVENTION_UPSERT,
          payload: expect.objectContaining({
            conventionId,
            autoProvisional: false,
          }),
        })
      );
    });
  });

  it('is a no-op on a rule that already graduated or was never an agent rule', async () => {
    await inRolledBackTx(async (tx, conventions) => {
      const { workspaceId, conventionId } = await seedRule(tx, {
        autoProvisional: false,
      });

      expect(
        await conventions.markReviewed(conventionId, workspaceId)
      ).toBeNull();
      await flush();
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it('does not bring an archived rule back into recall', async () => {
    await inRolledBackTx(async (tx, conventions) => {
      const { workspaceId, conventionId } = await seedRule(tx, {
        autoProvisional: true,
        status: ConventionStatus.ARCHIVED,
      });

      expect(
        await conventions.markReviewed(conventionId, workspaceId)
      ).toBeNull();
      await flush();
      expect(enqueue).not.toHaveBeenCalled();
      const row = await tx.convention.findUniqueOrThrow({
        where: { id: conventionId },
      });
      expect(row.autoProvisional).toBe(true);
    });
  });

  it('cannot reach a rule in another workspace', async () => {
    await inRolledBackTx(async (tx, conventions) => {
      const { conventionId } = await seedRule(tx, { autoProvisional: true });
      const other = await seedRule(tx, { autoProvisional: true });

      expect(
        await conventions.markReviewed(conventionId, other.workspaceId)
      ).toBeNull();
    });
  });
});
