/**
 * The nightly serve-ledger roll-up.
 *
 * All the substance is in `serve-ledger.service.ts`; this file is scheduling and
 * reporting, matching `loop-snapshot.job.ts` and `citation-observation.job.ts`.
 *
 * ## Why 04:52, between two jobs that already claim the minute either side
 *
 * The slot is load-bearing in BOTH directions, which is rarer than it sounds:
 *
 * - After 04:50, when `archiveRetrievalQuerySamples` copies the night's
 *   retrieval rows into the 180-day archive. This job reads that archive for
 *   depth, so running ahead of it would read one night stale, every night.
 * - Before 04:55, when `pruneStaleSessionRetrievals` deletes live rows past
 *   7 days. That prune is the live table's entire GC. This job's live read is a
 *   3-day window so the prune cannot eat it, but the ordering is kept anyway:
 *   the two jobs should never be contending for the same rows, and a future
 *   widening of either window would otherwise silently start racing.
 *
 * `now` is stamped ONCE by the service and passed down, so one run has one
 * clock. Every coverage claim this job writes is relative to it, and a run whose
 * workspaces each stamped their own would write windows that cannot be compared.
 */

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import {
  rollUpServeLedger,
  type ServeLedgerOptions,
  type ServeLedgerRunSummary,
} from '@/services/serve-ledger.service';

export async function runServeLedgerRollupJob(
  opts?: ServeLedgerOptions
): Promise<ServeLedgerRunSummary | null> {
  try {
    const summary = await rollUpServeLedger(prisma, opts ?? {});

    if (summary.captureOff) {
      // Already logged at warn (or error, when the flag contradicted live
      // traffic) by the service. Nothing was claimed, so there is nothing to
      // report but the fact.
      return summary;
    }

    logger.info(
      `[ServeLedger] ${summary.conventionsAdvanced} rule(s), ` +
        `${summary.memoriesAdvanced} memory clock(s) and ${summary.spacesAdvanced} ` +
        `Space clock(s) advanced across ${summary.processed} workspace(s)` +
        (summary.failed > 0 ? `, ${summary.failed} failed` : '')
    );

    // A reset is the one outcome worth naming per workspace: it means a reader's
    // window just got shorter, and the retirement preview will say so to someone with manage rights.
    for (const result of summary.results) {
      if (result.state === 'steady' || result.state === 'steady-quiet')
        continue;
      logger.info(
        `[ServeLedger] ${result.workspaceId}: ${result.state}, tracking from ` +
          result.trackingSince.toISOString()
      );
    }

    return summary;
  } catch (error) {
    // Loud. A dead roll-up looks exactly like a fleet nobody is serving: every
    // clock stops moving and every rule starts ageing toward "unused".
    logger.error('[ServeLedger] roll-up failed:', error);
    return null;
  }
}
