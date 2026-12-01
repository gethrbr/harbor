/**
 * Does a capture restate a live rule, or does it change it?
 *
 * `staging.service.ts`'s anchor guard compares a new capture to every live
 * atom by character distance and, at 0.85 or above, creates no staged row,
 * reinforces the matched atom and answers `reinforced`. Character distance
 * cannot see a negation or a number:
 *
 * | live rule                                   | new capture                | sim   |
 * |---------------------------------------------|----------------------------|-------|
 * | Always run prisma migrate dev before ...     | Never run prisma ...       | 0.927 |
 * | The API gateway timeout is 30 seconds ...    | ... is 60 seconds ...      | 0.989 |
 * | Deploys ... from the main branch only        | ... from the release ...   | 0.895 |
 *
 * Swallowing those would tell the agent the new version is already known,
 * strengthen the old rule, and keep the contradiction from reaching /review.
 *
 * So only a true restatement may reinforce. Two bodies restate each other when
 * every token one has and the other lacks is a function word, or is the same
 * word in another inflection. Anything else (a polarity word, a number, a noun
 * the other side does not carry, or the same words in a different order) falls
 * through to staging, where the contradiction router decides. That router sits
 * below this guard, so this guard's only job is to not steal its input.
 *
 * The asymmetry is deliberate. A near-duplicate wrongly sent to /review costs
 * one click. A reversal wrongly swallowed costs the workspace a rule it believes
 * it changed, silently, with the old one strengthened.
 */

/**
 * Words whose presence on one side and absence on the other can flip what a
 * rule requires, even when the rest of the sentence is identical. Modals and
 * quantifiers are here and not in {@link STOP_WORDS} for that reason: "must" and
 * "may" are the rule, and "all" is not "some".
 */
const POLARITY_TOKENS: ReadonlySet<string> = new Set([
  'no',
  'not',
  'never',
  'none',
  'nothing',
  'nobody',
  'dont',
  'doesnt',
  'didnt',
  'wont',
  'cant',
  'cannot',
  'shouldnt',
  'mustnt',
  'isnt',
  'arent',
  'always',
  'must',
  'should',
  'shall',
  'may',
  'might',
  'can',
  'could',
  'would',
  'required',
  'require',
  'requires',
  'optional',
  'avoid',
  'forbid',
  'forbidden',
  'prohibited',
  'allow',
  'allowed',
  'deny',
  'denied',
  'block',
  'blocked',
  'enable',
  'enabled',
  'disable',
  'disabled',
  'skip',
  'on',
  'off',
  'all',
  'any',
  'every',
  'each',
  'some',
  'only',
  'except',
  'unless',
  'before',
  'after',
  'first',
  'last',
]);

/**
 * Function words. A difference made only of these is a rewording.
 *
 * Kept to articles, prepositions, conjunctions, plain auxiliaries and
 * pronouns. Every verb that carries an instruction ("use", "run", "prefer") is
 * deliberately ABSENT: dropping one changes what the rule tells somebody to do.
 */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'at',
  'by',
  'for',
  'with',
  'from',
  'into',
  'as',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'am',
  'do',
  'does',
  'did',
  'has',
  'have',
  'had',
  'will',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'we',
  'our',
  'us',
  'you',
  'your',
  'they',
  'their',
  'them',
  'he',
  'she',
  'his',
  'her',
  'i',
  'my',
  'me',
  'there',
  'here',
  'so',
  'then',
  'than',
  'because',
  'please',
  'just',
  'also',
  'very',
  'really',
]);

/**
 * The shortest prefix that may stand in for a shared stem. Below four, `pro`
 * would pair `prod` with `promote` and `use` would pair with `user`.
 */
const MIN_STEM_LENGTH = 4;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** One token is the other with an inflection on the end: commit / committing. */
function sharesStem(a: string, b: string): boolean {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length < MIN_STEM_LENGTH) return false;
  return longer.startsWith(shorter);
}

/** Tokens in `from` that `against` cannot account for, counting duplicates. */
function unmatchedTokens(from: string[], against: string[]): string[] {
  const pool = [...against];
  const left: string[] = [];

  for (const token of from) {
    const exact = pool.indexOf(token);
    if (exact !== -1) {
      pool.splice(exact, 1);
      continue;
    }
    const stem = pool.findIndex((other) => sharesStem(token, other));
    if (stem !== -1) {
      pool.splice(stem, 1);
      continue;
    }
    left.push(token);
  }

  return left;
}

/** A token that cannot be dropped or added without changing what a rule says. */
function carriesMeaning(token: string): boolean {
  if (POLARITY_TOKENS.has(token)) return true;
  if (/\d/.test(token)) return true;
  return !STOP_WORDS.has(token);
}

/**
 * True only when `candidate` says the same thing as `incumbent` in different
 * words. Pure, so it is cheap to pin with a table of worked examples.
 *
 * Two bodies built from the same tokens in a different order are not a
 * restatement. "Use pnpm, not npm" and "Use npm, not pnpm" have identical token
 * multisets and opposite meanings, and that pair is exactly the shape a repo
 * produces when it switches package manager.
 */
export function isRestatement(incumbent: string, candidate: string): boolean {
  const incumbentTokens = tokenize(incumbent);
  const candidateTokens = tokenize(candidate);

  if (incumbentTokens.length === 0 || candidateTokens.length === 0) {
    return false;
  }

  const added = unmatchedTokens(candidateTokens, incumbentTokens);
  const removed = unmatchedTokens(incumbentTokens, candidateTokens);

  if (added.some(carriesMeaning) || removed.some(carriesMeaning)) return false;

  // The tokens match, but a set-based test would stop here and be
  // wrong. "Use pnpm, not npm" and "Use npm, not pnpm" carry the same tokens in
  // a different order, and that pair is how a repo switches package manager.
  // The meaning-carrying tokens must line up in sequence, not merely be present.
  const incumbentKeyTokens = incumbentTokens.filter(carriesMeaning);
  const candidateKeyTokens = candidateTokens.filter(carriesMeaning);
  if (incumbentKeyTokens.length !== candidateKeyTokens.length) return false;

  return incumbentKeyTokens.every((token, index) => {
    const other = candidateKeyTokens[index];
    return other !== undefined && (token === other || sharesStem(token, other));
  });
}
