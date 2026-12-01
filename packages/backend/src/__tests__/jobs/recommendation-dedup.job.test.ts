// Emergence dedup sweep tests.
//
// The job runs one raw window-function query that emits a row per (group,
// duplicate) pair, folds them in memory into DupeGroups, and per-group
// dismisses the dupes + bumps the keeper's uniqueUserCount. We verify:
//   - no rows → no work
//   - per-group fold collapses dupes correctly across multiple groups
//   - the keeper's uniqueUserCount gets the sum of dupes' counts
//   - a per-group failure doesn't abort the whole sweep

const queryRawMock = jest.fn();
const updateManyMock = jest.fn();
const updateMock = jest.fn();
const transactionMock = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
    $transaction: (cb: (tx: unknown) => Promise<unknown>) =>
      transactionMock(cb),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runRecommendationDedupJob } from '@/jobs/recommendation-dedup.job';

const buildTx = () => ({
  recommendation: {
    updateMany: (...a: unknown[]) => updateManyMock(...a),
    update: (...a: unknown[]) => updateMock(...a),
  },
});

describe('runRecommendationDedupJob', () => {
  beforeEach(() => {
    queryRawMock.mockReset();
    updateManyMock.mockReset();
    // The dismiss IS the claim (`status: PENDING` predicate), so the row count
    // it returns decides whether this runner collapsed the group at all.
    updateManyMock.mockImplementation(
      async (args: { where: { id: { in: string[] } } }) => ({
        count: args.where.id.in.length,
      })
    );
    updateMock.mockReset();
    transactionMock.mockReset();
    transactionMock.mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => cb(buildTx())
    );
  });

  it('no-ops when there are no duplicate groups', async () => {
    queryRawMock.mockResolvedValue([]);
    const summary = await runRecommendationDedupJob();
    expect(summary.groupsCollapsed).toBe(0);
    expect(summary.duplicatesDismissed).toBe(0);
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it('collapses a single group of three dupes (1 keeper + 2 dismissed)', async () => {
    queryRawMock.mockResolvedValue([
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h-a',
        keepId: 'rec-keep',
        dupeId: 'rec-dupe-1',
        dupeUniqueUserCount: 1,
      },
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h-a',
        keepId: 'rec-keep',
        dupeId: 'rec-dupe-2',
        dupeUniqueUserCount: 2,
      },
    ]);

    const summary = await runRecommendationDedupJob();

    expect(summary.groupsCollapsed).toBe(1);
    expect(summary.duplicatesDismissed).toBe(2);
    // updateMany dismisses both dupes in one call.
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock.mock.calls[0][0].where.id.in.sort()).toEqual([
      'rec-dupe-1',
      'rec-dupe-2',
    ]);
    expect(updateManyMock.mock.calls[0][0].data.status).toBe('DISMISSED');
    // The claim predicate: only rows still PENDING are ours to collapse.
    expect(updateManyMock.mock.calls[0][0].where.status).toBe('PENDING');
    // The keeper gets the sum of dupes' uniqueUserCount.
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock.mock.calls[0][0]).toEqual({
      where: { id: 'rec-keep' },
      data: { uniqueUserCount: { increment: 3 } },
    });
  });

  it('handles multiple independent groups in one sweep', async () => {
    queryRawMock.mockResolvedValue([
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h-a',
        keepId: 'rec-a-keep',
        dupeId: 'rec-a-dupe',
        dupeUniqueUserCount: 1,
      },
      {
        workspaceId: 'ws-1',
        type: 'SKILL',
        bodyHash: 'h-b',
        keepId: 'rec-b-keep',
        dupeId: 'rec-b-dupe',
        dupeUniqueUserCount: 4,
      },
    ]);

    const summary = await runRecommendationDedupJob();

    expect(summary.groupsCollapsed).toBe(2);
    expect(summary.duplicatesDismissed).toBe(2);
    expect(transactionMock).toHaveBeenCalledTimes(2);
  });

  it('skips the keeper bump when dupes carry zero user-count', async () => {
    queryRawMock.mockResolvedValue([
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h-a',
        keepId: 'rec-keep',
        dupeId: 'rec-dupe',
        dupeUniqueUserCount: 0,
      },
    ]);

    const summary = await runRecommendationDedupJob();

    expect(summary.duplicatesDismissed).toBe(1);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('keeps going when one group transaction throws', async () => {
    queryRawMock.mockResolvedValue([
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h-a',
        keepId: 'rec-a',
        dupeId: 'rec-a-dupe',
        dupeUniqueUserCount: 1,
      },
      {
        workspaceId: 'ws-2',
        type: 'CONVENTION',
        bodyHash: 'h-b',
        keepId: 'rec-b',
        dupeId: 'rec-b-dupe',
        dupeUniqueUserCount: 1,
      },
    ]);
    transactionMock
      .mockImplementationOnce(async () => {
        throw new Error('tx hiccup');
      })
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(buildTx())
      );

    const summary = await runRecommendationDedupJob();

    expect(summary.groupsCollapsed).toBe(1);
    expect(summary.duplicatesDismissed).toBe(1);
  });

  it('skips the keeper bump when another instance claimed the group first', async () => {
    queryRawMock.mockResolvedValue([
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h-a',
        keepId: 'rec-keep',
        dupeId: 'rec-dupe-1',
        dupeUniqueUserCount: 7,
      },
    ]);
    updateManyMock.mockResolvedValue({ count: 0 }); // lost the race

    const summary = await runRecommendationDedupJob();

    expect(updateMock).not.toHaveBeenCalled();
    expect(summary.duplicatesDismissed).toBe(0);
    // Counted from the claim, so a lost race does not read as work done.
    expect(summary.groupsCollapsed).toBe(0);
  });
});

describe('runRecommendationDedupJob: rows that moved since the read', () => {
  beforeEach(() => {
    queryRawMock.mockReset();
    updateManyMock.mockReset();
    updateMock.mockReset();
    transactionMock.mockReset();
  });

  it('rolls a partly claimed group back instead of crediting users of a row now live', async () => {
    // A person approved rec-dupe-1 after the read,
    // so the claim matches only rec-dupe-2.
    queryRawMock.mockResolvedValue([
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h',
        keepId: 'k',
        dupeId: 'rec-dupe-1',
        dupeUniqueUserCount: 1,
      },
      {
        workspaceId: 'ws-1',
        type: 'CONVENTION',
        bodyHash: 'h',
        keepId: 'k',
        dupeId: 'rec-dupe-2',
        dupeUniqueUserCount: 2,
      },
    ]);
    updateManyMock.mockResolvedValue({ count: 1 });
    let rolledBack = false;
    transactionMock.mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => {
        try {
          return await cb(buildTx());
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      }
    );

    const summary = await runRecommendationDedupJob();

    expect(rolledBack).toBe(true);
    expect(updateMock).not.toHaveBeenCalled();
    expect(summary.duplicatesDismissed).toBe(0);
    expect(summary.groupsCollapsed).toBe(0);
  });

  it('never offers an open conflict challenger as a duplicate', async () => {
    queryRawMock.mockResolvedValue([]);
    transactionMock.mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => cb(buildTx())
    );
    await runRecommendationDedupJob();
    const sql = (queryRawMock.mock.calls[0][0] as string[]).join('?');
    expect(sql).toContain('"challengerRecommendationId" = ranked."id"');
    expect(sql).toContain(`c."resolution" = 'ROUTED'`);
  });
});
