/**
 * Two nightly jobs, on fakes of the database and the services they call:
 * the KG-to-Postgres reconcile (which workspaces it skips, reconciles and
 * stamps) and the staging corroboration (which chunks it promotes, and that it
 * expires old ones either way).
 */
const findManyStates = jest.fn();
const findManyWorkspaces = jest.fn();
const findUniqueState = jest.fn();
const upsertState = jest.fn();
const findUniqueWorkspace = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    kgReconcileState: {
      findMany: (...a: unknown[]) => findManyStates(...a),
      findUnique: (...a: unknown[]) => findUniqueState(...a),
      upsert: (...a: unknown[]) => upsertState(...a),
    },
    workspace: {
      findMany: (...a: unknown[]) => findManyWorkspaces(...a),
      findUnique: (...a: unknown[]) => findUniqueWorkspace(...a),
    },
  },
}));

const kg = {
  getWorkspaceReconcileWatermark: jest.fn(),
  reconcileWorkspaceToDb: jest.fn(),
  findCorroboratingTaskAtoms: jest.fn(),
};
const staging = {
  listUnresolved: jest.fn(),
  expireOldChunks: jest.fn(),
  promoteChunk: jest.fn(),
};
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => kg,
    getStagingService: () => staging,
  },
}));

const trackKgEvent = jest.fn();
jest.mock('@/lib/utils/kg-telemetry', () => ({
  trackKgEvent: (...a: unknown[]) => trackKgEvent(...a),
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runKgPgReconcileJob } from '@/jobs/kg-pg-reconcile.job';
import { runStagingCorroborationJob } from '@/jobs/staging-corroboration.job';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('runKgPgReconcileJob', () => {
  beforeEach(() => {
    findManyStates.mockResolvedValue([
      {
        workspaceId: 'ws-recent',
        lastReconciledAt: new Date('2026-12-10T00:00:00Z'),
      },
      {
        workspaceId: 'ws-old',
        lastReconciledAt: new Date('2026-11-01T00:00:00Z'),
      },
    ]);
    findManyWorkspaces.mockResolvedValue([
      { id: 'ws-recent' },
      { id: 'ws-old' },
      { id: 'ws-new' },
    ]);
    kg.reconcileWorkspaceToDb.mockResolvedValue({
      missingUpserts: 2,
      extraRevokes: 1,
    });
    upsertState.mockResolvedValue({});
  });

  it('rolling: skips a workspace whose watermark has not moved, or that never had data', async () => {
    kg.getWorkspaceReconcileWatermark.mockImplementation(async (id: string) =>
      id === 'ws-new' ? null : `etag-${id}`
    );
    findUniqueState.mockImplementation(
      async ({ where }: { where: { workspaceId: string } }) =>
        where.workspaceId === 'ws-recent'
          ? { lastEtag: 'etag-ws-recent', lastReconciledAt: new Date() }
          : where.workspaceId === 'ws-old'
            ? { lastEtag: 'etag-stale', lastReconciledAt: new Date() }
            : null
    );

    const summary = await runKgPgReconcileJob('rolling');

    expect(summary).toMatchObject({
      mode: 'rolling',
      workspacesScanned: 3,
      workspacesReconciled: 1,
      workspacesSkipped: 2,
      totalMissingUpserts: 2,
      totalExtraRevokes: 1,
      errors: 0,
      capped: false,
    });
    expect(kg.reconcileWorkspaceToDb).toHaveBeenCalledWith({
      workspaceId: 'ws-old',
      includeSpaces: false,
    });
    expect(upsertState).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: 'ws-old' },
        update: expect.objectContaining({ lastEtag: 'etag-ws-old' }),
      })
    );
  });

  it('full: reconciles every workspace with its Spaces, least recently reconciled first', async () => {
    kg.getWorkspaceReconcileWatermark.mockResolvedValue('etag');

    const summary = await runKgPgReconcileJob('full');

    expect(summary.workspacesReconciled).toBe(3);
    expect(summary.totalMissingUpserts).toBe(6);
    expect(
      kg.reconcileWorkspaceToDb.mock.calls.map(
        (c: [{ workspaceId: string }]) => c[0].workspaceId
      )
    ).toEqual(['ws-new', 'ws-old', 'ws-recent']);
    expect(kg.reconcileWorkspaceToDb).toHaveBeenCalledWith({
      workspaceId: 'ws-new',
      includeSpaces: true,
    });
  });

  it('counts a workspace that fails and goes on to the next', async () => {
    kg.getWorkspaceReconcileWatermark.mockResolvedValue('etag');
    kg.reconcileWorkspaceToDb
      .mockRejectedValueOnce(new Error('store unreachable'))
      .mockResolvedValue({ missingUpserts: 0, extraRevokes: 0 });

    const summary = await runKgPgReconcileJob('full');

    expect(summary.errors).toBe(1);
    expect(summary.workspacesReconciled).toBe(2);
  });

  it('caps a full run at 2000 workspaces and says so', async () => {
    findManyStates.mockResolvedValue([]);
    findManyWorkspaces.mockResolvedValue(
      Array.from({ length: 2001 }, (_, i) => ({ id: `ws-${i}` }))
    );
    kg.getWorkspaceReconcileWatermark.mockResolvedValue('etag');
    kg.reconcileWorkspaceToDb.mockResolvedValue({
      missingUpserts: 0,
      extraRevokes: 0,
    });

    const summary = await runKgPgReconcileJob('full');

    expect(summary.capped).toBe(true);
    expect(summary.workspacesScanned).toBe(2000);
  });
});

describe('runStagingCorroborationJob', () => {
  const now = new Date('2026-12-11T04:30:00Z');

  it('with nothing unresolved, only expires old chunks', async () => {
    staging.listUnresolved.mockResolvedValue([]);
    staging.expireOldChunks.mockResolvedValue(3);

    const result = await runStagingCorroborationJob(now);

    expect(result).toEqual({
      examined: 0,
      corroborated: 0,
      promotionErrors: 0,
      expired: 3,
    });
    expect(trackKgEvent).toHaveBeenCalledWith('kg_staging_discarded', {
      mode: 'expired',
      count: 3,
    });
  });

  it('promotes a chunk a recent task atom corroborates, as the workspace owner', async () => {
    staging.listUnresolved.mockResolvedValue([
      {
        id: 'c1',
        workspaceId: 'ws-1',
        content: 'Use pnpm',
        kind: 'CONVENTION',
      },
      {
        id: 'c2',
        workspaceId: 'ws-1',
        content: 'Nothing backs this',
        kind: null,
      },
      { id: 'c3', workspaceId: 'ws-2', content: 'Breaks', kind: null },
    ]);
    kg.findCorroboratingTaskAtoms.mockImplementation(
      async ({ content }: { content: string }) => {
        if (content === 'Use pnpm')
          return [{ id: 'atom-1', type: 'TASK', score: 0.9 }];
        if (content === 'Breaks') throw new Error('search failed');
        return [];
      }
    );
    findUniqueWorkspace.mockResolvedValue({ ownerId: 'owner-1' });
    staging.promoteChunk.mockResolvedValue(undefined);
    staging.expireOldChunks.mockResolvedValue(0);

    const result = await runStagingCorroborationJob(now);

    expect(result).toEqual({
      examined: 3,
      corroborated: 1,
      promotionErrors: 1,
      expired: 0,
    });
    expect(staging.promoteChunk).toHaveBeenCalledWith({
      id: 'c1',
      workspaceId: 'ws-1',
      userId: 'owner-1',
      mode: 'corroboration',
      corroboratedByAtomId: 'atom-1',
    });
    expect(kg.findCorroboratingTaskAtoms).toHaveBeenCalledWith(
      expect.objectContaining({ windowDays: 14, limit: 1 })
    );
    expect(trackKgEvent).not.toHaveBeenCalledWith(
      'kg_staging_discarded',
      expect.anything()
    );
  });

  it('falls back to a system actor when the workspace has gone, and reads each owner once', async () => {
    staging.listUnresolved.mockResolvedValue([
      { id: 'c1', workspaceId: 'ws-gone', content: 'a', kind: null },
      { id: 'c2', workspaceId: 'ws-gone', content: 'b', kind: null },
    ]);
    kg.findCorroboratingTaskAtoms.mockResolvedValue([
      { id: 'atom', type: 'TASK', score: 1 },
    ]);
    findUniqueWorkspace.mockResolvedValue(null);
    staging.expireOldChunks.mockResolvedValue(1);

    const result = await runStagingCorroborationJob(now);

    expect(result.corroborated).toBe(2);
    expect(staging.promoteChunk).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'system' })
    );
    expect(findUniqueWorkspace).toHaveBeenCalledTimes(1);
    expect(trackKgEvent).toHaveBeenCalledWith('kg_staging_discarded', {
      mode: 'expired',
      count: 1,
    });
  });
});
