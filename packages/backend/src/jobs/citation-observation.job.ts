/**
 * The nightly observation join.
 *
 * Turns `(SessionCitation ⋈ SessionRetrievalLog)` into durable
 * `(query, atom, cited)` triples, which is the substrate the pooled,
 * query-conditional consumer learns from. All the substance lives in
 * `citation-observation.service.ts`; this file is scheduling and reporting.
 *
 * ## Why it runs at 04:35, twenty minutes before the prune
 *
 * `pruneStaleSessionRetrievals` runs at 04:55 UTC and deletes served-set rows
 * older than 7 days. The query lives nowhere else, so a bundle whose row is
 * pruned before it is joined is a training example lost. Running ahead of the
 * prune on the same night means the job always sees a full 7-day window, and a
 * single missed run costs nothing (the service's window is 8 days).
 *
 * ## Why this one is leader-locked, unlike `citation-health.job.ts`
 *
 * The health job reads a per-process counter registry, so electing a leader
 * would leave the other N-1 registries unread. This job reads and writes the
 * database, and the work is identical on every instance, so a lock avoids N
 * instances doing the same upserts.
 */

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import {
  collectCitationObservations,
  type CitationObservationRunSummary,
} from '@/services/citation-observation.service';

export async function runCitationObservationJob(opts?: {
  sinceDays?: number;
}): Promise<CitationObservationRunSummary | null> {
  try {
    const summary = await collectCitationObservations(prisma, opts);
    logger.info(
      `[CitationObservation] ${summary.created} new, ${summary.updated} updated ` +
        `(${summary.drafts} observations over ${summary.sessions} session(s), ` +
        `${summary.citationRows} citation row(s) in window)`
    );
    return summary;
  } catch (error) {
    // Loud, unlike the citation WRITE paths. Those are best-effort by contract
    // because they ride a request that has its own job to do.
    // This is a background job whose only job is this, so a failure here has no
    // second meaning, and a silently dead collector would read as no citations.
    logger.error('[CitationObservation] collection failed:', error);
    return null;
  }
}
