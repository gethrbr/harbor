/**
 * Review's row meta line - the pure half.
 *
 * Part E collapsed the row from four stacked lines to two, which makes every
 * token on the meta line compete for the same width. `formatDistanceToNow` is
 * the worst offender: it renders *"about 2 months ago"* - 17 characters to say
 * what `2mo` says in three, on a line that also has to carry the kind, the
 * origin, the contributor count and the scope.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** The calendar year divided by twelve - what "a month" means to a reader. */
const MONTH = 30.44 * DAY;
const YEAR = 365.25 * DAY;

/**
 * A relative age in at most four characters: `now` · `5m` · `3h` · `2d` · `6w`
 * · `4mo` · `2y`.
 *
 * Each unit hands over before its count gets wide: days roll to weeks at 7,
 * weeks to months at ~4.3, months to years at 12.
 *
 * Floors rather than rounds, so a row is never described as older than it is.
 * An unparseable date returns `""`, and `metaLine` drops the token.
 */
export function compactAge(
  createdAt: string | Date,
  now: Date = new Date(),
): string {
  const then =
    createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  if (!Number.isFinite(then)) return "";
  const ms = now.getTime() - then;

  // Clock skew between the server's `createdAt` and the browser reads as a
  // negative age. "now" is the honest answer; "-3m" is not.
  if (ms < MINUTE) return "now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  if (ms < WEEK) return `${Math.floor(ms / DAY)}d`;
  if (ms < MONTH) return `${Math.floor(ms / WEEK)}w`;
  if (ms < YEAR) return `${Math.floor(ms / MONTH)}mo`;
  return `${Math.floor(ms / YEAR)}y`;
}

/**
 * Longest lead a row will carry before it stops looking for a sentence break
 * and hands the problem to CSS truncation. ~1.2 lines at the queue's width.
 */
const LEAD_MAX = 180;

/** Below this a `.` is an abbreviation or a version number, not a sentence end. */
const MIN_SENTENCE = 40;

/**
 * Periods that end a word without ending a sentence. Anchored to the end so the
 * test is *"does the text so far finish with one of these"*.
 */
const NOT_A_SENTENCE_END =
  /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|no|cf|fig|mr|ms|dr|st|jr|sr|[a-z])\.$/i;

/**
 * The first sentence of a claim - what a rule-shaped row leads with.
 *
 * Rule rows have no title, and `normalizeRec` sets `headline = rec.body`, so
 * without this a row would lead with the whole convention.
 *
 * A prefix, never a paraphrase, so the collapsed and open rows stay one copy
 * of the text. Returns the whole string when there is no sentence break inside
 * `LEAD_MAX`; CSS truncation at least ends in an ellipsis.
 */
export function leadSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= LEAD_MAX) return trimmed;

  for (const match of trimmed.matchAll(/[.!?](?=\s)/g)) {
    const end = (match.index ?? 0) + 1;
    if (end < MIN_SENTENCE) continue;
    if (end > LEAD_MAX) break;
    if (NOT_A_SENTENCE_END.test(trimmed.slice(0, end))) continue;
    return trimmed.slice(0, end);
  }

  return trimmed;
}

/**
 * The meta line, joined with the separator Review already uses.
 *
 * Falsy tokens drop out rather than leaving a dangling ` · `, which is what
 * lets the caller pass an optional scope or a zero contributor count inline
 * instead of building the array conditionally at four call sites.
 */
export function metaLine(tokens: Array<string | null | undefined>): string {
  return tokens.filter((token): token is string => !!token).join(" · ");
}

/**
 * A rules file as the From cell names it: the file and the folder it sits in
 * (`design-system/AGENTS.md`), or the file alone at the repo root.
 *
 * The end of the path tells one file from another: a monorepo's rules files
 * all start `packages/...`, so a path cut at the cell's edge would look the
 * same on every row. The full path is in the tooltip.
 */
export function rulesFileLabel(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.slice(-2).join("/") || path;
}

/**
 * `owner/repo` out of a remote URL, https or ssh, with or without `.git`.
 * `null` when the URL has no two path segments to name.
 */
export function repoLabel(originUrl: string | null | undefined): string | null {
  if (!originUrl) return null;
  const parts = originUrl
    .replace(/\.git$/, "")
    .replace(/^[a-z+]+:\/\/[^/]+\//i, "")
    .replace(/^[^@/]+@[^:]+:/, "")
    .split("/")
    .filter((part) => part !== "");
  return parts.length >= 2 ? parts.slice(-2).join("/") : null;
}
