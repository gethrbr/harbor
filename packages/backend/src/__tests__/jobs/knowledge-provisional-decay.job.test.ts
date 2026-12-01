const runProvisionalDecayForWorkspace = jest.fn(async () => ({ archived: 2 }));

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    workspace: { findMany: jest.fn(async () => [{ id: 'ws_1' }]) },
  },
}));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => ({ runProvisionalDecayForWorkspace }),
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

jest.mock('@/lib/utils/metrics.util', () => ({ counter: jest.fn() }));

import { runProvisionalDecayJob } from '@/jobs/knowledge-provisional-decay.job';

describe('runProvisionalDecayJob', () => {
  const saved = process.env.KG_PROVISIONAL_DECAY;

  beforeEach(() => {
    runProvisionalDecayForWorkspace.mockClear();
    delete process.env.KG_PROVISIONAL_DECAY;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.KG_PROVISIONAL_DECAY;
    else process.env.KG_PROVISIONAL_DECAY = saved;
  });

  // MUTATION: drop the switch and it goes red, and Sunday archives rules again.
  it('archives nothing by default', async () => {
    const result = await runProvisionalDecayJob();

    expect(runProvisionalDecayForWorkspace).not.toHaveBeenCalled();
    expect(result).toEqual({
      workspacesProcessed: 0,
      workspacesSkipped: 0,
      totalArchived: 0,
    });
  });

  it('runs only when the switch says so', async () => {
    process.env.KG_PROVISIONAL_DECAY = 'on';

    const result = await runProvisionalDecayJob();

    expect(runProvisionalDecayForWorkspace).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
    });
    expect(result.totalArchived).toBe(2);
  });
});
