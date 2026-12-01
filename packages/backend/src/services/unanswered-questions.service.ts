/**
 * What the agents asked and nobody had written down.
 *
 * Groups the recalls that came back empty, so a reviewer on `/review` sees the
 * questions the workspace's agents keep asking into silence. Read through
 * `readServedWindow`, never off `session_retrieval_logs`, which erases itself
 * at seven days. A suppressed recall is not unanswered. Space-isolated like
 * `/review`: the caller passes what it may read and this fails closed.
 */
import { createHash } from 'node:crypto';

import { type PrismaClient } from '@prisma/client';

import { isHarborEchoTurn, isMachineTurn } from '@/lib/kg/turn-gate';

import { readServedWindow } from './served-window.service';

/** The default window the page asks for. */
export const DEFAULT_WINDOW_DAYS = 30;

/**
 * Floors, both required together: two sessions, not just three asks. One agent
 * looping on a phrase inside one session is a stuck agent, not a gap in the
 * brain.
 */
export const MIN_ASKS = 3;
export const MIN_SESSIONS = 2;

/**
 * How many distinct words a group needs before it is a question worth writing
 * an answer to.
 *
 * This surface may be stricter than retrieval: the cost of a wrong drop here is
 * one row on a review page, while not dropping shows `fix`, `continue` and
 * `next steps` under a heading that calls them questions. A genuine two-word gap
 * (`prisma migrations`) will not appear; the `floors` payload carries this
 * number to the page so a quiet list says which bar it failed.
 */
export const MIN_TERMS = 3;

/** How many groups the page gets. Ordered by asks, so this is the top N. */
export const MAX_GROUPS = 20;

export interface UnansweredGroup {
  /** The folded words, alphabetical, as one space-joined key. */
  readonly key: string;
  /**
   * The words as they will be shown and as the create flow will be prefilled:
   * the commonest search this group actually ran, in the order it was asked.
   * Not derived from {@link key}, which is sorted for identity and would render
   * every row alphabetically. `queryTokens` preserves order.
   */
  readonly terms: string[];
  readonly asks: number;
  readonly sessions: number;
  readonly lastAskedAt: Date;
}

export interface UnansweredQuestions {
  readonly groups: UnansweredGroup[];
  /** Empty recalls seen in the window, before the floors. The denominator. */
  readonly emptyRecalls: number;
  /**
   * True when the served-window read hit its row cap, so every count here is a
   * floor. Forwarded rather than swallowed, for the reason that module states.
   */
  readonly truncated: boolean;
  /**
   * How many groups cleared the floors, before `MAX_GROUPS` cut the list, so the
   * page can say when the list stops short of the denominator.
   */
  readonly groupsFound: number;
}

/** Below this, a token is left alone and a fold that would go under it is not taken. */
const MIN_STEM = 3;

/**
 * `-es` after a sibilant is the plural marker: `indexes`, `statuses`, `batches`,
 * `dishes`, `quizzes`. After anything else the plural is a bare `-s`.
 */
const SIBILANT_PLURAL = /(?:s|x|z|ch|sh)es$/;

/**
 * Fold one stored token for grouping only, at read time: tokens are stored
 * unstemmed, so `migration` and `migrations` would split one question into two
 * under-floor groups. A real stemmer would over-fold (`deploys`/`deployment`),
 * so this folds the simple English plural and stops.
 *
 * `-ses` is ambiguous: `releases` is `release` + `s` or `releas` + `es`. Both
 * readings are driven to the same stem: strip the plural marker, then a
 * trailing `-e` after `s`. `releases` and `release` both give `releas`;
 * `statuses` and `status` give `status`. The stem is a grouping key and never
 * shown; `terms` carries the spelling that was asked.
 */
export function foldPlural(token: string): string {
  if (token.length <= MIN_STEM) return token;
  if (token.endsWith('ies')) return keepStem(`${token.slice(0, -3)}y`, token);

  let stem = token;
  // `-ss` and `-us` are singular endings (`class`, `status`), not plurals.
  if (!token.endsWith('ss') && !token.endsWith('us')) {
    if (SIBILANT_PLURAL.test(token)) {
      // `uses` → `us` is too short, so it falls back to the bare `-s` strip and
      // meets `use`, which the length guard above leaves alone.
      stem = keepStem(token.slice(0, -2), token.slice(0, -1));
    } else if (token.endsWith('s')) {
      stem = token.slice(0, -1);
    }
  }
  return stem.endsWith('se') ? keepStem(stem.slice(0, -1), stem) : stem;
}

/** A fold that leaves less than a stem behind is not a fold. */
function keepStem(stem: string, fallback: string): string {
  return stem.length >= MIN_STEM ? stem : fallback;
}

/** The stable identity of a question: its folded words, sorted, de-duplicated. */
export function groupKey(tokens: readonly string[]): string {
  return [...new Set(tokens.map(foldPlural))].sort().join(' ');
}

/**
 * What a dismissal stores for a {@link groupKey}: its sha256, never the words.
 * `UnansweredQuestionDismissal` in the schema for why.
 */
export function dismissalKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Whether this served row is a question that went unanswered.
 *
 * Exported because it is the definition the whole list rests on, and a
 * definition nothing can test is how the suppressed rows would creep back in.
 */
export function isUnansweredRecall(row: {
  atomIds: string[];
  suppressedReason: string | null;
  queryTokens: string[];
}): boolean {
  if (row.atomIds.length > 0) return false;
  // Declined on purpose - see the header. Not a gap in the brain.
  if (row.suppressedReason !== null) return false;
  // Nothing was asked in words we kept, so there is nothing to show or prefill.
  if (row.queryTokens.length === 0) return false;
  // The gate's own verdict, re-derived from the words, because
  // `suppressedReason` is not set on every row the gate declined. This
  // also drops harness and Stop-hook echo turns from `emptyRecalls`, which is
  // right: neither was ever a question.
  return (
    !isMachineTurn({ tokens: row.queryTokens }) &&
    !isHarborEchoTurn({ tokens: row.queryTokens })
  );
}

export async function readUnansweredQuestions(
  prisma: PrismaClient,
  args: {
    workspaceId: string;
    windowDays?: number;
    /**
     * The Spaces this reader reaches, from `visibleSpaceIds`. An empty
     * array means this caller reaches no Space: every Space-scoped recall must
     * disappear while workspace-level ones stay. Omitting it is the unfiltered
     * read, which only an internal caller with no user may do.
     */
    readableSpaceIds?: readonly string[];
    now?: Date;
  }
): Promise<UnansweredQuestions> {
  const now = args.now ?? new Date();
  const windowDays = args.windowDays ?? DEFAULT_WINDOW_DAYS;
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);

  // Both narrowings go into the query, and the Space one is repeated in JS
  // below. Filtering only in JS happens after `MAX_SERVED_ROWS` has chosen the
  // rows, so a reader of one Space would get a list built from the noisiest
  // Spaces. The JS pass stays as a second layer: this is a security predicate.
  const [served, dismissals] = await Promise.all([
    readServedWindow(prisma, {
      workspaceId: args.workspaceId,
      since,
      until: now,
      emptyOnly: true,
      ...(args.readableSpaceIds === undefined
        ? {}
        : { spaceIds: args.readableSpaceIds }),
    }),
    prisma.unansweredQuestionDismissal.findMany({
      where: { workspaceId: args.workspaceId },
      select: { keyHash: true },
    }),
  ]);
  const dismissed = new Set(dismissals.map((row) => row.keyHash));

  // A recall with no `spaceId` is not attributable to a Space, so it reads
  // as workspace-level - the same call `Recommendation`'s filter makes for a
  // null `scopeLevel`. Everything else must name a Space this reader reaches.
  // A Set, not `Array.includes`: this runs once per row over the whole window.
  const readable = args.readableSpaceIds
    ? new Set(args.readableSpaceIds)
    : null;
  const inReach = (row: { spaceId: string | null }): boolean =>
    readable === null || row.spaceId === null
      ? true
      : readable.has(row.spaceId);

  const unanswered = served.rows.filter(
    (row) => inReach(row) && isUnansweredRecall(row)
  );

  interface Bucket {
    asks: number;
    sessions: Set<string>;
    lastAskedAt: Date;
    /**
     * The searches this group folded together, verbatim and in order, with how
     * often each was run. The commonest one is what the row shows.
     */
    phrasings: Map<string, number>;
  }
  const buckets = new Map<string, Bucket>();

  for (const row of unanswered) {
    const key = groupKey(row.queryTokens);
    if (!key) continue;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        asks: 0,
        sessions: new Set(),
        lastAskedAt: row.occurredAt,
        phrasings: new Map(),
      };
      buckets.set(key, bucket);
    }
    bucket.asks += 1;
    // An unkeyed recall has no session id. Counting `null` as a session would
    // let one such row satisfy the two-session floor on its own, so it counts
    // toward `asks` and toward no session.
    if (row.sessionId) bucket.sessions.add(row.sessionId);
    if (row.occurredAt > bucket.lastAskedAt)
      bucket.lastAskedAt = row.occurredAt;
    const phrasing = row.queryTokens.join(' ');
    bucket.phrasings.set(phrasing, (bucket.phrasings.get(phrasing) ?? 0) + 1);
  }

  const groups: UnansweredGroup[] = [];
  for (const [key, bucket] of buckets) {
    if (bucket.asks < MIN_ASKS) continue;
    if (bucket.sessions.size < MIN_SESSIONS) continue;
    // Counted on the KEY, so it is distinct words after folding, `release`
    // and `releases` in one search are one word, not two. Counting the phrasing
    // instead would let a repeated word buy its way over the bar.
    if (key.split(' ').length < MIN_TERMS) continue;
    // Skipped after the floors, so `groupsFound` counts what a reader can still
    // act on. `emptyRecalls` keeps the dismissed asks: it counts searches that
    // found nothing, and dismissing a group does not change what was searched.
    if (dismissed.has(dismissalKeyHash(key))) continue;
    groups.push({
      key,
      terms: commonestPhrasing(bucket.phrasings).split(' '),
      asks: bucket.asks,
      sessions: bucket.sessions.size,
      lastAskedAt: bucket.lastAskedAt,
    });
  }

  // Most-asked first; the newest breaks a tie, so a live gap outranks a dormant
  // one at the same count.
  groups.sort(
    (a, b) =>
      b.asks - a.asks || b.lastAskedAt.getTime() - a.lastAskedAt.getTime()
  );

  return {
    groups: groups.slice(0, MAX_GROUPS),
    emptyRecalls: unanswered.length,
    truncated: served.truncated,
    groupsFound: groups.length,
  };
}

/**
 * The search this group ran most often, ties broken alphabetically so the row
 * does not reshuffle between two equally common phrasings on every read.
 *
 * A bucket always has at least one phrasing by the time this is called, it is
 * built from the row that created the bucket, so there is no empty case to
 * fall back from.
 */
function commonestPhrasing(counts: Map<string, number>): string {
  return [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  )[0][0];
}

/**
 * Stop listing a group, for the whole workspace. Idempotent: a second dismiss of
 * the same key (two tabs, a double click) is a no-op, not a unique violation.
 */
export async function dismissUnansweredQuestion(
  prisma: PrismaClient,
  args: { workspaceId: string; key: string }
): Promise<void> {
  const keyHash = dismissalKeyHash(args.key);
  await prisma.unansweredQuestionDismissal.upsert({
    where: { workspaceId_keyHash: { workspaceId: args.workspaceId, keyHash } },
    create: { workspaceId: args.workspaceId, keyHash },
    update: {},
  });
}

/** The toast's Undo. Restoring a key that was never dismissed is a no-op. */
export async function restoreUnansweredQuestion(
  prisma: PrismaClient,
  args: { workspaceId: string; key: string }
): Promise<void> {
  await prisma.unansweredQuestionDismissal.deleteMany({
    where: {
      workspaceId: args.workspaceId,
      keyHash: dismissalKeyHash(args.key),
    },
  });
}
