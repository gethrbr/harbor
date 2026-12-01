/**
 * The hourly help-kind sweep visits only the workspaces
 * the projection says have work, and one failing workspace stops nobody else.
 * The query itself is proved against real Postgres in
 * `kg-help-kind-sweep.pg.test.ts`: a mocked `$queryRaw` proves nothing about it.
 */

const mockQueryRaw = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

const mockLabel = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({ labelWorkspaceHelpKinds: mockLabel }),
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

import { runKgHelpKindSweepJob } from '@/jobs/kg-help-kind-sweep.job';
import logger from '@/lib/utils/logger';

describe('runKgHelpKindSweepJob', () => {
  beforeEach(() => jest.clearAllMocks());

  it('labels each workspace with work and totals what it labelled', async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { workspaceId: 'w1' },
      { workspaceId: 'w2' },
    ]);
    mockLabel
      .mockResolvedValueOnce({ missing: 30, labelled: 30 })
      .mockResolvedValueOnce({ missing: 4, labelled: 3 });

    const summary = await runKgHelpKindSweepJob();

    expect(mockLabel.mock.calls.map(([id]) => id)).toEqual(['w1', 'w2']);
    expect(summary).toMatchObject({
      workspacesWithWork: 2,
      workspacesFailed: 0,
      totalLabelled: 33,
    });
  });

  it('keeps going past a workspace that throws', async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { workspaceId: 'w1' },
      { workspaceId: 'w2' },
    ]);
    mockLabel
      .mockRejectedValueOnce(new Error('manifest unreadable'))
      .mockResolvedValueOnce({ missing: 2, labelled: 2 });

    const summary = await runKgHelpKindSweepJob();

    expect(summary).toMatchObject({ workspacesFailed: 1, totalLabelled: 2 });
    expect(logger.error).toHaveBeenCalledWith(
      '[kg-help-kind-sweep] per-workspace sweep failed',
      expect.objectContaining({ workspaceId: 'w1' })
    );
  });

  it('touches no workspace when everything is labelled', async () => {
    mockQueryRaw.mockResolvedValueOnce([]);

    const summary = await runKgHelpKindSweepJob();

    expect(mockLabel).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ workspacesWithWork: 0, totalLabelled: 0 });
  });
});
