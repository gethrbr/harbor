/**
 * Does a distilled atom read like a release note rather than a rule?
 *
 * The PR and MR prompts ask for the conventions a change "establishes", so the
 * model returns sentences like "The hook now waits 6500 ms for the first read".
 * Those are true only because the change merged. A durable rule states the
 * requirement ("pass Z to X"), which this does not match. A match drops the
 * atom, so widen the patterns only with a test case.
 *
 * It tests the body, not `sourceQuote`: a PR description describes a change by
 * definition. Read only by the arms whose item is a change.
 */

/** Past-tense verbs that turn "has been" / "was" into a report of a change. */
const CHANGE_VERBS =
  '(?:changed|added|removed|moved|deleted|replaced|updated|renamed|fixed|refactored|consolidated|migrated|introduced|dropped|switched|converted|extracted|split|merged|reverted|addressed|upgraded|downgraded|bumped|raised|lowered|reduced|increased|swapped)';

const CHANGE_NOTE = new RegExp(
  [
    // "X now does Y", "is now", "are now": behaviour this change switched on.
    // Not "from now on", the adoption marker a real CONVENTION carries, and not
    // the time phrases "for now" / "until now" / "right now" / "by now".
    String.raw`(?<!\b(?:from|for|until|right|by)\s)\bnow\b(?!\s+on\b)`,
    String.raw`\bno longer\b`,
    String.raw`\b(?:has|have|had)\s+been\s+${CHANGE_VERBS}\b`,
    String.raw`\b(?:was|were)\s+${CHANGE_VERBS}\b`,
  ].join('|'),
  'i'
);

export function isChangeNote(body: string): boolean {
  return CHANGE_NOTE.test(body);
}
