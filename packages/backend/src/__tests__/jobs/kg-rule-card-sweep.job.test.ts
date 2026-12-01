/**
 * The hourly rule-card sweep visits only the
 * workspaces the projection says have work, and one failing workspace stops
 * nobody else. The query itself is proved against real Postgres in
 * `kg-rule-card-sweep.pg.test.ts`: a mocked `$queryRaw` proves nothing about it.
 */

const mockQueryRaw = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

const mockCard = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({ writeWorkspaceRuleCards: mockCard }),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { runKgRuleCardSweepJob } from '@/jobs/kg-rule-card-sweep.job';
import logger from '@/lib/utils/logger';

describe('runKgRuleCardSweepJob', () => {
  beforeEach(() => jest.clearAllMocks());

  it('cards each workspace with work and totals what it carded', async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { workspaceId: 'w1' },
      { workspaceId: 'w2' },
    ]);
    mockCard
      .mockResolvedValueOnce({ missing: 30, carded: 30 })
      .mockResolvedValueOnce({ missing: 4, carded: 3 });

    const summary = await runKgRuleCardSweepJob();

    expect(mockCard.mock.calls.map(([id]) => id)).toEqual(['w1', 'w2']);
    expect(summary).toMatchObject({
      workspacesWithWork: 2,
      workspacesFailed: 0,
      totalCarded: 33,
    });
  });

  it('keeps going past a workspace that throws', async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { workspaceId: 'w1' },
      { workspaceId: 'w2' },
    ]);
    mockCard
      .mockRejectedValueOnce(new Error('manifest unreadable'))
      .mockResolvedValueOnce({ missing: 2, carded: 2 });

    const summary = await runKgRuleCardSweepJob();

    expect(summary).toMatchObject({ workspacesFailed: 1, totalCarded: 2 });
    expect(logger.error).toHaveBeenCalledWith(
      '[kg-rule-card-sweep] per-workspace sweep failed',
      expect.objectContaining({ workspaceId: 'w1' })
    );
  });

  it('touches no workspace when every rule is carded', async () => {
    mockQueryRaw.mockResolvedValueOnce([]);

    const summary = await runKgRuleCardSweepJob();

    expect(mockCard).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ workspacesWithWork: 0, totalCarded: 0 });
  });
});
