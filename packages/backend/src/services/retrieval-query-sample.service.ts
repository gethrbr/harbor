// Keeps the retrieval query sample alive past its own prune.
//
// `session_retrieval_logs` prunes at 7 days and nothing else removes a row, so
// retrieval history (which turns served nothing, or something nobody cited, and
// at what rank) would erase itself. This table is the only place it persists.
//
// De-identified, not anonymous: `queryTokens` is stopworded and lowercased, but
// distinctive nouns survive. So this copy has its own retention (see the
// constant below and `pruneRetrievalQuerySamples`).

import type { PrismaClient } from '@prisma/client';

import logger from '@/lib/utils/logger';

/**
 * How long an archived query sample lives.
 *
 * Named, and beside the prune it exists to outlive, because the whole hazard
 * of this table is that it is a durable copy of an expiring row: without a stated
 * horizon it silently repeals `pruneStaleSessionRetrievals`'s policy on the same
 * data. 180 days is chosen against the thing the sample is FOR - a powered read
 * needs a couple of hundred labelled bundles and traffic runs at ~30 tokenized
 * rows/day, so half a year holds several independent reads without holding
 * de-identified query text indefinitely.
 */
export const RETRIEVAL_QUERY_SAMPLE_RETENTION_DAYS = 180;

/** How far back the archiver looks. Comfortably inside the source's 7-day life,
 *  so a missed night is picked up by the next run rather than lost. */
const ARCHIVE_LOOKBACK_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

interface ArchiveResult {
  /** Rows considered in the window. */
  readonly scanned: number;
  /** Rows actually inserted - the rest were already archived. */
  readonly archived: number;
}

/**
 * Copy served-set rows into the durable sample.
 *
 * Idempotent: the sample's primary key is the source row's id, so a double-fire
 * inserts nothing twice. The source is not mutated or deleted.
 *
 * Rows with no `queryTokens` are archived too: "this recall ran and had no terms
 * to rank on" is the empty bundle's explanation, and filtering them would
 * reintroduce the survivorship bias the sample exists to remove.
 */
export async function archiveRetrievalQuerySamples(
  prisma: PrismaClient,
  lookbackDays: number = ARCHIVE_LOOKBACK_DAYS
): Promise<ArchiveResult> {
  const since = new Date(Date.now() - lookbackDays * DAY_MS);

  const rows = await prisma.sessionRetrievalLog.findMany({
    where: { occurredAt: { gte: since } },
    select: {
      id: true,
      workspaceId: true,
      spaceId: true,
      userId: true,
      sessionId: true,
      source: true,
      surface: true,
      queryTokens: true,
      atomIds: true,
      ordinals: true,
      ranks: true,
      // WT - the bundle's rendered size. Copied for the same reason `ranks` is:
      // once the source row prunes this is the only place it exists, and
      // `readServedWindow` reads both tables as ONE window - a column archived
      // on neither side of a union reads as *not measured* for six of every
      // seven days it covers.
      blockChars: true,
      // …and why the bundle was declined, when it was. Copied for the reason the
      // line above gives, and the stake is higher: the recall split reads
      // through `readServedWindow`, so a reason on only the live side would make
      // "harbor stayed quiet on purpose" true for seven days and an unexplained
      // miss for the other 173.
      suppressedReason: true,
      // …and the reorder verdict, for the same reason again. A shadow arm is
      // read as a before/after over weeks, so a column that survives seven days
      // would answer "did the reranker help" over a window too short to contain
      // the comparison.
      rerankMode: true,
      rerankTopBefore: true,
      rerankTopAfter: true,
      rerankDisplaced: true,
      rerankDropped: true,
      occurredAt: true,
    },
  });

  if (rows.length === 0) return { scanned: 0, archived: 0 };

  const { count } = await prisma.retrievalQuerySample.createMany({
    data: rows,
    skipDuplicates: true,
  });

  return { scanned: rows.length, archived: count };
}

/**
 * Age-based GC for the sample itself, at its own horizon.
 *
 * Deliberately keyed on `occurredAt` (when recall happened) and not on
 * `archivedAt` (when we copied it): the retention promise is about how long the
 * QUERY is kept, and archiving late must not extend it.
 */
export async function pruneRetrievalQuerySamples(
  prisma: PrismaClient,
  olderThanDays: number = RETRIEVAL_QUERY_SAMPLE_RETENTION_DAYS
): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanDays * DAY_MS);
  try {
    const { count } = await prisma.retrievalQuerySample.deleteMany({
      where: { occurredAt: { lt: cutoff } },
    });
    return count;
  } catch (err) {
    logger.warn('[retrieval-query-sample] prune failed (non-blocking)', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return 0;
  }
}
