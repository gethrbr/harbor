/**
 * The verbatim-quote guard helpers.
 *
 * Every distilled `CandidateAtom` must carry a `sourceQuote` that actually
 * appears in the source thread (anti-hallucination). The spike found a strict
 * char-for-char match too brittle (it nuked a real atom when the model
 * re-cased a quote), so the match is fuzzy: lowercase + whitespace-collapsed
 * substring. Shared by the connector's distill guard and the worker's
 * per-candidate source attribution.
 */

/**
 * Curly quotes and their look-alikes, read as the straight ones. A web page or
 * a Word file writes "repo’s"; the model quoting it often writes "repo's", which
 * the guard would drop as invented. One character for one, so a match still
 * means the same span of the source.
 */
const SINGLE_QUOTES = /[‘’‚‛′]/g;
const DOUBLE_QUOTES = /[“”„‟″]/g;

/** Lowercase, straighten quotes, collapse all whitespace runs to one space, trim. */
export function normalizeForQuote(text: string): string {
  return text
    .toLowerCase()
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Does `haystack` contain `needle` under fuzzy (normalized) matching? */
export function quoteMatches(haystack: string, needle: string): boolean {
  const n = normalizeForQuote(needle);
  if (!n) return false;
  return normalizeForQuote(haystack).includes(n);
}

/** Where a model joins two pieces of the source into one quote. */
const STITCH = /\s*;\s*|(?<=[.!?])\s+|\s+[—–]\s+/;
/** Every piece must say something on its own: "fix it" appears anywhere. */
const MIN_PIECE_WORDS = 4;

/**
 * A quote without what the model wrapped around it: one pair of quotation
 * marks around the whole span, or an ellipsis where it cut in or out. Only the
 * wrapping goes; the span inside must still match.
 */
function unwrapQuote(quote: string): string {
  const cut = quote
    .trim()
    .replace(/^(?:\.{3}|…)\s*/, '')
    .replace(/\s*(?:\.{3}|…)$/, '');
  const wrapped = /^["“'‘]([\s\S]+)["”'’]$/.exec(cut);
  return (wrapped ? wrapped[1] : cut).trim();
}

/**
 * The part of `quote` that is verbatim in `haystack`, or undefined when none
 * of it can be trusted.
 *
 * A quote that matches whole is returned as it is. Otherwise it is read as
 * pieces the model stitched together ("A, so B. C." quoted as "A; C."), kept
 * only when every piece is verbatim and at least `MIN_PIECE_WORDS` long. The
 * first piece is returned, because a quote is stored as a substring of the
 * source. Every piece must come from one of `homes` (each one person's words,
 * in attribution order), so one person's sentence cannot carry a stranger's.
 */
export function groundedQuote(
  haystack: string,
  quote: string,
  homes: readonly string[] = [haystack]
): string | undefined {
  if (quoteMatches(haystack, quote)) return quote;
  // Tried only after the quote as written, so a quote whose own quotation
  // marks are in the source is never cut.
  const unwrapped = unwrapQuote(quote);
  if (unwrapped && unwrapped !== quote.trim()) {
    const inner = groundedQuote(haystack, unwrapped, homes);
    if (inner) return inner;
  }
  // A full stop the source never had: a bullet in a rules file ends with no
  // period, but the model closes its quote with one. Only trailing punctuation
  // goes; the rest must still match, and what is kept is a real substring of
  // the source.
  const unpunctuated = quote.trim().replace(/[.,;:!?]+$/, '');
  if (unpunctuated !== quote.trim() && quoteMatches(haystack, unpunctuated)) {
    return unpunctuated;
  }
  // The join's own punctuation goes too: "A, so B." quoted as "A. C." ends
  // its first piece with a period the source never had there.
  const pieces = quote
    .split(STITCH)
    .map((piece) => piece.trim().replace(/[.,;:!?]+$/, ''))
    .filter(Boolean);
  if (pieces.length < 2) return undefined;
  if (pieces.some((piece) => piece.split(/\s+/).length < MIN_PIECE_WORDS)) {
    return undefined;
  }
  const home = homes.find((text) => quoteMatches(text, pieces[0]));
  if (!home) return undefined;
  return pieces.every((piece) => quoteMatches(home, piece))
    ? pieces[0]
    : undefined;
}
