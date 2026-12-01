// What harbor actually served over a window: the one reader, for every caller.
//
// `session_retrieval_logs` is pruned after 7 days, so a read of it alone only
// covers one week, even when a caller asks for a window of up to 365 days.
// `retrieval_query_samples` is the 180-day archive of the same rows and keeps
// each source row's id as its primary key, which makes a union of the two safe
// from double counting. Today's rows are only in the live table; older rows
// are only in the archive.
//
// `repoBindingId` is not here: the archive does not carry that column, so
// per-repo coverage stays a 7-day number.

import { type PrismaClient } from '@prisma/client';

/**
 * Hard cap on rows read, across both tables.
 *
 * The read is bounded and ordered, and the caller is told when the cap bit, so
 * a long window never silently returns a partial count.
 */
export const MAX_SERVED_ROWS = 20_000;

/** One bundle harbor served, from whichever table still holds it. */
interface ServedWindowRow {
  /**
   * Null for an unkeyed recall - a real serve on a surface whose session key we
   * could not resolve. It contributes atoms and not sessions; callers must not
   * filter these out, because they are the denominator attribution coverage is
   * measured against (WK).
   */
  readonly sessionId: string | null;
  readonly userId: string | null;
  readonly spaceId: string | null;
  readonly surface: string | null;
  readonly atomIds: string[];
  /** The citable subset - see `RetrievalRowShape.ordinals` in loop-metrics. */
  readonly ordinals: number[];
  /**
   * The rendered size of the block this serve put in the caller's context, in
   * characters, or `null` when it was never measured.
   *
   * `null` is not `0`: `0` means a bundle ran and rendered nothing, `null` means
   * this surface renders no bundle or the row predates the column. Do not
   * coalesce them, or averages are diluted by rows that were never measured.
   */
  readonly blockChars: number | null;
  /**
   * Why the ranked half was declined, or `null` when it was not.
   *
   * A value (`machine-turn`, `few-terms`, `no-semantic-signal`, `low-signal`)
   * means harbor refused this turn deliberately. `null` on a row that served
   * atoms means nothing was declined. `null` on an empty row is ambiguous: we
   * tried and found nothing, or the row predates the column. Do not fold that
   * state into either of the others when counting failures.
   */
  readonly suppressedReason: string | null;
  /**
   * The rerank stage's verdict, `null` on every row where the stage did not run.
   *
   * `null` means "did not run", not "ran and changed nothing".
   */
  readonly rerankMode: string | null;
  /** Candidate the incumbent order put first. Not necessarily served. */
  readonly rerankTopBefore: string | null;
  /** Candidate the cross-encoder would put first. Not necessarily served. */
  readonly rerankTopAfter: string | null;
  readonly rerankDisplaced: number | null;
  /**
   * The search words the recall ran on, lowercased and stopword-filtered by
   * `defaultTokenize`, never stemmed. `migration` and `migrations` are two
   * tokens, so any grouping must fold them at read time.
   *
   * It is not the question the agent asked: the raw text is never stored. Empty
   * on a row whose caller supplied no query hint.
   */
  readonly queryTokens: string[];
  readonly occurredAt: Date;
}

interface ServedWindow {
  readonly rows: ServedWindowRow[];
  /**
   * True when {@link MAX_SERVED_ROWS} bit. Publish it. Every count derived
   * from a truncated read is a floor, and a floor presented as a total is the
   * failure mode this whole module is a fix for.
   */
  readonly truncated: boolean;
  /**
   * The oldest serve this window could see, or `null` when unknown.
   *
   * The gap between this and the requested window start tells a reader the data
   * covers less than the window they picked. It is `null` when {@link truncated},
   * because the cap hid older rows and the minimum we hold is not the real one.
   */
  readonly oldestServedAt: Date | null;
}

export interface ServedWindowFilter {
  readonly workspaceId: string;
  /** Inclusive lower bound. */
  readonly since: Date;
  /** Inclusive upper bound. Defaults to unbounded (i.e. now). */
  readonly until?: Date;
  readonly spaceId?: string | null;
  /**
   * Narrows to the Spaces a reader reaches, plus every row with no Space, which
   * is workspace-level and visible to anyone in the workspace.
   *
   * Applied in the query, not by the caller: filtering after
   * {@link MAX_SERVED_ROWS} chose the rows would let hidden Spaces crowd out the
   * reader's own. An empty array means the reader reaches no Space, so only the
   * Space-less rows survive. `undefined` is the unfiltered read.
   */
  readonly spaceIds?: readonly string[];
  /**
   * Only the serves that returned nothing - `atomIds` empty.
   *
   * Same reason as {@link spaceIds}: a caller that wants the empty subset and
   * reads all of them spends the row cap on rows it is about to throw away.
   */
  readonly emptyOnly?: boolean;
  /**
   * Narrows to one person, plus every unkeyed row.
   *
   * Never an equality. An unkeyed recall is exactly the row whose identity we
   * could not resolve, and excluding it would quietly repair the coverage
   * number it exists to expose - `computeLoopMetrics` has carried that comment
   * since WK and this reader must not lose it.
   */
  readonly userId?: string | null;
}

/**
 * Every bundle served in the window, from BOTH serving tables, deduplicated.
 *
 * Ordered newest-first so that a read which hits the cap returns a DESCRIBABLE
 * subset - the most recent N - rather than whatever the planner happened to
 * hand back. An unordered `take` is a silent, unrepeatable sample.
 */
export async function readServedWindow(
  prisma: PrismaClient,
  filter: ServedWindowFilter
): Promise<ServedWindow> {
  const { workspaceId, since, until, spaceId, spaceIds, emptyOnly, userId } =
    filter;

  // The two "this OR a null" narrowings live in an AND array rather than as
  // a bare `OR` key. Written as two `OR`s on one object the second silently
  // replaces the first, which would drop a Space filter on any read that also
  // narrows by person - a security predicate lost to object-literal shadowing.
  const and: object[] = [];
  if (spaceIds !== undefined) {
    and.push({ OR: [{ spaceId: null }, { spaceId: { in: spaceIds } }] });
  }
  if (userId) and.push({ OR: [{ userId }, { userId: null }] });

  const where = {
    workspaceId,
    occurredAt: until ? { gte: since, lte: until } : { gte: since },
    ...(spaceId ? { spaceId } : {}),
    ...(emptyOnly ? { atomIds: { isEmpty: true } } : {}),
    ...(and.length > 0 ? { AND: and } : {}),
  };
  const select = {
    id: true,
    sessionId: true,
    userId: true,
    spaceId: true,
    surface: true,
    atomIds: true,
    ordinals: true,
    blockChars: true,
    suppressedReason: true,
    rerankMode: true,
    rerankTopBefore: true,
    rerankTopAfter: true,
    rerankDisplaced: true,
    queryTokens: true,
    occurredAt: true,
  } as const;
  const orderBy = { occurredAt: 'desc' } as const;

  const [live, archived] = await Promise.all([
    prisma.sessionRetrievalLog.findMany({
      where,
      select,
      orderBy,
      take: MAX_SERVED_ROWS,
    }),
    prisma.retrievalQuerySample.findMany({
      where,
      select,
      orderBy,
      take: MAX_SERVED_ROWS,
    }),
  ]);

  // Deduplicated by ROW ID, which is only possible because the archive
  // preserves it. Keyed on anything else - session, atom set, timestamp - and
  // the same bundle read from both tables would count its atoms twice.
  const byId = new Map<string, ServedWindowRow>();
  for (const row of [...live, ...archived]) {
    if (byId.has(row.id)) continue;
    byId.set(row.id, {
      sessionId: row.sessionId,
      userId: row.userId,
      spaceId: row.spaceId,
      surface: row.surface,
      atomIds: row.atomIds,
      ordinals: row.ordinals,
      blockChars: row.blockChars,
      suppressedReason: row.suppressedReason,
      rerankMode: row.rerankMode,
      rerankTopBefore: row.rerankTopBefore,
      rerankTopAfter: row.rerankTopAfter,
      rerankDisplaced: row.rerankDisplaced,
      queryTokens: row.queryTokens,
      occurredAt: row.occurredAt,
    });
  }

  // Sorted newest-first as the doc-comment promises. Each table is read
  // `occurredAt desc`, but concatenating two descending lists is only
  // descending within each half.
  const rows = [...byId.values()].sort(
    (a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()
  );
  // Either table alone reaching the cap means there is more below it. Checked
  // against the raw reads, not the deduplicated total: a window covered by both
  // tables dedupes to half the rows read.
  const truncated =
    live.length >= MAX_SERVED_ROWS || archived.length >= MAX_SERVED_ROWS;

  let oldestServedAt: Date | null = null;
  if (!truncated) {
    for (const row of rows) {
      if (oldestServedAt === null || row.occurredAt < oldestServedAt) {
        oldestServedAt = row.occurredAt;
      }
    }
  }

  return { rows, truncated, oldestServedAt };
}
