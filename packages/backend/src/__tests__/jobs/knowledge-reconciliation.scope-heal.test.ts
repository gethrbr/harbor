const workspaceFindManyMock = jest.fn();
const spaceFindManyMock = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    workspace: { findMany: workspaceFindManyMock },
    space: { findMany: spaceFindManyMock },
  },
}));

const loggerError = jest.fn();
const loggerWarn = jest.fn();
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: loggerWarn,
    error: loggerError,
    debug: jest.fn(),
  },
}));

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

const healMock = jest.fn();
const manifestHealMock = jest.fn();
const listSpaceIdsMock = jest.fn();
const runReconciliationMock = jest.fn();
const deleteSpaceAtomsMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({
      healScopeTagDrift: healMock,
      healManifestMembershipDrift: manifestHealMock,
      listSpaceIdsWithManifest: listSpaceIdsMock,
      runReconciliationForSpace: runReconciliationMock,
      deleteSpaceAtoms: deleteSpaceAtomsMock,
    }),
  },
}));

import { runKnowledgeReconciliationJob } from '@/jobs/knowledge-reconciliation.job';

const clean = {
  scanned: 10,
  healed: 0,
  skippedUserMove: 0,
  unmatched: 0,
  byDirection: {},
  healedAtomIds: [],
};

const cleanMirror = {
  scannedAtoms: 10,
  scannedRows: 10,
  revoked: 0,
  revokedByCause: { noRow: 0, archivedRow: 0, retiredType: 0 },
  revived: 0,
  skippedReverted: { capArchived: 0, other: 0 },
  reviveFailures: 0,
  byType: {},
  revokedAtomIds: [],
  revivedAtomIds: [],
};

beforeEach(() => {
  jest.clearAllMocks();
  workspaceFindManyMock.mockResolvedValue([{ id: 'ws_1' }]);
  spaceFindManyMock.mockResolvedValue([]);
  listSpaceIdsMock.mockResolvedValue([]);
  healMock.mockResolvedValue(clean);
  manifestHealMock.mockResolvedValue(cleanMirror);
});

describe('runKnowledgeReconciliationJob: the scope-tag arm', () => {
  it('runs for a workspace with NO spaces and reports what it healed', async () => {
    healMock.mockResolvedValue({
      ...clean,
      healed: 178,
      byDirection: { 'workspace→space': 178 },
    });

    const summary = await runKnowledgeReconciliationJob();

    expect(healMock).toHaveBeenCalledWith({ workspaceId: 'ws_1' });
    expect(summary.totalScopeTagsHealed).toBe(178);
    expect(loggerWarn).toHaveBeenCalledWith(
      '[KnowledgeReconciliationJob] scope-tag drift repaired',
      expect.objectContaining({ workspaceId: 'ws_1', healed: 178 })
    );
  });

  it('sums across workspaces and isolates a per-workspace failure', async () => {
    workspaceFindManyMock.mockResolvedValue([
      { id: 'ws_1' },
      { id: 'ws_2' },
      { id: 'ws_3' },
    ]);
    healMock
      .mockResolvedValueOnce({ ...clean, healed: 3 })
      .mockRejectedValueOnce(new Error('pg down'))
      .mockResolvedValueOnce({ ...clean, healed: 4, skippedUserMove: 1 });

    const summary = await runKnowledgeReconciliationJob();

    expect(summary.totalScopeTagsHealed).toBe(7);
    expect(summary.totalScopeUserMovesSkipped).toBe(1);
    expect(summary.workspacesProcessed).toBe(3);
    expect(loggerError).toHaveBeenCalledWith(
      '[KnowledgeReconciliationJob] scope-tag heal failed',
      expect.objectContaining({ workspaceId: 'ws_2' })
    );
  });

  it('a heal failure still leaves the space reconcile running', async () => {
    spaceFindManyMock.mockResolvedValue([{ id: 'proj_1' }]);
    listSpaceIdsMock.mockResolvedValue(['proj_1']);
    runReconciliationMock.mockResolvedValue({
      orphanedPruned: 2,
      spaceIdMismatches: 0,
      danglingBackRefs: 1,
    });
    healMock.mockRejectedValue(new Error('pg down'));

    const summary = await runKnowledgeReconciliationJob();

    expect(summary.spacesReconciled).toBe(1);
    expect(summary.totalOrphanedPruned).toBe(2);
    expect(summary.totalScopeTagsHealed).toBe(0);
  });

  it('says nothing when there is nothing to repair', async () => {
    await runKnowledgeReconciliationJob();

    expect(loggerWarn).not.toHaveBeenCalledWith(
      '[KnowledgeReconciliationJob] scope-tag drift repaired',
      expect.anything()
    );
  });
});

describe('runKnowledgeReconciliationJob: the manifest heal arm', () => {
  it('runs for a workspace with NO spaces, above the space early-continue', async () => {
    // Same placement argument as the scope arm, and it bites harder here: the
    // revive direction is what puts a withheld rule back into recall, and a
    // corpus that is entirely workspace-scoped has no spaces to reconcile.
    manifestHealMock.mockResolvedValue({
      ...cleanMirror,
      revoked: 11,
      revokedByCause: { noRow: 11, archivedRow: 0, retiredType: 0 },
      revived: 8,
    });

    const summary = await runKnowledgeReconciliationJob();

    expect(manifestHealMock).toHaveBeenCalledWith({ workspaceId: 'ws_1' });
    expect(summary.totalAtomsRevoked).toBe(11);
    expect(summary.totalAtomsRevived).toBe(8);
  });

  it('keeps the two directions apart in the summary: never one number', async () => {
    // The instrument this arm replaces was `activeRows − liveAtoms`, which reads
    // −3 on a workspace carrying 8 missing and 11 orphaned. If these ever land
    // in one field, that bug is back.
    manifestHealMock.mockResolvedValue({
      ...cleanMirror,
      revoked: 11,
      revived: 8,
      skippedReverted: { capArchived: 2, other: 1 },
    });

    const summary = await runKnowledgeReconciliationJob();

    expect(summary.totalAtomsRevoked).not.toBe(summary.totalAtomsRevived);
    expect(summary.totalAtomsRevoked).toBe(11);
    expect(summary.totalAtomsRevived).toBe(8);
    expect(summary.totalRevivesSkippedReverted).toBe(3);
  });

  it('isolates a per-workspace failure and keeps the scope arm running', async () => {
    workspaceFindManyMock.mockResolvedValue([{ id: 'ws_1' }, { id: 'ws_2' }]);
    healMock.mockResolvedValue({ ...clean, healed: 5 });
    manifestHealMock
      .mockRejectedValueOnce(new Error('pg down'))
      .mockResolvedValueOnce({ ...cleanMirror, revoked: 1 });

    const summary = await runKnowledgeReconciliationJob();

    expect(summary.totalScopeTagsHealed).toBe(10);
    expect(summary.totalAtomsRevoked).toBe(1);
    expect(loggerError).toHaveBeenCalledWith(
      '[KnowledgeReconciliationJob] mirror heal failed',
      expect.objectContaining({ workspaceId: 'ws_1' })
    );
  });

  it('a manifest heal failure still leaves the space reconcile running', async () => {
    spaceFindManyMock.mockResolvedValue([{ id: 'proj_1' }]);
    listSpaceIdsMock.mockResolvedValue(['proj_1']);
    runReconciliationMock.mockResolvedValue({
      orphanedPruned: 2,
      spaceIdMismatches: 0,
      danglingBackRefs: 0,
    });
    manifestHealMock.mockRejectedValue(new Error('pg down'));

    const summary = await runKnowledgeReconciliationJob();

    expect(summary.spacesReconciled).toBe(1);
    expect(summary.totalAtomsRevoked).toBe(0);
  });
});
