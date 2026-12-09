/**
 * Lowercase and drop punctuation, keeping the letters, combining marks and
 * digits of every script. Dropping non-Latin letters would make any two
 * Hebrew, Arabic, Cyrillic or CJK sentences normalise to `''` and score 1.0.
 * Marks stay because Devanagari vowel signs and Hebrew points are part of the
 * word.
 */
export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, '')
    .trim();
}

/** A rule filed under its heading: "Testing: Run the suite before a push". */
const TOPIC_PREFIX = /^([^:\n]{1,80}):\s+(?=\S)/;

/**
 * Two rules with the heading they share taken off both.
 *
 * A rules file imported without a model files each rule as "<section>: <rule>"
 * (`rulesFileVerbatim`), so two short rules of one section share most of their
 * characters and read as one rule restated: held, or archived as a near-duplicate.
 * Compared without the heading, they are judged on what each says. Text with no
 * heading, or with different ones, comes back as it was.
 */
export function withoutSharedTopic(
  a: string,
  b: string
): readonly [string, string] {
  const left = a.trim();
  const right = b.trim();
  const topicA = TOPIC_PREFIX.exec(left);
  const topicB = TOPIC_PREFIX.exec(right);
  if (topicA === null || topicB === null) return [a, b];
  const topic = normalize(topicA[1]);
  if (topic === '' || topic !== normalize(topicB[1])) return [a, b];
  return [left.slice(topicA[0].length), right.slice(topicB[0].length)];
}

/**
 * Edit distance in two rows of `b.length + 1` numbers, not a full m x n table: two
 * long texts used to allocate m x n cells and could exhaust the server's memory.
 */
function levenshteinDistance(a: string, b: string): number {
  // A JSON body can carry an object where text belongs; a loop must never run to its `length`.
  if (typeof a !== 'string' || typeof b !== 'string')
    throw new TypeError('edit distance compares text');
  const n = b.length;
  let previous = new Uint32Array(n + 1);
  let current = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) previous[j] = j;

  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= n; j++) {
      current[j] =
        a[i - 1] === b[j - 1]
          ? previous[j - 1]!
          : 1 + Math.min(previous[j]!, current[j - 1]!, previous[j - 1]!);
    }
    [previous, current] = [current, previous];
  }

  return previous[n]!;
}

export function levenshteinSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

/* ------------------------------------------------------------------------------------------------
 * Thresholded similarity - for callers comparing every pair in a pool
 *
 * `levenshteinSimilarity` above is the right tool for a handful of comparisons and the wrong one for
 * a quadratic sweep: it allocates `m + 1` JS arrays per call and always computes the exact distance,
 * even when the caller only wants to know whether a floor is cleared.
 *
 * The arithmetic below is exact, so a pair rejected here is provably below the floor, never merely
 * "probably".
 * ---------------------------------------------------------------------------------------------- */

/**
 * `a`–`z` → 0-25, `0`–`9` → 26-35, whitespace → 36, everything else → 37. `normalize()` produces
 * nothing outside the first 37, and the catch-all keeps the bound below valid for un-normalized
 * input rather than silently wrong.
 */
const CHAR_BUCKETS = 38;

/**
 * `(1 - floor) * maxLen` is real arithmetic on binary floats: `(1 - 0.85) * 20` evaluates to
 * `2.9999999999999996`, and flooring that gives 2 where the answer is 3. The epsilon corrects the
 * representation error only - it is far smaller than one edit, so it can never widen the tolerance
 * by a whole distance unit.
 */
const FLOOR_EPSILON = 1e-9;

/**
 * A string plus the per-character counts the pruning bound needs. Built ONCE per pool person; the
 * whole point is that a quadratic sweep must not recompute per-item state per pair.
 */
interface LexicalCandidate {
  readonly text: string;
  readonly counts: Int32Array;
}

export function lexicalCandidate(text: string): LexicalCandidate {
  // A JSON body can carry an object where text belongs; a loop must never run to its `length`.
  if (typeof text !== 'string')
    throw new TypeError('a lexical candidate is built from text');
  const counts = new Int32Array(CHAR_BUCKETS);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 97 && code <= 122) counts[code - 97]! += 1;
    else if (code >= 48 && code <= 57) counts[26 + code - 48]! += 1;
    else if (code === 32 || code === 9 || code === 10 || code === 13)
      counts[36]! += 1;
    else counts[37]! += 1;
  }
  return { text, counts };
}

/**
 * The exact Levenshtein similarity of `a` and `b` when it clears `floor`, and `null` when it
 * provably does not. Identical to `levenshteinSimilarity(a.text, b.text)` for every pair it returns
 * a number for - same integer distance, same division - so swapping a threshold comparison onto
 * this function changes cost and nothing else.
 *
 * Three exact filters, cheapest first:
 *
 * 1. Length. `lev >= |len(a) - len(b)|`, so a length gap wider than the tolerance decides the
 *    pair with no work at all. (This subsumes the min/max length-ratio prune it replaced.)
 * 2. Character counts. One edit moves the character multiset by at most 2 (a substitution takes
 *    one count down and another up; an insert or delete moves one), so
 *    `Σ|count_a(c) - count_b(c)| <= 2 * lev` and therefore `lev >= ceil(L1 / 2)`. Bucketing several
 *    characters together only weakens the bound, never breaks it.
 * 3. Banded DP with a row bail-out. Two `Int32Array` rows instead of `m + 1` boxed arrays, cells
 *    limited to the `±k` diagonal band that a distance of `k` can reach, and an exit the moment an
 *    entire row exceeds `k` - every later row is `>=` that row's minimum, so the answer is settled.
 */
export function similarityAtLeast(
  a: LexicalCandidate,
  b: LexicalCandidate,
  floor: number
): number | null {
  if (a.text === b.text) return 1;

  const lenA = a.text.length;
  const lenB = b.text.length;
  const maxLen = lenA > lenB ? lenA : lenB;
  if (maxLen === 0) return 1;

  const tolerance = Math.floor((1 - floor) * maxLen + FLOOR_EPSILON);
  if (tolerance < 0) return null;

  const lengthGap = lenA > lenB ? lenA - lenB : lenB - lenA;
  if (lengthGap > tolerance) return null;

  let l1 = 0;
  for (let bucket = 0; bucket < CHAR_BUCKETS; bucket++) {
    const delta = a.counts[bucket]! - b.counts[bucket]!;
    l1 += delta < 0 ? -delta : delta;
  }
  if (l1 > 2 * tolerance) return null;

  const distance = boundedDistance(a.text, b.text, tolerance);
  if (distance > tolerance) return null;
  return 1 - distance / maxLen;
}

/**
 * Scratch rows for `boundedDistance`, grown on demand and reused across calls. Safe to share at
 * module scope because the DP is fully synchronous - there is no `await` between the two rows being
 * claimed and the result being returned, so no second caller can interleave.
 */
let scratchRowA = new Int32Array(0);
let scratchRowB = new Int32Array(0);

/** The exact distance when it is `<= tolerance`, and `tolerance + 1` when it is greater. */
function boundedDistance(a: string, b: string, tolerance: number): number {
  const m = a.length;
  const n = b.length;
  const tooFar = tolerance + 1;

  if (scratchRowA.length < n + 2) {
    scratchRowA = new Int32Array(n + 2);
    scratchRowB = new Int32Array(n + 2);
  }
  let prev = scratchRowA;
  let curr = scratchRowB;

  for (let j = 0; j <= n; j++) prev[j] = j <= tolerance ? j : tooFar;

  for (let i = 1; i <= m; i++) {
    const lo = i - tolerance > 1 ? i - tolerance : 1;
    const hi = i + tolerance < n ? i + tolerance : n;
    const charA = a.charCodeAt(i - 1);

    curr[0] = i <= tolerance ? i : tooFar;
    // The cell just below the band, and the one just above it, are read by the NEXT row; they are
    // outside this row's band and must not carry a stale value from two rows ago.
    if (lo > 1) curr[lo - 1] = tooFar;

    // Seeded from column 0, not from `tooFar`: column 0 is inside the band while `i <= tolerance`,
    // and when `b` is empty it is the only cell in the row. Seeding with `tooFar` would bail out
    // every such row as unreachable and falsely reject `('a', '')`.
    let rowMin = curr[0]!;
    for (let j = lo; j <= hi; j++) {
      const substitute = prev[j - 1]! + (charA === b.charCodeAt(j - 1) ? 0 : 1);
      const remove = prev[j]! + 1;
      const insert = curr[j - 1]! + 1;
      let best = substitute < remove ? substitute : remove;
      if (insert < best) best = insert;
      if (best > tooFar) best = tooFar;
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (hi < n) curr[hi + 1] = tooFar;

    if (rowMin > tolerance) return tooFar;

    const finished = prev;
    prev = curr;
    curr = finished;
  }

  return prev[n]!;
}

/**
 * The first of `existing` whose similarity to `body` reaches `threshold`, in
 * the order given (not the closest: the name is older than the behaviour).
 *
 * Uses `similarityAtLeast`, not `levenshteinSimilarity`. This is the capture
 * path's anchor guard, run once per capture against every live atom in the
 * workspace, so the exact quadratic DP would cost seconds of synchronous CPU.
 * The answer is identical; only the work a clear miss costs is gone.
 */
export function findBestMatch(
  body: string,
  existing: Array<{ id: string; body: string }>,
  threshold = 0.8
): { id: string; body: string } | null {
  const challenger = lexicalCandidate(normalize(body));

  for (const conv of existing) {
    const similarity = similarityAtLeast(
      challenger,
      lexicalCandidate(normalize(conv.body)),
      threshold
    );
    if (similarity !== null) {
      return { id: conv.id, body: conv.body };
    }
  }

  return null;
}
