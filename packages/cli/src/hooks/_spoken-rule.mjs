// A rule the person states, caught at the turn it is said.
//
// The regex is not the judge, the agent is. This code only decides whether to
// spend the agent's attention on a turn: a hidden note it ignores costs nothing,
// a Stop block costs a turn. A match has two tiers:
//   tight  strong strict arms on a non-question, or an explicit ask ("remember:",
//          "save to harbor"). An unrecorded one is followed up at Stop.
//   loose  wider English shapes, Hebrew, a strict shape inside a question, and
//          the classifier. Only the hidden note.
// No matched words leave the machine, only fingerprints (`statedLineHashes`), so
// the server can tell `statedBy` words were typed by the person. The rule note
// is a separate file from the capture latch, whose existence means "a pass fired".

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CAPTURE_DIR,
  HARBOR_DIR,
  CORRECTION_MAX_CHARS,
  CORRECTION_RE,
  CORRECTION_STRONG_ARMS,
  isHostLine,
  readJsonFile,
  said,
} from './_shared.mjs';
import { ownWords } from './_carried.mjs';
import { RULE_MODEL } from './_rule-weights.mjs';

/**
 * An explicit ask to remember (door 2). Deterministic, and in onboarding: today
 * it works only because an agent happens to understand it.
 *
 * `remember` and `harbor` count only as a line's lead with a colon or a comma.
 * Bare, "remember when we fixed this" and "harbor is down" are a story and a bug
 * report.
 */
//
// A bare `harbor:` lead matched pasted tool output, and "add into harbor" matched
// a question about features. So `harbor` leads only when spoken to ("harbor,
// remember ..."), and add, put and record need an object.
const EXPLICIT_ASK_RE =
  /^(?:remember|note for harbor)\s*:|^harbor,? (?:remember|save|note)\b|\bsave (?:this |that |it )?(?:to|in|into) harbor\b|\b(?:add|record|put) (?:this|that|it) (?:to|in|into) harbor\b/i;

/**
 * The strict set's strong arms: a line matching one of these, and not asking a
 * question, is tight. A line matching only `CORRECTION_WEAK_ARMS` is loose.
 */
const STRONG_STRICT_RE = new RegExp(CORRECTION_STRONG_ARMS.join('|'), 'i');

/**
 * The shapes the strict set leaves out. They rarely fire on ordinary prose.
 * Loose tier: a hidden note, never a block.
 */
const ADDED_SHAPES_RE = new RegExp(
  [
    String.raw`\bbefore (?:you|we|every|each|any|a|anything) ?(?:\w+ )?(?:commit|push|merge|deploy|release|ship)`,
    String.raw`\bbefore (?:committing|pushing|merging|deploying|releasing)\b`,
    String.raw`\bevery time (?:we|you)\b`,
    String.raw`\bgoing forward\b`,
    String.raw`\bin (?:this|our) (?:repo|project|codebase)\b`,
  ].join('|'),
  'i'
);

/**
 * Hebrew rule words, with up to two prefix letters glued on.
 *
 * Never `\b`. JavaScript's word boundary is ASCII-only, so it never fires
 * between two Hebrew letters, and Hebrew glues its conjunctions and prepositions
 * to the next word: "and always" is one token, ושתמיד. Boundaries are whitespace
 * and punctuation, read by hand. "אל ת" is the negative imperative, "don't" plus
 * a future-tense verb, so it needs the verb's first letter after the space.
 */
const HEBREW_PREFIX = '[והשבלמכ]{0,2}';
const HEBREW_WORDS = ['תמיד', 'אף פעם', 'לעולם', 'מעכשיו', 'מהיום', 'אסור', 'חובה', 'החלטנו', 'כל פעם', 'אל ת'];
const HEBREW_RULE_RE = new RegExp(
  `(?:^|[\\s.,;:!"'()\\-])${HEBREW_PREFIX}(?:${HEBREW_WORDS.join('|')})`
);

/** The cap per line, the strict hint's cap: longer is pasted material. */
export const RULE_LINE_MAX_CHARS = CORRECTION_MAX_CHARS;

/** More candidate lines than this and the prompt is a paste; see `ruleStatedLines`. */
const CLASSIFIED_PROMPT_LINES = 6;

/** Longer than this, a line is a paragraph of thinking aloud, not a rule. */
const CLASSIFIED_LINE_WORDS = 24;

/** How many matched lines one note quotes. */
const MAX_NOTE_LINES = 3;
/** What a quote may run to inside the note and the Stop block. */
const QUOTE_CHARS = 200;

/**
 * The lines of a prompt a person could have typed as a rule, in order.
 *
 * Per line, not per message, so a rule typed inside a long brief is still found.
 * What is plainly not typed prose is dropped: code fences, a tag block a host or
 * a paste wraps (`<pasted_content>`, `<system-reminder>`), a `>` quote, a host line.
 *
 * @param {string} prompt
 * @returns {string[]}
 */
export function promptLines(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return [];
  const out = [];
  let fence = false;
  let tagBlock = null;
  // A chat Harbor carried in ahead of the words (`_carried.mjs`) was said before, not now.
  for (const raw of ownWords(prompt).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (tagBlock !== null) {
      if (line.includes(`</${tagBlock}>`)) tagBlock = null;
      continue;
    }
    const open = line.match(/^<([A-Za-z_][\w-]*)\b[^>]*>/);
    if (open && !line.includes(`</${open[1]}>`)) {
      tagBlock = open[1];
      continue;
    }
    if (line === '' || line.startsWith('>')) continue;
    if (isHostLine(line)) continue;
    // A list bullet is how a person types three rules in one message.
    const said = line.replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, '').replace(/\s+/g, ' ');
    if (said === '' || said.length > RULE_LINE_MAX_CHARS) continue;
    out.push(said);
  }
  return out;
}

// ── the classifier ──────────────────────────────────────────────────────────
//
// A logistic regression over hashed character and word n-grams, trained by
// `scripts/train-rule-detector.mjs`. It lets the loose tier match on shape rather
// than keywords, and character n-grams carry Hebrew inflection. Weights are int8
// with one scale, so a line scores in well under a millisecond. No model call.

/** FNV-1a, 32-bit. The trainer uses the same function; they must agree bit for bit. */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Lowercase, one apostrophe, digits as 0, single spaces. */
export function normalizeRuleLine(line) {
  return String(line)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/\d/g, '0')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The hashed feature buckets of one line. Exported for the trainer, which must
 * featurize exactly as inference does.
 *
 * @param {string} line
 * @param {number} dims
 * @returns {number[]} distinct bucket indexes.
 */
export function ruleFeatures(line, dims) {
  const text = normalizeRuleLine(line);
  const buckets = new Set();
  const padded = ` ${text} `;
  for (let n = 3; n <= 5; n++) {
    for (let i = 0; i + n <= padded.length; i++) buckets.add(fnv1a(`c${n}:${padded.slice(i, i + n)}`) % dims);
  }
  const words = text.split(/[^\p{L}\p{N}'/.@-]+/u).filter((w) => w !== '');
  for (let i = 0; i < words.length; i++) {
    buckets.add(fnv1a(`w:${words[i]}`) % dims);
    if (i + 1 < words.length) buckets.add(fnv1a(`b:${words[i]} ${words[i + 1]}`) % dims);
  }
  if (words.length > 0) buckets.add(fnv1a(`first:${words[0]}`) % dims);
  for (const cue of grammarCues(text, words)) buckets.add(fnv1a(`cue:${cue}`) % dims);
  return [...buckets];
}

// A report names a moment: "today", "since the merge", "an hour ago".
const REPORT_TIME_RE =
  /\b(?:today|tonight|yesterday|now|again|still|since|already|ago|just|currently|anymore|(?:this|last) (?:morning|afternoon|evening|night|week|weekend|sprint|month|quarter|release|time))\b/;
const PROGRESSIVE_RE = /\b(?:is|are|was|were|am|been|being) \w+ing\b/;
const SIMPLE_PAST_RE = /\b(?:was|were|did|didn't|wasn't|weren't|went|broke|ran|took|came|sent|hung|saw|wrote|got|forgot|lost)\b/;
const FIRST_PERSON_RE = /\b(?:i|i'm|im|i've|my|me)\b/;
const TROUBLE_RE =
  /\b(?:missing|broken|failing|failed|fails|wrong|stale|flaky|slow|slowly|crash(?:es|ed)?|stuck|down|confusing|huge|timed out|out of date|off by)\b/;
const QUANTIFIER_RE = /\b(?:every|each|only|any)\b/;
const CONTRAST_RE = /, not\b|\binstead of\b|\brather than\b/;
/** Words a passive or a "get" makes into a state of the rule, not a past event. */
const PASSIVE_LEAD = new Set(['is', 'are', 'be', 'been', 'being', 'get', 'gets', 'stays', 'stay', 'the', 'a', 'an']);

/**
 * What tells a standing rule from a report of how things are, when neither names a
 * rule word. "Caches have an explicit expiry" is a rule; "the cache served stale
 * prices for an hour" is a bug. Grammar separates them: a report names a moment, a
 * past event, something in progress, a person's own experience, or trouble, while
 * a rule is a bare present-tense statement, often quantified or contrasted. Each
 * cue is one shared feature across topics.
 *
 * @param {string} text normalized line
 * @param {string[]} words
 * @returns {string[]}
 */
function grammarCues(text, words) {
  const cues = [];
  if (REPORT_TIME_RE.test(text)) cues.push('time');
  if (PROGRESSIVE_RE.test(text)) cues.push('progressive');
  const pastParticiple = words.some((w, i) => w.length > 4 && w.endsWith('ed') && !PASSIVE_LEAD.has(words[i - 1] ?? ''));
  if (SIMPLE_PAST_RE.test(text) || pastParticiple) cues.push('past');
  if (FIRST_PERSON_RE.test(text)) cues.push('first-person');
  if (TROUBLE_RE.test(text)) cues.push('trouble');
  if (QUANTIFIER_RE.test(text)) cues.push('quantified');
  if (CONTRAST_RE.test(text)) cues.push('contrast');
  if (cues.length === 0) cues.push('bare');
  return cues;
}

/**
 * Does this line read like a sentence a person typed?
 *
 * The classifier only scores prose. A pasted URL, path, log or table row, or a
 * lead-in ending in a colon, is recognised by shape and never reaches the weights.
 * The regex arms above still read every line.
 *
 * @param {string} line
 * @returns {boolean}
 */
export function isProseLine(line) {
  const words = line.split(/\s+/).filter((w) => w !== '');
  if (words.length < 3 || words.length > CLASSIFIED_LINE_WORDS) return false;
  if (/https?:\/\/|www\.|[│┃|].*[│┃|]|=>|\(\);|^\$ |^\d{1,2}:\d{2}/.test(line)) return false;
  if (/:\s*$/.test(line)) return false;
  // A pasted path, an error line, an attached image: shapes, not sentences.
  if (/(?:^|\s)['"]?(?:~|\.{1,2})?\/[\w.-]+\/|[\w.-]+\/[\w.-]+\/[\w.-]+|^\w*(?:Error|Exception)\b|\[Image #\d+\]/.test(line)) return false;
  const visible = line.replace(/\s+/g, '');
  const letters = visible.replace(/[^\p{L}']/gu, '');
  return letters.length / visible.length >= 0.8;
}

/**
 * First words that open task steering or talk, never a rule stated in paraphrase.
 * A rule with no rule word opens on what it governs ("caches have an explicit
 * expiry", "every route has an error state"); "ok so", "lets", "run", "create" open
 * the instruction in front of the agent. Nouns that open real rules ("release
 * notes", "build artifacts", "pull requests", "no X in Y", "keep") are left out.
 */
const STEERING_OPENERS = new Set(
  ('yes yeah yep yup nope ok okay k so but and like oh wow hmm lol well also then now maybe please ' +
    'good nice great cool thanks thx yalla wtf i u its it\'s im i\'m ' +
    'lets let let\'s go run create make check fix open start update audit read write show tell ' +
    'explain give find try merge deploy see summarize sum send put change switch help plan research ' +
    'handle implement continue proceed can could would should what why how where when who does did')
    .split(' ')
);

/**
 * Does the classifier read this line? Prose, a statement rather than a question,
 * and not opened like task steering. Exported for the trainer, which must train on
 * exactly the lines inference scores.
 *
 * @param {string} line
 * @returns {boolean}
 */
export function classifierReads(line) {
  if (line.includes('?') || !isProseLine(line)) return false;
  const first = normalizeRuleLine(line).split(/[^\p{L}']+/u).find((w) => w !== '') ?? '';
  return !STEERING_OPENERS.has(first);
}

let decoded = null;

/** The weight table, decoded once per process. */
function modelWeights() {
  if (decoded !== null) return decoded;
  const bytes = Buffer.from(RULE_MODEL.weights, 'base64');
  decoded = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  return decoded;
}

/**
 * The classifier's probability that a line states a standing rule, 0..1.
 * Features are L2-normalised binary, the same as in training.
 *
 * @param {string} line
 * @returns {number}
 */
export function ruleScore(line) {
  const weights = modelWeights();
  const buckets = ruleFeatures(line, RULE_MODEL.dims);
  if (buckets.length === 0) return 0;
  const norm = 1 / Math.sqrt(buckets.length);
  let z = RULE_MODEL.bias;
  for (const b of buckets) z += weights[b] * RULE_MODEL.scale * norm;
  return 1 / (1 + Math.exp(-z));
}

const HEBREW_LETTER_RE = /[\u0590-\u05FF]/;

/**
 * The score a line must reach for the classifier to flag it.
 *
 * Hebrew has its own, higher bar: the English bar is tuned on English chat and
 * flagged too many Hebrew lines, while the Hebrew rule-word regexes already carry
 * most Hebrew rules.
 *
 * @param {string} line
 * @param {{threshold: number, hebrewThreshold?: number}} [model]
 * @returns {number}
 */
export function classifierBar(line, model = RULE_MODEL) {
  return HEBREW_LETTER_RE.test(line) ? (model.hebrewThreshold ?? model.threshold) : model.threshold;
}

/**
 * Every line of a prompt that may state a standing rule, with its tier.
 *
 * `why` names the arm that matched, for the tests and the replay script; the
 * hook reads only `tier`.
 *
 * @param {string} prompt
 * @returns {Array<{line: string, tier: 'tight'|'loose', why: string}>}
 */
export function ruleStatedLines(prompt) {
  const lines = promptLines(prompt);
  // A prompt of many lines is a paste: a doc, a brief, a tool's output. The regex
  // arms still read it, because a rule typed inside a long brief is still a rule;
  // the classifier does not, because on the local replay pasted output was most of
  // what it flagged.
  const classifier = lines.length <= CLASSIFIED_PROMPT_LINES;
  const out = [];
  for (const line of lines) {
    const match = classifyLine(line, { classifier });
    if (match !== null) out.push({ line, ...match });
  }
  return out;
}

/**
 * One line's tier, or null. Tight first, because a line that is both is a
 * line the Stop hook should follow up.
 *
 * @param {string} line
 * @param {{classifier?: boolean}} [options] `classifier: false` skips the last arm.
 * @returns {{tier: 'tight'|'loose', why: string}|null}
 */
export function classifyLine(line, { classifier = true } = {}) {
  if (EXPLICIT_ASK_RE.test(line)) return { tier: 'tight', why: 'explicit' };
  // A question asks; it settles nothing on its own. It can still carry a rule
  // ("we always use pnpm, remember?"), so it drops a tier rather than out.
  const question = line.includes('?');
  if (STRONG_STRICT_RE.test(line)) return question ? { tier: 'loose', why: 'question' } : { tier: 'tight', why: 'strict' };
  if (CORRECTION_RE.test(line)) return { tier: 'loose', why: question ? 'question' : 'weak' };
  if (ADDED_SHAPES_RE.test(line)) return { tier: 'loose', why: 'shape' };
  if (HEBREW_RULE_RE.test(line)) return { tier: 'loose', why: 'hebrew' };
  // The classifier reads statements only. A question is most of what a person types to an
  // agent, and on the local replay a quarter of what it flagged; a rule asked as a question
  // is the regex arms' to catch, above. Task steering ("ok so", "lets", "run") was most of
  // the rest (`classifierReads`).
  if (classifier && classifierReads(line) && ruleScore(line) >= classifierBar(line)) {
    return { tier: 'loose', why: 'classifier' };
  }
  return null;
}

/** One line, no backticks or double quotes, capped. */
function quoteText(text) {
  const flat = String(text).replace(/[`"]/g, "'").replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS - 1).trimEnd()}…` : flat;
}

/**
 * The hidden note for this turn (door 1), or null when nothing matched.
 *
 * It carries every instruction the agent needs at once, including the person's
 * exact words as `statedBy` and the sentence back that is the human gate.
 * @param {ReadonlyArray<{line: string}>} matches
 * @param {{confirmed?: boolean, carried?: boolean}} [options] `confirmed`: this
 *   message is the person's yes to the agent's proposal (door 3); `carried`: a line
 *   from a turn ago that nothing recorded (door 4).
 * @returns {string|null}
 */
export function renderRuleNote(matches, options = {}) {
  if (!Array.isArray(matches) || matches.length === 0) return null;
  const quotes = matches.slice(0, MAX_NOTE_LINES).map((m) => `"${quoteText(m.line)}"`);
  const lead = options.confirmed
    ? `The person just said yes to a standing rule you proposed: ${quotes.join(' ')}.`
    : options.carried
      ? `An earlier message, or this one, may state a standing rule that nothing has recorded yet: ${quotes.join(' ')}.`
      : `This message may state a standing rule: ${quotes.join(' ')}.`;
  return (
    '<harbor_rule_note>\n' +
    `${lead} ${said('If it holds for the repo beyond this task')}, record it now with ` +
    'harbor_record_learning: one sentence, your own words, typos fixed, the reason kept if one ' +
    'was given; kind CONVENTION for "we", PREFERENCE for "I"; ' +
    (options.confirmed
      ? "pass the person's reply exactly as they typed it as statedBy; "
      : 'pass the quoted line exactly as the person typed it, typos and all, as statedBy; ') +
    'one call per rule if there are several. Scope is this repo unless the person said ' +
    'all repos, the company or everywhere, then set scope workspace. If it replaces a rule you ' +
    'were served, name that rule. Then tell the person in one sentence what you saved, for which ' +
    'scope, what it replaced, and what the tool replied if it was held; say that "forget that" ' +
    'undoes it. If it is only about this task, this file or this screen, ignore this note.\n' +
    '</harbor_rule_note>'
  );
}

// ── door 3: a rule the agent proposed and the person said yes to ────────────

/**
 * The agent's question, when it asks whether to keep a rule. Door 3: the agent
 * says "should I save that as a convention?", the person types "yes", and
 * that yes carries no rule word for the detector to find.
 *
 * A save verb AND a rule word, or "should this be a convention", in the
 * question a yes answers. "Should I run the tests?" is a question about this
 * turn, and so is "should I follow the naming convention?": the noun alone
 * needs `be`/`as` before it. The gap before `be` is wide because agents quote
 * the whole rule there: `Should "clients come from openapi.yaml" be a repo
 * convention?`.
 */
const ASKED_RULE_RE =
  /\b(?:save|record|remember|add|keep|store|note|make)(?:s|d|ed)?\b[^?\n]{0,160}\b(?:rule|convention|harbor|team|going forward|from now on|every time|always)\b[^?\n]{0,160}\?$/i;
const ASKED_RULE_NOUN_RE = /\b(?:should|shall|would|want)\b[^?\n]{0,200}\b(?:be|become|as)\b[^?\n]{0,40}\b(?:rule|convention)s?\b[^?\n]{0,120}\?$/i;
/** "If so, is there a reason?" leans on the question before it, which is the one a yes answers. */
const FOLLOW_UP_RE = /^(?:and |but )?if (?:so|yes|you do|you agree|you want)\b/i;

/**
 * The agent's question about keeping a rule, or null.
 *
 * It is the last question in the message that is not an "if so" follow-up, since
 * an agent often asks and then goes on ("Should I save it as a convention?
 * If so, it would help to add why"). If that question is about something else,
 * this is not door 3.
 *
 * @param {string} agentText the agent's last message.
 * @returns {string|null} the question, as one sentence.
 */
export function askedRuleIn(agentText) {
  if (typeof agentText !== 'string') return null;
  const questions = agentText
    .split('\n')
    // A sentence ends at . ! or ? and any closing marks, before what starts one:
    // "Save it? If so" splits, "e.g. `fix/login`" does not.
    .flatMap((line) => line.split(/(?<=[.!?][*_"'”’)\]]*)\s+(?=[A-Z*_"'“([])/))
    .map((sentence) => sentence.replace(/^[\s*_>#-]+|[\s*_"')\]]+$/g, ''))
    .filter((sentence) => sentence.endsWith('?'));
  for (let index = questions.length - 1; index >= 0; index -= 1) {
    const question = questions[index];
    if (FOLLOW_UP_RE.test(question)) continue;
    if (question.length > RULE_LINE_MAX_CHARS) return null;
    return ASKED_RULE_RE.test(question) || ASKED_RULE_NOUN_RE.test(question) ? question : null;
  }
  return null;
}

/** How long a proposed rule waits for its yes. A yes the next morning is about something else. */
const ASKED_RULE_TTL_MS = 60 * 60 * 1000;

/**
 * A short yes, English or Hebrew. Read on the whole prompt: a yes followed by a
 * paragraph is a new instruction that happens to start agreeably.
 * No `\b` after the Hebrew words, for the reason `HEBREW_RULE_RE` gives.
 */
const AFFIRMATIVE_RE =
  /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|do it|go ahead|please do|save it|record it|sounds good|correct|exactly|כן|בטח|יאללה|סבבה|נכון|תשמור)(?=$|[\s.,!])/i;
const AFFIRMATIVE_MAX_WORDS = 8;

export function isShortYes(prompt) {
  if (typeof prompt !== 'string') return false;
  const said = prompt.trim();
  return said.split(/\s+/).length <= AFFIRMATIVE_MAX_WORDS && AFFIRMATIVE_RE.test(said);
}

// ── the prompt hook's one call ──────────────────────────────────────────────

/**
 * The rule note for this prompt, plus the lines the hook vouches the person typed.
 * Three ways in, one note out: the person's yes to a rule the agent proposed
 * (door 3, tight); lines of this prompt that may state a rule (door 1); a loose
 * line from a previous turn that nothing recorded (door 4). Writes `pendingRule`
 * for the Stop hook. `hashes` vouch for the quoted lines, or on a yes the reply
 * and the previous prompt's lines (`lastTyped`), never the agent's proposal.
 *
 * @param {string} sessionId
 * @param {string} prompt
 * @returns {{text: string|null, hashes: string[]}}
 */
export function planRuleNote(sessionId, prompt) {
  const matches = ruleStatedLines(prompt);
  const note = readRuleNote(sessionId);
  const asked = note?.askedRule;
  const askedAt = Date.parse(asked?.at ?? '');
  const confirmed =
    typeof asked?.quote === 'string' &&
    Number.isFinite(askedAt) &&
    Date.now() - askedAt <= ASKED_RULE_TTL_MS &&
    isShortYes(prompt);
  const carried = typeof note?.unrecordedRule?.quote === 'string' ? note.unrecordedRule.quote : null;

  const patch = {};
  if (asked) patch.askedRule = null;
  if (carried !== null) patch.unrecordedRule = null;
  const at = new Date().toISOString();
  // This prompt's own lines, for a yes on the next one to vouch for. A yes uses
  // up the lines before it, so a second yes cannot vouch for them again.
  const lastTyped = confirmed ? [] : statedLineHashes(promptLines(prompt)).slice(0, STATED_HASHES_MAX - 1);
  patch.lastTyped = lastTyped.length > 0 ? { hashes: lastTyped, at } : null;
  let text = null;
  let hashes = [];
  if (confirmed) {
    text = renderRuleNote([{ line: asked.quote }], { confirmed: true });
    const earlier = Array.isArray(note?.lastTyped?.hashes) ? note.lastTyped.hashes : [];
    hashes = [...new Set([...statedLineHashes([prompt.trim()]), ...earlier])].slice(0, STATED_HASHES_MAX);
    patch.pendingRule = { quote: prompt.trim().replace(/\s+/g, ' '), tier: 'tight', at, proposed: asked.quote };
  } else if (matches.length > 0 || carried !== null) {
    const lines = matches.map((m) => m.line);
    if (carried !== null && !lines.includes(carried)) lines.push(carried);
    text = renderRuleNote(
      lines.map((line) => ({ line })),
      { carried: carried !== null }
    );
    hashes = statedLineHashes(lines);
    // Written only on a match, so a later turn with no rule keeps the pending
    // rule. The tight line takes the slot: the Stop hook may block on it.
    if (matches.length > 0) {
      const lead = matches.find((m) => m.tier === 'tight') ?? matches[0];
      patch.pendingRule = { quote: lead.line, tier: lead.tier, at };
    }
  }
  // Skipped when it would change nothing: a prompt with no lines and no note.
  const changes = Object.entries(patch).some(([key, value]) => value !== null || (note !== null && key in note));
  if (changes) writeRuleNote(sessionId, patch);
  return { text, hashes };
}

// ── the fingerprint the hook vouches with ──────────────────────────────

/** Changing what is hashed means a new tag, so old fingerprints stop matching. */
const STATED_HASH_TAG = 'harbor-stated-by:v1:';
/** The route's cap: three quoted lines, two forms each, and room to spare. */
const STATED_HASHES_MAX = 8;

/**
 * The words alone: letters and digits in any script, lowercased, accents and
 * vowel points dropped, everything else one space. An agent that re-punctuates
 * the person still matches; one that changes a word does not.
 *
 * **The server's `statedLineWords` (backend `lib/kg/stated-by.ts`) is this
 * function's twin.** If the two disagree, every person-stated rule quietly
 * enters on trial; both suites pin the same vectors.
 *
 * @param {string} text
 * @returns {string}
 */
export function statedLineWords(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * One line's fingerprint, or null when it has no words.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function statedLineHash(text) {
  const words = statedLineWords(text);
  if (words === '') return null;
  return createHash('sha256').update(`${STATED_HASH_TAG}${words}`).digest('hex');
}

/**
 * The fingerprints of the lines a note asked the agent to quote: each line as
 * typed, and as the note showed it when the note cut it short, since an agent
 * may copy either; then each sentence of a line that has several, since an
 * agent quoting the person often copies the one sentence the rule is in.
 * Whole lines first, so the cap drops sentences before lines. Never the words.
 *
 * @param {ReadonlyArray<string>} lines
 * @returns {string[]}
 */
export function statedLineHashes(lines) {
  const out = new Set();
  const add = (form) => {
    const hash = statedLineHash(form);
    if (hash !== null) out.add(hash);
  };
  for (const line of lines ?? []) {
    add(line);
    add(quoteText(line));
  }
  for (const line of lines ?? []) {
    const sentences = String(line).split(/(?<=[.!?])\s+/);
    if (sentences.length > 1) sentences.forEach(add);
  }
  return [...out].slice(0, STATED_HASHES_MAX);
}

// ── door 3 by click: the person picked "save" ────────────

/**
 * A pick that keeps nothing. The agent writes the options, so a decline reads
 * however it worded one: "Don't save", "No, skip it", "Not now".
 */
const DECLINE_RE = /^(?:no|nope|nah|don['’]?t|do not|skip|cancel|neither|never ?mind|not (?:now|yet)|leave it|ignore|לא|אל)(?=$|[\s.,!:;)\-–])/i;

/** Fewer words than this vouch for too little to be anyone's rule. */
const QUOTE_MIN_WORDS = 3;

/**
 * Whether the person picked a way to keep a rule the agent asked about: a
 * question `askedRuleIn` reads as asking to save one, and a pick that is not a
 * decline. "Save as a fact (Recommended)" keeps it; "Don't save" does not.
 *
 * @param {ReadonlyArray<{question: string, answer: string}>} answers
 * @returns {boolean}
 */
export function pickedSave(answers) {
  return (answers ?? []).some(
    ({ question, answer }) =>
      askedRuleIn(question) !== null &&
      typeof answer === 'string' &&
      answer.trim() !== '' &&
      !DECLINE_RE.test(answer.trim())
  );
}

/**
 * Whether `quote` is the person's own words: a run of at least three whole
 * words, in order, inside one line they typed. Re-punctuating still matches, as
 * on the server (`statedLineWords`); a changed or added word does not. A part of
 * a line is enough, because an agent often quotes the fact and leaves out the
 * instruction to itself.
 *
 * @param {unknown} quote
 * @param {ReadonlyArray<string>} typed
 * @returns {boolean}
 */
export function quotedFrom(quote, typed) {
  const words = statedLineWords(quote);
  if (words.split(' ').length < QUOTE_MIN_WORDS) return false;
  return (typed ?? []).some((message) =>
    String(message)
      .split('\n')
      .some((line) => ` ${statedLineWords(line)} `.includes(` ${words} `))
  );
}

/**
 * The fingerprint a save call's `statedBy` earns from a pick, or none.
 *
 * A pick comes back as a tool result inside the turn and the next move is the
 * save, so the pre-tool hook on `harbor_record_learning` is the first hook that
 * sees both the pick and the words. Only the quote is fingerprinted, and only
 * when the person typed it.
 *
 * @param {unknown} statedBy the save call's `statedBy`.
 * @param {{typed: string[], answers: Array<{question: string, answer: string}>}} turn `readPickedTurn`'s.
 * @returns {string[]}
 */
export function pickedQuoteHashes(statedBy, turn) {
  if (typeof statedBy !== 'string' || !pickedSave(turn?.answers)) return [];
  if (!quotedFrom(statedBy, turn?.typed)) return [];
  const hash = statedLineHash(statedBy);
  return hash === null ? [] : [hash];
}

// ── the Stop hook's texts ───────────────────────────────────────────────────

/**
 * The Stop block for a tight rule nothing recorded (door 4, lever 2). Opens with
 * the product's name, as the capture trigger does, because the person sees it.
 *
 * @param {{quote: string, proposed?: string}} rule the note's `pendingRule`.
 * @returns {string}
 */
export function renderRuleFollowUp(rule, { oldCursor = false } = {}) {
  const said = rule.proposed
    ? `the person said yes to the rule you proposed ("${quoteText(rule.proposed)}")`
    : `the person said "${quoteText(rule.quote)}"`;
  return (
    `Harbor: ${said}, which reads as a standing rule, and nothing recorded it. ` +
    'Record it with harbor_record_learning, or say in one line why it is not a rule.' +
    (oldCursor ? ` Then tell the person once: "${OLD_CURSOR_NOTICE}"` : '')
  );
}

// ── Cursor below 3.17 ──────────────────────────────────────────

/**
 * The first Cursor version whose prompt event takes `additional_context`. Below
 * it the hidden note is dropped, so a tight rule nothing recorded is only ever caught by the Stop block.
 *
 * `doctor` imports `cursorDropsNotes` from here, so the line it prints and the
 * hook's decision cannot disagree.
 */
const CURSOR_NOTE_MIN = [3, 17];

export const OLD_CURSOR_NOTICE =
  'Cursor below 3.17 cannot take a hidden note, so a rule you state is caught at the end of the turn; update Cursor for the silent path.';

/** Said once per machine, so a person on an old Cursor reads it once. */
const OLD_CURSOR_TOLD = join(HARBOR_DIR, 'cursor-note-told');

/**
 * Whether this payload came from a Cursor too old for the hidden note. False for
 * every other host and for a version that does not parse: the note is the
 * default and only a version we can read says otherwise.
 *
 * @param {unknown} cursorVersion the payload's `cursor_version`.
 */
export function cursorDropsNotes(cursorVersion) {
  if (typeof cursorVersion !== 'string') return false;
  const match = /^(\d+)\.(\d+)/.exec(cursorVersion.trim());
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major < CURSOR_NOTE_MIN[0] || (major === CURSOR_NOTE_MIN[0] && minor < CURSOR_NOTE_MIN[1]);
}

/**
 * True the first time an old Cursor's Stop block goes out on this machine, and
 * marks it said. Never throws: an unwritable mark says it again next time.
 */
export function oldCursorNoticeDue(cursorVersion) {
  if (!cursorDropsNotes(cursorVersion) || existsSync(OLD_CURSOR_TOLD)) return false;
  try {
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(OLD_CURSOR_TOLD, String(cursorVersion), { mode: 0o600 });
  } catch {
    // Said again next time rather than never.
  }
  return true;
}

/**
 * The same rule as a capture-pass hint, for a Stop where the pass fires anyway:
 * one block, not two.
 *
 * @param {{quote: string, proposed?: string}} rule
 * @returns {string}
 */
export function ruleHint(rule) {
  return rule.proposed
    ? `the person said yes to your proposed rule "${quoteText(rule.proposed)}" and nothing recorded it`
    : `the person said "${quoteText(rule.quote)}" and nothing recorded it`;
}

// ── the rule note on disk ───────────────────────────────────────────────────

function ruleNoteFileName(sessionId) {
  return `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.rule.json`;
}

export function ruleNotePathFor(sessionId) {
  return join(CAPTURE_DIR, ruleNoteFileName(sessionId));
}

/**
 * This session's rule note, or null.
 *
 * Shape: `{ sessionId, createdAt, pendingRule?, askedRule?, unrecordedRule? }`,
 * each rule `{ quote, tier, at }` plus the lever bookkeeping the Stop hook adds.
 */
export function readRuleNote(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  return readJsonFile(ruleNotePathFor(sessionId));
}

/**
 * Merge `patch` into the note; a key set to `null` is removed. `createdAt` is kept
 * from the first write, because `pruneCaptureMarkers` expires the file on it.
 * Best-effort: a note that fails to write costs one follow-up, never a prompt.
 */
export function writeRuleNote(sessionId, patch) {
  if (typeof sessionId !== 'string' || sessionId === '') return;
  const previous = readRuleNote(sessionId) ?? {};
  const next = {
    ...previous,
    sessionId,
    createdAt: typeof previous.createdAt === 'string' ? previous.createdAt : new Date().toISOString(),
  };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  try {
    mkdirSync(CAPTURE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(ruleNotePathFor(sessionId), JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // best-effort
  }
}
