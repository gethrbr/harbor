// The newest-wins sweep, hourly at :15, leader-locked.
//
// A capture settles its own pair when it is filed; this reaches the rest: pairs
// a capture could not settle at the time (a failed check, the mode) and the
// pairs other writers file. Held reversals are left to an operator's run
// (`--include-held-reversals`), since they cannot show who sent them.

import logger from '@/lib/utils/logger';
import {
  settleOpenConflictsNewestWins,
  type NewestWinsRunSummary,
} from '@/services/conflict-newest-wins.service';

/** Run one sweep over every workspace and log what it settled. */
export async function runSettleConflictsJob(
  opts: { dryRun?: boolean } = {}
): Promise<NewestWinsRunSummary> {
  const summary = await settleOpenConflictsNewestWins({
    dryRun: opts.dryRun === true,
  });
  logger.info('[settle-conflicts] run complete', summary);
  return summary;
}
