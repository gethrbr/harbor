/**
 * The nightly serve ledger against a real Postgres, each case inside a
 * transaction that is rolled back (the same seam the proof script uses).
 *
 * The run's clock is set in the year 2100 so rows other suites left in the
 * shared database fall outside every window this job reads.
 */

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  FactType,
  PrismaClient,
  type Prisma,
} from '@prisma/client';

import { conventionAtomKey, factAtomKey } from '@/lib/kg/atom-keys';
import logger from '@/lib/utils/logger';
import { rollUpServeLedger } from '@/services/serve-ledger.service';

const root = new PrismaClient();
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2100-01-20T12:00:00.000Z');
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);

class Rollback extends Error {}

async function inRolledBackTx(
  fn: (tx: Prisma.TransactionClient) => Promise<void>
): Promise<void> {
  try {
    await root.$transaction(
      async (tx) => {
        await fn(tx);
        throw new Rollback();
      },
      { timeout: 60_000 }
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

interface Seeded {
  workspaceId: string;
  otherWorkspaceId: string;
  spaceId: string;
  conventionId: string;
  foreignConventionId: string;
  factId: string;
}

async function seed(tx: Prisma.TransactionClient): Promise<Seeded> {
  const tag = Math.random().toString(36).slice(2);
  const user = await tx.user.create({
    data: { email: `ledger-${tag}@example.test`, name: 'Lee Ledger' },
  });
  const ws = await tx.workspace.create({
    data: { name: `ledger-${tag}`, ownerId: user.id },
  });
  const other = await tx.workspace.create({
    data: { name: `ledger-other-${tag}`, ownerId: user.id },
  });
  const space = await tx.space.create({
    data: { name: 'app', workspaceId: ws.id },
  });
  const rule = (
    workspaceId: string,
    body: string
  ): Prisma.ConventionCreateInput => ({
    body,
    category: ConventionCategory.WORKFLOW,
    status: ConventionStatus.ACTIVE,
    scopeLevel: ContextScopeLevel.WORKSPACE,
    workspace: { connect: { id: workspaceId } },
    createdBy: { connect: { id: user.id } },
  });
  const convention = await tx.convention.create({
    data: rule(ws.id, 'Run the linter before a push.'),
  });
  const foreign = await tx.convention.create({
    data: rule(other.id, 'A rule in another workspace.'),
  });
  const fact = await tx.fact.create({
    data: {
      name: 'Deploy day',
      description: 'When deploys go out',
      content: 'Deploys go out on Tuesdays.',
      type: FactType.PROJECT,
      category: ConventionCategory.WORKFLOW,
      status: ConventionStatus.ACTIVE,
      workspaceId: ws.id,
      createdById: user.id,
    },
  });
  return {
    workspaceId: ws.id,
    otherWorkspaceId: other.id,
    spaceId: space.id,
    conventionId: convention.id,
    foreignConventionId: foreign.id,
    factId: fact.id,
  };
}

async function archiveSample(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  occurredAt: Date,
  atomIds: string[],
  extra: { spaceId?: string; archivedAt?: Date } = {}
): Promise<void> {
  await tx.retrievalQuerySample.create({
    data: {
      id: `rqs_${Math.random().toString(36).slice(2)}`,
      workspaceId,
      atomIds,
      occurredAt,
      archivedAt: extra.archivedAt ?? occurredAt,
      spaceId: extra.spaceId ?? null,
    },
  });
}

async function liveLog(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  occurredAt: Date,
  atomIds: string[],
  spaceId: string | null = null
): Promise<void> {
  await tx.sessionRetrievalLog.create({
    data: {
      workspaceId,
      source: 'GET_KNOWLEDGE',
      atomIds,
      occurredAt,
      spaceId,
    },
  });
}

afterAll(async () => {
  await root.$disconnect();
});

function mine(
  summary: Awaited<ReturnType<typeof rollUpServeLedger>>,
  workspaceId: string
): Awaited<ReturnType<typeof rollUpServeLedger>>['results'][number] {
  const result = summary.results.find((row) => row.workspaceId === workspaceId);
  if (!result) throw new Error(`no result for ${workspaceId}`);
  return result;
}

describe('rollUpServeLedger', () => {
  it('claims nothing and resets tracking when capture is off', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await tx.serveTracking.create({
        data: {
          workspaceId: seeded.workspaceId,
          trackingSince: ago(30),
          coveredThrough: ago(1),
        },
      });
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: false,
      });
      expect(summary).toMatchObject({
        captureOff: true,
        captureFlagContradiction: false,
        processed: 0,
        results: [],
      });
      const tracking = await tx.serveTracking.findUniqueOrThrow({
        where: { workspaceId: seeded.workspaceId },
      });
      expect(tracking.trackingSince).toEqual(NOW);
      expect(tracking.lastCaptureOffAt).toEqual(NOW);
      expect(tracking.coveredThrough).toEqual(ago(1));
    });
  });

  it('flags a capture flag that reads off while rows are still landing', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await liveLog(tx, seeded.workspaceId, ago(0.5), []);
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: false,
      });
      expect(summary.captureFlagContradiction).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('KG_SESSION_CAPTURE_ENABLED reads false')
      );
    });
  });

  it('on first sight, stamps the latest serve of each rule, memory and Space and claims back to the archive', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await archiveSample(
        tx,
        seeded.workspaceId,
        ago(5),
        [
          conventionAtomKey(seeded.conventionId),
          factAtomKey(seeded.factId),
          'ka_doc_not-a-rule',
          // A rule of another workspace named here must not be stamped.
          conventionAtomKey(seeded.foreignConventionId),
        ],
        { spaceId: seeded.spaceId }
      );
      await liveLog(tx, seeded.workspaceId, ago(1), [
        conventionAtomKey(seeded.conventionId),
      ]);
      // A recall that matched nothing still proves the Space was worked in.
      await liveLog(tx, seeded.workspaceId, ago(0.5), [], seeded.spaceId);

      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(summary.captureOff).toBe(false);
      const result = mine(summary, seeded.workspaceId);
      expect(result).toMatchObject({
        state: 'first-sight',
        conventionsAdvanced: 1,
        memoriesAdvanced: 1,
        spacesAdvanced: 1,
        trackingSince: ago(5),
        coveredThrough: ago(1),
      });

      const convention = await tx.convention.findUniqueOrThrow({
        where: { id: seeded.conventionId },
      });
      expect(convention.lastServedAt).toEqual(ago(1));
      const fact = await tx.fact.findUniqueOrThrow({
        where: { id: seeded.factId },
      });
      expect(fact.lastServedAt).toEqual(ago(5));
      const space = await tx.space.findUniqueOrThrow({
        where: { id: seeded.spaceId },
      });
      expect(space.lastRecallAt).toEqual(ago(0.5));
      const foreign = await tx.convention.findUniqueOrThrow({
        where: { id: seeded.foreignConventionId },
      });
      expect(foreign.lastServedAt).toBeNull();

      // The next night is steady and moves nothing that already moved.
      const next = new Date(NOW.getTime() + DAY);
      const again = await rollUpServeLedger(tx, {
        now: next,
        captureEnabled: true,
      });
      expect(mine(again, seeded.workspaceId)).toMatchObject({
        state: 'steady',
        conventionsAdvanced: 0,
        memoriesAdvanced: 0,
        spacesAdvanced: 0,
        trackingSince: ago(5),
      });
    });
  });

  it('starts tracking at the run for a workspace with no archive at all', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(mine(summary, seeded.otherWorkspaceId)).toMatchObject({
        state: 'first-sight',
        trackingSince: NOW,
      });
    });
  });

  it('stays steady and quiet for a watched workspace with no traffic', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await tx.serveTracking.create({
        data: {
          workspaceId: seeded.workspaceId,
          trackingSince: ago(40),
          coveredThrough: ago(2),
        },
      });
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(mine(summary, seeded.workspaceId)).toMatchObject({
        state: 'steady-quiet',
        trackingSince: ago(40),
        coveredThrough: ago(1),
      });
    });
  });

  it('resets to the run when a missed stretch has no archive to vouch for it', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await tx.serveTracking.create({
        data: {
          workspaceId: seeded.workspaceId,
          trackingSince: ago(40),
          coveredThrough: ago(10),
        },
      });
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      // Forward-only: the later of the old start and the run.
      expect(mine(summary, seeded.workspaceId)).toMatchObject({
        state: 'gap-unmeasurable',
        trackingSince: NOW,
      });
    });
  });

  it('keeps the window when the archive covers a missed stretch', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await tx.serveTracking.create({
        data: {
          workspaceId: seeded.workspaceId,
          trackingSince: ago(40),
          coveredThrough: ago(10),
        },
      });
      for (let day = 12; day >= 2; day -= 1) {
        await archiveSample(tx, seeded.workspaceId, ago(day), [
          conventionAtomKey(seeded.conventionId),
        ]);
      }
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(mine(summary, seeded.workspaceId)).toMatchObject({
        state: 'gap-covered',
        trackingSince: ago(40),
        conventionsAdvanced: 1,
      });
      const convention = await tx.convention.findUniqueOrThrow({
        where: { id: seeded.conventionId },
      });
      expect(convention.lastServedAt).toEqual(ago(2));
    });
  });

  it('claims only from where the archive starts when it starts after the gap', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await tx.serveTracking.create({
        data: {
          workspaceId: seeded.workspaceId,
          trackingSince: ago(40),
          coveredThrough: ago(10),
        },
      });
      await archiveSample(tx, seeded.workspaceId, ago(6), []);
      await archiveSample(tx, seeded.workspaceId, ago(5), []);
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(mine(summary, seeded.workspaceId)).toMatchObject({
        state: 'gap-partial',
        trackingSince: ago(6),
      });
    });
  });

  it('does not vouch for days before a hole in the archiver run', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      // Archived 20 days ago, then nothing until 4 days ago: a 16 day hole.
      await archiveSample(tx, seeded.workspaceId, ago(20), []);
      await archiveSample(tx, seeded.workspaceId, ago(4), [], {
        archivedAt: new Date('2100-01-16T03:00:00.000Z'),
      });
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(mine(summary, seeded.workspaceId)).toMatchObject({
        state: 'first-sight',
        trackingSince: new Date('2100-01-16T00:00:00.000Z'),
      });
    });
  });

  it('reopens the window at the run once capture comes back', async () => {
    await inRolledBackTx(async (tx) => {
      const seeded = await seed(tx);
      await tx.serveTracking.create({
        data: {
          workspaceId: seeded.workspaceId,
          trackingSince: ago(40),
          coveredThrough: ago(2),
          lastCaptureOffAt: ago(1),
        },
      });
      const summary = await rollUpServeLedger(tx, {
        now: NOW,
        captureEnabled: true,
      });
      expect(mine(summary, seeded.workspaceId)).toMatchObject({
        state: 'capture-resumed',
        trackingSince: NOW,
      });
      const tracking = await tx.serveTracking.findUniqueOrThrow({
        where: { workspaceId: seeded.workspaceId },
      });
      expect(tracking.lastCaptureOffAt).toBeNull();
    });
  });

  it('reads the capture flag from the environment when not given', async () => {
    const before = process.env.KG_SESSION_CAPTURE_ENABLED;
    process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
    try {
      await inRolledBackTx(async (tx) => {
        const summary = await rollUpServeLedger(tx, { now: NOW });
        expect(summary.captureOff).toBe(true);
      });
    } finally {
      if (before === undefined) delete process.env.KG_SESSION_CAPTURE_ENABLED;
      else process.env.KG_SESSION_CAPTURE_ENABLED = before;
    }
  });
});
