/**
 * The hourly newest-wins sweep. It settles
 * for real, and never takes held reversals: those rows
 * cannot show whether a restricted client sent them, so only an operator's
 * run (`--include-held-reversals`) re-asks them.
 */

const settleOpenConflictsNewestWins = jest.fn();
jest.mock('@/services/conflict-newest-wins.service', () => ({
  settleOpenConflictsNewestWins: (...args: unknown[]) =>
    settleOpenConflictsNewestWins(...args),
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { runSettleConflictsJob } from '@/jobs/settle-conflicts.job';

beforeEach(() => {
  jest.clearAllMocks();
  settleOpenConflictsNewestWins.mockResolvedValue({ settled: 2 });
});

describe('runSettleConflictsJob', () => {
  it('settles for real, without the held reversals', async () => {
    await expect(runSettleConflictsJob()).resolves.toEqual({ settled: 2 });

    expect(settleOpenConflictsNewestWins).toHaveBeenCalledWith({
      dryRun: false,
    });
  });

  it('passes a dry run through', async () => {
    await runSettleConflictsJob({ dryRun: true });

    expect(settleOpenConflictsNewestWins).toHaveBeenCalledWith({
      dryRun: true,
    });
  });
});
