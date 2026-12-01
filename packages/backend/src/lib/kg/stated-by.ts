/**
 * Whether a person really typed the words an agent passes as
 * `evidence.statedBy`.
 *
 * A convention a person stated goes live at full weight (`isPersonStated`),
 * because the person is the approval. The agent's say-so alone is not
 * evidence that a person said anything: a model that paraphrased the person,
 * or put words in their mouth, would get the person's weight.
 *
 * The prompt hook saw the line typed, so the hook vouches for it. It
 * sends a fingerprint of each line its rule note quoted, never the words
 * (`_spoken-rule.mjs#statedLineHashes`), on the session event it already posts.
 * This module keeps those fingerprints for a day under the session's owner. A
 * capture whose `statedBy` matches one keeps it; one that does not loses it and
 * enters on trial, like any agent conclusion, with the words kept as a snippet
 * so a reviewer still reads what the agent says was said.
 *
 * It raises the bar; it is not a wall. The hook runs on the person's
 * machine under the person's token, so an agent with a shell could post a
 * fingerprint itself. What it stops is the common failure: a model rewording or
 * inventing the person's words inside an MCP call.
 *
 * `statedLineWords` has a twin in `packages/cli/src/hooks/_spoken-rule.mjs`.
 * A change to one that the other does not copy attests nothing, silently. Both
 * suites pin the same vectors (`stated-by.test.ts`, `spoken-rule.test.ts`).
 */
import { createHash } from 'node:crypto';

import {
  type CaptureEvidence,
  EVIDENCE_SNIPPETS_MAX,
} from '@/lib/kg/capture-evidence';
import logger from '@/lib/utils/logger';

// `natural`'s umbrella import pulls in ESM Jest cannot transform; the Porter
// stemmer is a pure-CommonJS submodule, imported directly as
// `services/knowledge-graph/text.ts` does.
/* eslint-disable @typescript-eslint/no-require-imports */
const PorterStemmer: {
  stem: (word: string) => string;
} = require('natural/lib/natural/stemmers/porter_stemmer');
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * How long a fingerprint vouches. A rule is recorded on its own turn or at the
 * turn's Stop, minutes later; a day covers a session left open overnight, and
 * the hook sends a carried line's fingerprint again on the turn it carries it.
 */
const STATED_LINE_TTL_SECONDS = 24 * 60 * 60;

/** At most this many per event: the note quotes three lines, two forms each. */
export const STATED_HASHES_MAX = 8;

/** A hex SHA-256, the only shape the route accepts. */
export const STATED_HASH_RE = /^[0-9a-f]{64}$/;

/** Changing what is hashed means a new tag, so old fingerprints stop matching. */
const HASH_TAG = 'harbor-stated-by:v1:';
const KEY_PREFIX = 'stated-by:v1';

/** Whose prompt it was: the identity the hook posted under. */
interface StatedLineOwner {
  workspaceId: string;
  userId: string;
}

/**
 * The words alone: letters and digits in any script, lowercased, accents and
 * vowel points dropped, everything else one space. So "Never push to master!"
 * and "never push to master" are one line, and an agent that re-punctuates the
 * person still matches, while one that changes a word does not.
 */
export function statedLineWords(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Words too common to say what a rule is about. The negations are not here:
 * "never push to master" and "push to master" must not read as one rule.
 */
const FILLER_WORDS = new Set([
  'about',
  'all',
  'also',
  'and',
  'any',
  'are',
  'because',
  'but',
  'can',
  'could',
  'for',
  'from',
  'had',
  'has',
  'have',
  'here',
  'how',
  'into',
  'its',
  'just',
  'our',
  'should',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'they',
  'this',
  'was',
  'were',
  'what',
  'when',
  'which',
  'who',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

/** Short words that still change what a rule says. */
const SHORT_WORDS_KEPT = new Set(['no']);

/**
 * Plain negations, read as one word: "don't push" and "never push" say the
 * same. The apostrophe-less forms are how people type them, or what is left
 * when `NOT_CONTRACTION_RE` misses a quote mark.
 */
const PLAIN_NEGATIONS = new Set([
  'no',
  'not',
  'never',
  'nor',
  'cannot',
  'don',
  'dont',
  'cant',
  'wont',
  'isnt',
  'arent',
  'doesnt',
  'didnt',
  'shouldnt',
  'mustnt',
]);
const NOT = 'not';

/**
 * Words that turn a rule into its opposite, after `ruleSequence` stems them:
 * the plain negation, and the words that undo what they name ("disable",
 * "skip", "off"). Each is its own kind, and each side must hold the same ones
 * the same number of times ({@link sameNegations}).
 */
const NEGATIONS = new Set([
  NOT,
  ...[
    'none',
    'neither',
    'without',
    'unless',
    'disable',
    'disallow',
    'deny',
    'forbid',
    'prohibit',
    'ban',
    'block',
    'avoid',
    'prevent',
    'skip',
    'ignore',
    'bypass',
    'stop',
    'off',
    'false',
    'reject',
    'exclude',
    'remove',
    'hide',
  ].map((word) => PorterStemmer.stem(word)),
]);

/**
 * Opposites that are not negations: a capture may drop one, never swap it
 * ("run the tests after deploying" is not "before deploying").
 */
const OPPOSITES: ReadonlyArray<readonly [string, string]> = (
  [
    ['before', 'after'],
    ['more', 'less'],
    ['increase', 'decrease'],
    ['higher', 'lower'],
    ['upper', 'lower'],
    ['min', 'max'],
    ['minimum', 'maximum'],
    ['first', 'last'],
    ['public', 'private'],
    ['open', 'close'],
    ['sync', 'async'],
    ['encrypt', 'decrypt'],
    ['lock', 'unlock'],
    ['must', 'may'],
    ['required', 'optional'],
  ] as const
).map(([one, other]) => [PorterStemmer.stem(one), PorterStemmer.stem(other)]);

/** A correction's opening "no," or "nope.", which answers the agent. */
const LEADING_NO_RE = /^\s*(?:no|nope|nah)\s*[,.!:;-]\s*/i;

/** "don't", "can't", "isn't": the negation is the "n't", gone once split. */
const NOT_CONTRACTION_RE = /n['’‘]t\b/giu;

/** The share of each side's words the other must hold. */
const SAME_RULE_SHARE = 0.5;

/** The words that say what a rule is, in order, stemmed, filler aside. */
function ruleSequence(text: string): string[] {
  return statedLineWords(text.replace(NOT_CONTRACTION_RE, ' not'))
    .split(' ')
    .filter((word) => word.length >= 3 || SHORT_WORDS_KEPT.has(word))
    .filter((word) => !FILLER_WORDS.has(word))
    .map((word) =>
      PLAIN_NEGATIONS.has(word) ? NOT : PorterStemmer.stem(word)
    );
}

/**
 * The person's line and the capture, each as {@link ruleSequence} reads it,
 * without the "no," that answers the agent ("No, store money as integer
 * cents" states no "no").
 *
 * The capture loses its own only when the line opens with one too: Slack
 * Remember records the person's message as it was typed, so a line and a
 * capture that both open "No, ..." are one line, and stripping one side alone
 * read it as an added negation. A capture that alone opens with one keeps it,
 * as that "no" is a word the person did not type. `LEADING_NO_RE` needs the
 * punctuation, so "No pushing to main" is a rule's "no" and is never stripped.
 */
function statedSequences(
  content: string,
  statedBy: string
): { said: string[]; captured: string[] } {
  const answersAgent = LEADING_NO_RE.test(statedBy);
  return {
    said: ruleSequence(statedBy.replace(LEADING_NO_RE, '')),
    captured: ruleSequence(
      answersAgent ? content.replace(LEADING_NO_RE, '') : content
    ),
  };
}

/**
 * Each side holds the same negations, each as many times. Not parity: "never
 * run lint before committing, skip it" holds two negations the person did not
 * type, and reads as the opposite of "run lint before committing".
 */
function sameNegations(
  said: readonly string[],
  captured: readonly string[]
): boolean {
  const counts = (words: readonly string[]): string =>
    words
      .filter((word) => NEGATIONS.has(word))
      .sort()
      .join(' ');
  return counts(said) === counts(captured);
}

/** No opposite leans one way on one side and the other way on the other. */
function sameDirections(said: Set<string>, captured: Set<string>): boolean {
  const lean = (words: Set<string>, [one, other]: readonly [string, string]) =>
    words.has(one) === words.has(other) ? null : words.has(one) ? one : other;
  return OPPOSITES.every((pair) => {
    const saidLean = lean(said, pair);
    const capturedLean = lean(captured, pair);
    return (
      saidLean === null || capturedLean === null || saidLean === capturedLean
    );
  });
}

/**
 * Security: whether `content` says
 * what the attested `statedBy` line says. The attestation proves the person
 * typed the line, not that the capture is that line: an agent sees the
 * person's prompts, and could quote one they typed today beside a rule of its
 * own. So at least half the line's words must be in the capture and at least
 * half the capture's words in the line, distinct and stemmed, filler aside.
 * An agent may still reword ("When committing: run the full test suite" for
 * "we always run the tests before committing"); it may not swap the rule, pin
 * one of its own onto the person's sentence, add or drop a negation, or turn
 * one word into its opposite ("enable" for "disable", "on" for "off").
 *
 * This is the first half of the replace bar ({@link capturedWithinStated})
 * and is not used for the weight. As a weight bar it would deny the person's
 * weight to a "yes" to a rule the agent proposed, to a rewording that gives
 * the reason ("so broken code does not reach CI" adds a negation) and to most
 * lines not in English. The weight is the hook's word alone
 * ({@link attestStatedBy}).
 *
 * Word order is not read here, so a "never" moved onto another verb of
 * the same line passes. {@link capturedWithinStated} reads the order.
 */
export function capturedAsStated(content: string, statedBy: string): boolean {
  const { said: saidWords, captured: capturedWords } = statedSequences(
    content,
    statedBy
  );
  const said = new Set(saidWords);
  const captured = new Set(capturedWords);
  if (said.size === 0 || captured.size === 0) return false;
  // Overlap alone reads "push to master" as "never push to master".
  if (!sameNegations(saidWords, capturedWords)) return false;
  if (!sameDirections(said, captured)) return false;
  const shared = [...said].filter((word) => captured.has(word)).length;
  return (
    shared >= said.size * SAME_RULE_SHARE &&
    shared >= captured.size * SAME_RULE_SHARE
  );
}

/**
 * The bar for replacing a live rule with no review, which
 * {@link capturedAsStated} is too loose for. A rewording may add words ("the
 * full test suite"), and so may an agent pinning a short rule of its own onto
 * the person's line, and here the cost is a rule every session stops
 * following. So the capture must be an unbroken run of the words the person typed, in their
 * order: dropping the words between a "never" and its verb, or moving it, would
 * point it at another one. A capture that rewords goes to Review instead.
 */
export function capturedWithinStated(
  content: string,
  statedBy: string
): boolean {
  if (!capturedAsStated(content, statedBy)) return false;
  const { said, captured } = statedSequences(content, statedBy);
  return ` ${said.join(' ')} `.includes(` ${captured.join(' ')} `);
}

/** The line's fingerprint, or null when it has no words to vouch for. */
export function statedLineHash(text: string): string | null {
  const words = statedLineWords(text);
  if (words === '') return null;
  return createHash('sha256').update(`${HASH_TAG}${words}`).digest('hex');
}

function statedKey(owner: StatedLineOwner, hash: string): string {
  return `${KEY_PREFIX}:${owner.workspaceId}:${owner.userId}:${hash}`;
}

/**
 * With no shared store the fingerprints live in this process. Bounded, oldest first out, because nothing else ever empties it.
 */
const MEMORY_MAX = 10_000;
const memory = new Map<string, number>();

function rememberInMemory(keys: readonly string[], now: number): void {
  const expiresAt = now + STATED_LINE_TTL_SECONDS * 1000;
  for (const key of keys) {
    memory.delete(key);
    memory.set(key, expiresAt);
  }
  while (memory.size > MEMORY_MAX) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

function seenInMemory(key: string, now: number): boolean {
  const expiresAt = memory.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  memory.delete(key);
  return false;
}

/**
 * Keep the fingerprints the hook sent for this prompt. Throws on a Redis
 * failure: the caller decides that a lost fingerprint costs a weight, never the
 * event.
 */
export async function rememberStatedLines(
  owner: StatedLineOwner,
  hashes: readonly string[]
): Promise<void> {
  const keys = [...new Set(hashes)]
    .filter((hash) => STATED_HASH_RE.test(hash))
    .slice(0, STATED_HASHES_MAX)
    .map((hash) => statedKey(owner, hash));
  if (keys.length === 0) return;
  rememberInMemory(keys, Date.now());
}

/** Whether a hook vouched for these words under this owner in the last day. */
export async function wasStated(
  owner: StatedLineOwner,
  text: string
): Promise<boolean> {
  const hash = statedLineHash(text);
  if (hash === null) return false;
  const key = statedKey(owner, hash);
  return seenInMemory(key, Date.now());
}

/** Whether the words came through, for `kg_capture_recorded`. */
type StatedByCheck = 'attested' | 'unattested' | null;

/**
 * Keep `statedBy` only when a hook vouched for it.
 *
 * Fails closed. A store that cannot be read vouches for nothing: the
 * rule still records, on trial, and nothing is blocked (capture is never
 * blocked). Trusting words nobody checked is the defect this module exists to
 * close.
 *
 * A line the hook saw typed keeps the person's weight, whatever the agent
 * records beside it. Requiring the capture to say what the line says as well
 * ({@link capturedAsStated}) would deny the weight to the commonest
 * person-stated rules: a "yes" to a rule the agent proposed, a rewording with
 * its reason, a line not in English. What an attested line cannot do alone is
 * replace a live rule with no review: that needs {@link capturedWithinStated}
 * (`typedByPerson` in `learning-capture.service.ts`).
 */
export async function attestStatedBy(
  evidence: CaptureEvidence | undefined,
  owner: StatedLineOwner
): Promise<{ evidence: CaptureEvidence | undefined; check: StatedByCheck }> {
  const words = evidence?.statedBy;
  if (!evidence || !words) return { evidence, check: null };

  let seen = false;
  try {
    seen = await wasStated(owner, words);
  } catch (error: unknown) {
    logger.warn('[capture] stated-by check failed (fail-closed)', {
      workspaceId: owner.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (seen) return { evidence, check: 'attested' };

  const kept: CaptureEvidence = { ...evidence };
  delete kept.statedBy;
  const snippets = kept.snippets ?? [];
  // A full set of snippets keeps its five: the words never push one out.
  if (snippets.length < EVIDENCE_SNIPPETS_MAX) {
    kept.snippets = [...snippets, words];
  }
  return {
    evidence: Object.keys(kept).length > 0 ? kept : undefined,
    check: 'unattested',
  };
}

/** Test seam: forget every fingerprint kept in this process. */
export function __resetStatedLinesForTests(): void {
  memory.clear();
}
