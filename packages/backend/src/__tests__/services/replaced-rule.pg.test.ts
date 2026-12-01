/**
 * Against a real Postgres: a rule replaced by a settled
 * conflict reaches the CLI sessions that were served it, and its winner says
 * what it replaced.
 *
 * Every leg here is a query a mock would only echo back: the propagator's
 * UNION is raw SQL, the owner check reads a log the hooks write, and the
 * winner's line comes from a row another transaction wrote. Everything runs in
 * a transaction that is rolled back.
 */

import {
  ConflictDetector,
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  PrismaClient,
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

// The propagator's last step asks caching clients to refetch; it has its own suite.
const bump = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: { getContextVersionService: () => ({ bump }) },
}));

import { conventionAtomKey } from '@/lib/kg/atom-keys';
import { countSessionsForAtomKey } from '@/lib/kg/injection-footprint';
import type { ConventionManifestEntry } from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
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

const SETTLED = new Date('2026-10-05T10:00:00.000Z');
const JEST = 'Use Jest for unit tests.';
const VITEST = 'Use Vitest for unit tests.';

interface Seeded {
  workspaceId: string;
  ownerId: string;
  otherId: string;
  loserId: string;
  winnerId: string;
  conflictId: string;
}

/** The pair a person settled: Jest archived, Vitest live. */
async function seedSettledPair(tx: Prisma.TransactionClient): Promise<Seeded> {
  const tag = Math.random().toString(36).slice(2);
  const owner = await tx.user.create({
    data: { email: `replaced-rule-owner-${tag}@example.test` },
  });
  const other = await tx.user.create({
    data: { email: `replaced-rule-other-${tag}@example.test` },
  });
  const ws = await tx.workspace.create({
    data: { name: 'replaced-rule-pg', ownerId: owner.id },
  });
  const rule = (body: string, status: ConventionStatus) =>
    tx.convention.create({
      data: {
        workspaceId: ws.id,
        createdById: owner.id,
        category: ConventionCategory.WORKFLOW,
        body,
        status,
      },
    });
  const loser = await rule(JEST, ConventionStatus.ARCHIVED);
  const winner = await rule(VITEST, ConventionStatus.ACTIVE);
  const conflict = await tx.atomConflict.create({
    data: {
      workspaceId: ws.id,
      incumbentId: loser.id,
      challengerId: winner.id,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      detector: ConflictDetector.LLM,
      resolution: ConflictResolution.KEEP_CHALLENGER,
      supersededAtomId: loser.id,
      resolvedAt: SETTLED,
    },
  });
  return {
    workspaceId: ws.id,
    ownerId: owner.id,
    otherId: other.id,
    loserId: loser.id,
    winnerId: winner.id,
    conflictId: conflict.id,
  };
}

/** What a hook's recall writes: the session, its person and the keys served. */
function served(
  tx: Prisma.TransactionClient,
  s: Seeded,
  sessionId: string | null,
  atomIds: string[]
) {
  return tx.sessionRetrievalLog.create({
    data: {
      workspaceId: s.workspaceId,
      userId: s.ownerId,
      sessionId,
      source: 'SESSION_BUNDLE',
      atomIds,
      ordinals: atomIds.map((_, i) => i + 1),
    },
  });
}

afterAll(async () => {
  await root.$disconnect();
});

describe('a replaced rule reaches the CLI sessions that used it', () => {
  it('stamps a receipt for a hook session served the replaced rule, and only that one', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seedSettledPair(tx);
      const loserKey = conventionAtomKey(s.loserId);
      await served(tx, s, 'cli-served', [loserKey]);
      await served(tx, s, 'cli-elsewhere', ['ka_conv_unrelated']);
      // A serve with no session (an MCP read) has nobody to tell.
      await served(tx, s, null, [loserKey]);

      expect(
        await countSessionsForAtomKey(
          tx as unknown as PrismaClient,
          s.workspaceId,
          loserKey
        )
      ).toBe(1);

      await new SupersedePropagatorService().propagate({
        workspaceId: s.workspaceId,
        supersededAtomId: s.loserId,
        winnerAtomId: s.winnerId,
        conflictId: s.conflictId,
      });

      const receipts = await tx.sessionContextCorrection.findMany({
        where: { workspaceId: s.workspaceId },
      });
      expect(receipts.map((r) => r.sessionId)).toEqual(['cli-served']);
      expect(receipts[0]).toMatchObject({
        supersededAtomId: s.loserId,
        winnerAtomId: s.winnerId,
        seenAt: null,
      });
      const conflict = await tx.atomConflict.findUniqueOrThrow({
        where: { id: s.conflictId },
      });
      expect(conflict.affectedSessionCount).toBe(1);
    });
  });

  it("is the session owner's to read: another user gets nothing and leaves it unseen", async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seedSettledPair(tx);
      await served(tx, s, 'cli-served', [conventionAtomKey(s.loserId)]);
      await new SupersedePropagatorService().propagate({
        workspaceId: s.workspaceId,
        supersededAtomId: s.loserId,
        winnerAtomId: s.winnerId,
        conflictId: s.conflictId,
      });
      const svc = new RecommendationService();
      const read = (userId: string) =>
        svc.readSessionContextCorrections({
          workspaceId: s.workspaceId,
          sessionId: 'cli-served',
          ownerUserId: userId,
        });

      expect(await read(s.otherId)).toEqual([]);
      expect(
        await tx.sessionContextCorrection.count({
          where: { workspaceId: s.workspaceId, seenAt: null },
        })
      ).toBe(1);

      expect(await read(s.ownerId)).toMatchObject([
        { supersededBody: JEST, winnerBody: VITEST },
      ]);
      // Once: the next prompt is not told again.
      expect(await read(s.ownerId)).toEqual([]);
    });
  });
});

describe("the winner's atom carries what it replaced", () => {
  // Jest pins the legacy object store (`jest-env-bootstrap.js`); production
  // writes atoms to Postgres, and that is the write under test.
  const pinned = process.env.KG_PG_SOURCE_OF_TRUTH;
  beforeAll(() => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
  });
  afterAll(() => {
    process.env.KG_PG_SOURCE_OF_TRUTH = pinned;
  });

  async function upsert(
    s: Seeded,
    conventionId: string,
    body: string
  ): Promise<void> {
    const kg = new KnowledgeGraphService({} as never);
    // No network in this suite: a missing vector is the backfill's job.
    jest
      .spyOn(
        kg as unknown as { embedAtomBody: () => Promise<object> },
        'embedAtomBody'
      )
      .mockResolvedValue({});
    await kg.upsertConventionAtom({
      conventionId,
      body,
      category: ConventionCategory.WORKFLOW,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      workspaceId: s.workspaceId,
    });
  }

  async function entryOf(
    tx: Prisma.TransactionClient,
    conventionId: string
  ): Promise<ConventionManifestEntry> {
    const atom = await tx.kgAtom.findFirstOrThrow({
      where: { id: conventionAtomKey(conventionId) },
    });
    return atom.body as unknown as ConventionManifestEntry;
  }

  it('reads the settled conflict it won: the rule it replaced and the day it was settled', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seedSettledPair(tx);

      await upsert(s, s.winnerId, VITEST);

      expect((await entryOf(tx, s.winnerId)).replaces).toEqual({
        body: JEST,
        since: SETTLED.toISOString(),
      });
    });
  });

  it('carries nothing for a rule that replaced nothing, or lost its conflict', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seedSettledPair(tx);
      const kept = await tx.convention.create({
        data: {
          workspaceId: s.workspaceId,
          createdById: s.ownerId,
          category: ConventionCategory.WORKFLOW,
          body: 'Use pnpm for installs.',
        },
      });
      // A challenger that lost names no loser, and must not read as a winner.
      await tx.atomConflict.create({
        data: {
          workspaceId: s.workspaceId,
          incumbentId: s.winnerId,
          challengerId: kept.id,
          scopeLevel: ContextScopeLevel.WORKSPACE,
          detector: ConflictDetector.LLM,
          resolution: ConflictResolution.KEEP_INCUMBENT,
          resolvedAt: SETTLED,
        },
      });

      await upsert(s, kept.id, 'Use pnpm for installs.');

      expect(await entryOf(tx, kept.id)).not.toHaveProperty('replaces');
    });
  });
});
