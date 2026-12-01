/**
 * The body check, the quote guard's missing half.
 *
 * `quoteMatches` (../quote.ts) proves the atom's `sourceQuote` appears in the
 * source, but the body is the only part an agent is served. A model can quote a
 * sentence perfectly and still write `--force` where the source said
 * `--force-with-lease`, or 30 days where the source said 90.
 *
 * So the checkable tokens in the body (paths, command flags, URLs and numbers)
 * must each appear in the source as whole tokens; a substring match would pass
 * `--force` against `--force-with-lease`. Prose is not checked. Pure functions.
 */

/** What kind of checkable token this is. Carried so the drop reason can name it. */
type BodyFactKind = 'path' | 'flag' | 'url' | 'number';

interface BodyFact {
  kind: BodyFactKind;
  /**
   * The token as the body wrote it, with trailing sentence punctuation shaved -
   * and, for a number, with thousands separators removed, so `5,000` is reported
   * as `5000`. See {@link THOUSANDS_SEP}.
   */
  token: string;
}

/**
 * A URL, up to the first whitespace, with trailing sentence punctuation shaved.
 * Run FIRST so a URL's own slashes are never mistaken for a file path.
 */
const URL_RX = /\bhttps?:\/\/[^\s<>"')\]]+/gi;

/**
 * A file path: two or more slash-separated segments. The regex alone also matches
 * ordinary prose ("and/or", "read/write", "9/10"), so `looksLikePath` below is the
 * real filter.
 */
const PATH_RX = /\b[\w.@-]+(?:\/[\w.@-]+)+/g;

/**
 * A slash run is a path if it carries a dot (`schema.prisma`) or runs to three or
 * more segments (`src/lib/kg`). Two bare segments are ambiguous, so `packages/cli`
 * is not checked: a false negative leaves one token unchecked, while reading
 * "and/or" as a path would drop good atoms for a made-up reason.
 */
function looksLikePath(token: string): boolean {
  return token.includes('.') || token.split('/').length >= 3;
}

/**
 * A command flag. Long (`--force-with-lease`) or short (`-m`), and never the
 * `-` inside a hyphenated word, because a flag has to start at a word boundary
 * with whitespace or a quote in front of it.
 */
const FLAG_RX = /(?<=^|[\s"'`([])--?[A-Za-z][\w-]*/g;

/**
 * A number of two or more digits. One digit is excluded: single digits are
 * everywhere in prose ("a 3-way merge") and carry almost no risk of a misread
 * that matters.
 */
const NUMBER_RX = /\d{2,}/g;

/**
 * A thousands separator, and only that: a comma between a digit and exactly
 * three more digits.
 *
 * Both sides are normalized before any digit run is read, so a source writing
 * `5,000` and a body writing `5000` agree. Narrow on purpose: `September 20,
 * 2026` keeps its comma (a space follows), and so does `list 1,2,3` (only one
 * digit follows).
 */
const THOUSANDS_SEP = /(?<=\d),(?=\d{3}(?!\d))/g;

const normalizeDigits = (text: string): string =>
  text.replace(THOUSANDS_SEP, '');

/**
 * The comparable form of a digit run, or `null` when there is nothing left worth
 * checking.
 *
 * Leading zeros go, for the same reason {@link NUMBER_RX} skips single digits:
 * an ISO date against the same date spelled out yields a run like `09`, which
 * strips to `9` and falls under the two-digit bar. A reformatted date is not
 * the error class this guard exists to catch.
 */
function numberKey(digits: string): string | null {
  const key = digits.replace(/^0+(?=\d)/, '');
  return key.length >= 2 ? key : null;
}

/** Trailing punctuation a model leaves glued to a token mid-sentence. */
const TRAILING_PUNCT = /[.,;:!?)\]}'"`]+$/;

const strip = (token: string): string => token.replace(TRAILING_PUNCT, '');

/**
 * The checkable tokens in a body, de-duplicated, grouped by kind in the order the
 * kinds are taken.
 *
 * A token is claimed by the FIRST kind that matches it, most specific first, so
 * `https://x.dev/a/b` is one URL rather than a URL plus a path plus a number.
 */
export function extractBodyFacts(body: string): BodyFact[] {
  const facts: BodyFact[] = [];
  const seen = new Set<string>();
  let claimed = body;

  const take = (
    kind: BodyFactKind,
    rx: RegExp,
    keep?: (token: string) => boolean
  ): void => {
    for (const match of claimed.match(rx) ?? []) {
      const token = strip(match);
      if (!token || seen.has(token)) continue;
      if (keep && !keep(token)) continue;
      seen.add(token);
      facts.push({ kind, token });
    }
    // Blank out what this kind took so a later, looser kind cannot re-read it.
    // Only what was KEPT is blanked, so a rejected "and/or" still offers its
    // digits to the number pass.
    claimed = claimed.replace(rx, (m) =>
      seen.has(strip(m)) ? ' '.repeat(m.length) : m
    );
  };

  take('url', URL_RX);
  take('path', PATH_RX, looksLikePath);
  take('flag', FLAG_RX);
  // Numbers LAST and over normalized text, so `5,000` in the body is the one
  // token `5000` rather than the digit run `000`. Safe here and nowhere earlier:
  // every other kind has already taken what it wanted and blanked it to spaces,
  // which carry no separators.
  claimed = normalizeDigits(claimed);
  take('number', NUMBER_RX, (token) => numberKey(token) !== null);
  return facts;
}

/**
 * Every maximal token in the source, for whole-token lookup, each one both as
 * written and with trailing sentence punctuation shaved.
 *
 * Both forms, because the regex below eats `.` and `:` and a sentence ends in
 * one. Only the whole token minus its trailing punctuation is added, never a
 * prefix, so `--force` inside `--force-with-lease` stays ruled out. `=` is a
 * separator, so a source that writes `--depth=1` supports a body that writes
 * `--depth`.
 */
function sourceTokens(source: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of source.match(/[\w.:@/+-]+/g) ?? []) {
    tokens.add(match);
    const bare = strip(match);
    if (bare) tokens.add(bare);
  }
  return tokens;
}

/**
 * Whether one fact is supported by the source.
 *
 * Case: paths and URLs are compared case-insensitively, because a model re-cases
 * freely and a re-cased path is not the error class this guard exists to catch.
 * Flags are compared case-sensitively, because `-v` and `-V` are different flags
 * in most tools and a silent swap is exactly the kind of error that matters.
 */
function isSupported(fact: BodyFact, index: SourceIndex): boolean {
  // Digit runs, not whole tokens: a source writing `5000ms` supports a body
  // writing `5000`, while a source writing `5000` must not support `500`.
  if (fact.kind === 'number') {
    const key = numberKey(fact.token);
    // Unreachable via `extractBodyFacts`, which drops these; belt for a caller
    // that builds a fact by hand.
    return key === null || index.digitRuns.has(key);
  }
  if (fact.kind === 'flag') return index.tokens.has(fact.token);
  return index.lowerTokens.has(fact.token.toLowerCase());
}

interface SourceIndex {
  tokens: Set<string>;
  lowerTokens: Set<string>;
  digitRuns: Set<string>;
}

function indexSource(source: string): SourceIndex {
  const tokens = sourceTokens(source);
  const digitRuns = new Set<string>();
  for (const run of normalizeDigits(source).match(NUMBER_RX) ?? []) {
    const key = numberKey(run);
    if (key) digitRuns.add(key);
  }
  return {
    tokens,
    lowerTokens: new Set([...tokens].map((t) => t.toLowerCase())),
    digitRuns,
  };
}

/**
 * The facts in `body` that do not appear in `source`. Empty means the body is
 * supported; a non-empty result is the evidence, so a log can say which token
 * went missing.
 */
export function unsupportedBodyFacts(body: string, source: string): BodyFact[] {
  const facts = extractBodyFacts(body);
  if (facts.length === 0) return [];
  const index = indexSource(source);
  return facts.filter((fact) => !isSupported(fact, index));
}
