// Per-turn recall logic for the harbor CLI/IDE hooks: the query builder and the
// change-detector that decides whether a prompt moved to a new topic.
//
// It runs in the user's Node (Claude Code requires Node 18 or later), so it uses only Node
// built-ins, the same constraint as `_shared.mjs`. Everything here is pure (no IO):
// `session-context.mjs` reads the persisted signature out of the marker file, runs these
// functions and writes the new signature back, because a `UserPromptSubmit` hook is a fresh
// process per prompt and cannot hold state across turns.
//
// The hooks use task keys in the text and content tokens. `buildRecallQuery` also accepts
// file-edit and model-deduced tokens (empty here) so the ladder shape stays complete.

// A task key like `ENG-17` / `WEB-381`. Global so a turn can mention several.
const TASK_KEY_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;

// Stopwords, greetings, interrogatives and low-signal filler. Over-stripping only costs a
// re-fire the backend floor would have dropped anyway; under-stripping fires a no-shift turn.
const STOPWORDS = new Set([
  // articles / determiners / conjunctions / prepositions
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'so', 'as',
  'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto',
  'about', 'over', 'under', 'out', 'up', 'off', 'this', 'that', 'these',
  'those', 'it', 'its', 'here', 'there', 'all', 'any', 'some', 'no', 'not',
  // pronouns
  'i', 'im', 'me', 'my', 'mine', 'we', 'us', 'our', 'ours', 'you', 'your',
  'yours', 'he', 'him', 'his', 'she', 'her', 'they', 'them', 'their',
  // greetings / politeness / acks
  'hi', 'hey', 'hello', 'yo', 'thanks', 'thank', 'thankyou', 'please', 'pls',
  'ok', 'okay', 'kk', 'yeah', 'yep', 'yes', 'nope', 'sure', 'cool', 'nice',
  'great', 'lol', 'hmm', 'oh', 'ah', 'well', 'btw', 'fyi', 'actually',
  // interrogatives / modals / aux verbs
  'what', 'whats', 'why', 'how', 'when', 'where', 'who', 'which', 'whom',
  'can', 'could', 'would', 'should', 'shall', 'will', 'wont', 'cant', 'do',
  'does', 'did', 'is', 'are', 'am', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'having', 'may', 'might', 'must',
  // common low-signal verbs / filler
  'get', 'got', 'make', 'made', 'let', 'lets', 'just', 'like', 'want',
  'need', 'try', 'use', 'using', 'go', 'going', 'now', 'also', 'really',
  'very', 'much', 'more', 'most', 'than', 'too', 'still', 'again', 'back',
  'think', 'know', 'see', 'look', 'looks', 'tell', 'show', 'give', 'take',
  'thing', 'things', 'stuff', 'something', 'anything', 'everything', 'one',
  'ones', 'way', 'ways', 'bit', 'lot', 'good', 'bad', 'right', 'wrong',
]);

/**
 * Lowercase, split on non-alphanumerics, drop single-char tokens (noise; real
 * tech tokens - `ui`, `db`, `ci`, `401` - are 2 or more chars). Order-preserving, not
 * deduped.
 */
export function tokenize(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Tier-C content tokens: tokenized, stopword-stripped, deduped (order kept).
 */
export function distinctiveTokens(text) {
  const seen = new Set();
  const out = [];
  for (const tok of tokenize(text)) {
    if (STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

function extractTaskKeys(text, issueId) {
  const seen = new Set();
  const out = [];
  const push = (raw) => {
    const key = raw.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };
  for (const m of text.matchAll(TASK_KEY_RE)) push(m[0]);
  if (issueId && issueId.length > 0) push(issueId);
  return out;
}

function fileEditTokens(fileEdits) {
  if (!fileEdits || fileEdits.length === 0) return [];
  const seen = new Set();
  const out = [];
  const push = (raw) => {
    const tok = raw.toLowerCase();
    if (tok.length < 2 || seen.has(tok)) return;
    seen.add(tok);
    out.push(tok);
  };
  for (const edit of fileEdits) {
    const base = edit.path.split(/[\\/]/).pop() ?? edit.path;
    for (const part of base.split(/[^a-zA-Z0-9]+/)) push(part);
    for (const sym of edit.symbols ?? []) push(sym);
  }
  return out;
}

function normalizeDeducedTokens(deduced) {
  if (!deduced || deduced.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const raw of deduced) {
    const tok = raw.toLowerCase();
    if (tok.length < 2 || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/**
 * Build the per-turn recall query, or `null` when the turn carries no recallable
 * signal (pure chatter / greeting / meta). The hooks call it with `{ text }` only, giving
 * Tier A (task keys in text) and Tier C (content tokens); `fileEdits` and `deducedTokens`
 * (Tier B/D) stay empty.
 */
export function buildRecallQuery(input) {
  const taskKeys = extractTaskKeys(input.text, input.issueId);
  const fileTokens = fileEditTokens(input.fileEdits);
  const contentTokens = distinctiveTokens(input.text);
  const deducedTokens = normalizeDeducedTokens(input.deducedTokens);

  const tier = taskKeys.length
    ? 'A'
    : fileTokens.length
      ? 'B'
      : contentTokens.length
        ? 'C'
        : deducedTokens.length
          ? 'D'
          : null;
  if (tier === null) return null;

  const queryParts = [...taskKeys, ...fileTokens, ...contentTokens, ...deducedTokens];
  const tokenSeen = new Set();
  const tokens = [];
  for (const part of [
    ...taskKeys.map((k) => k.toLowerCase()),
    ...fileTokens,
    ...contentTokens,
    ...deducedTokens,
  ]) {
    if (tokenSeen.has(part)) continue;
    tokenSeen.add(part);
    tokens.push(part);
  }

  return { query: queryParts.join(' '), tokens, tier };
}

// ─── change-detector ────────────────────────────────────────────────────────
// The hook has no memory across turns, so these are pure: the signature array is read from
// the marker, passed in, and the new one returned to be written back.

/** Cap the signature so a long chat can't grow it without bound; FIFO eviction. */
export const SIGNATURE_TOKEN_CAP = 40;

function dedupe(tokens) {
  const seen = new Set();
  const out = [];
  for (const tok of tokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/**
 * How many uncovered distinctive tokens a turn must introduce before it counts
 * as a topic shift.
 *
 * At one, any substantive sentence is a shift, because it introduces a word the signature
 * has not seen. That means a blocking round trip on nearly every prompt, most of which
 * return nothing. Two removes the "every sentence is news" behaviour while staying
 * silence-biased: a missed shift is invisible to the person it costs.
 *
 * A task key needs no special case: `buildRecallQuery` emits `ENG-381` as the token
 * `eng-381` and the tokenizer adds `eng` and `381`, so a task-key turn carries three.
 */
export const MIN_SHIFT_NEW_TOKENS = 2;

/**
 * Decide whether `tokens` represent a topic shift against the persisted `signature`.
 * Pure (does not mutate): the caller commits only when it decides to fire, so a skipped
 * turn never pollutes the baseline. An absent or malformed signature (`[]`) makes every
 * token new, so it fires (fail-safe toward recall). `session-context.mjs` handles the
 * true first prompt via the marker's absence.
 */
export function evaluateShift(signature, tokens) {
  const covered = new Set(Array.isArray(signature) ? signature : []);
  const newTokens = dedupe(tokens).filter((t) => !covered.has(t));
  return { shift: newTokens.length >= MIN_SHIFT_NEW_TOKENS, newTokens };
}

/**
 * How many "asked and answered with nothing" tokens a session remembers.
 *
 * Much larger than `SIGNATURE_TOKEN_CAP`. The signature evicts first-in-first-out so an
 * abandoned topic can eventually re-fire, which means a term that aged out is asked again
 * of a ranker that already said it has nothing. 200 covers a long session's vocabulary
 * without letting the marker grow without bound.
 */
export const EMPTY_ASK_TOKEN_CAP = 200;

/**
 * Should this shift be suppressed because the ranker already answered these words with an
 * empty bundle? True only when every new token is known-empty: one unseen word makes it a
 * new question, and terms that matched nothing alone can rank a bundle in combination.
 * Only queries that came back empty are recorded, so a re-ask that would succeed is kept.
 */
export function askedAndEmpty(newTokens, emptyAsk) {
  if (!Array.isArray(emptyAsk) || emptyAsk.length === 0) return false;
  if (!Array.isArray(newTokens) || newTokens.length === 0) return false;
  const known = new Set(emptyAsk);
  return newTokens.every((t) => known.has(t));
}

/**
 * Fold an empty bundle's query tokens into the session's known-empty set
 * (bounded union, FIFO eviction past the cap). Pure - same contract as
 * `commitSignature`; the caller persists the returned array.
 */
export function foldEmptyAsk(emptyAsk, tokens) {
  const existing = Array.isArray(emptyAsk) ? emptyAsk : [];
  const merged = [...existing];
  const present = new Set(existing);
  for (const tok of tokens) {
    if (present.has(tok)) continue;
    present.add(tok);
    merged.push(tok);
  }
  return merged.length > EMPTY_ASK_TOKEN_CAP
    ? merged.slice(merged.length - EMPTY_ASK_TOKEN_CAP)
    : merged;
}

/**
 * Fold a fired query's tokens into the signature (bounded union, FIFO eviction
 * past the cap) and return a new array. Call only when a fire was decided, so
 * the signature tracks what actually drove recall.
 */
export function commitSignature(signature, tokens) {
  const existing = Array.isArray(signature) ? signature : [];
  const merged = [...existing];
  const present = new Set(existing);
  for (const tok of tokens) {
    if (present.has(tok)) continue;
    present.add(tok);
    merged.push(tok);
  }
  return merged.length > SIGNATURE_TOKEN_CAP
    ? merged.slice(merged.length - SIGNATURE_TOKEN_CAP)
    : merged;
}

/**
 * Path scaffolding: words that appear in every repo's paths and say nothing about the
 * subject. Stripped before the vocabulary test, because they match nearly everything. They
 * are stripped from the ranking query for noise, and from `basenameTokens` because there
 * they would wave unrelated blocks through the precision filter.
 */
export const PATH_STOPWORDS = new Set([
  'packages', 'package', 'src', 'lib', 'libs', 'index', 'dist', 'build', 'out',
  'node', 'modules', 'test', 'tests', 'spec', 'specs', 'mock', 'mocks',
  'components', 'component', 'utils', 'util', 'helpers', 'helper', 'hooks',
  'types', 'type', 'config', 'configs', 'scripts', 'script', 'app', 'apps',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'yml', 'yaml', 'css',
  'new', 'old', 'tmp', 'temp', 'main', 'common', 'shared', 'core', 'base',
  'file', 'files', 'data', 'docs', 'doc', 'public', 'assets', 'static',
]);

/**
 * Distinctive tokens of the file's basename alone, the precision key for
 * `session-toolcontext.mjs`'s `answersAbout`.
 *
 * Basename, not the whole path: directory words are generic (`backend`, `services`).
 * The extension is dropped, because a file-type marker is not a subject, and tokens are 3 or
 * more chars and not digits-only. Returns `[]` for an all-scaffolding basename
 * (`package.json`, `index.ts`), which the caller reads as "never inject about this file".
 */
export function basenameTokens(filePath) {
  const base = String(filePath).split(/[\\/]/).pop() ?? String(filePath);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const out = [];
  const seen = new Set();
  for (const raw of stem.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || /^\d+$/.test(raw)) continue;
    if (STOPWORDS.has(raw) || PATH_STOPWORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * Distinctive words of the change being made, the relevance key for a served block.
 *
 * Matching on the filename reaches only knowledge that names the file, and the best answers
 * often never do (editing `doctor.ts` wants a note about the hooks' sync gate). So the words
 * of the change itself are used instead. Tokens are 4 or more chars and stopworded, because
 * code is full of syntax words (`const`, `return`, `string`) that match everything.
 */
export function changeTokens(text) {
  const out = new Set();
  for (const raw of String(text).toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 4 || /^\d+$/.test(raw)) continue;
    if (STOPWORDS.has(raw) || CODE_STOPWORDS.has(raw)) continue;
    out.add(raw);
  }
  return out;
}

/** Syntax words that appear in every source file and so discriminate nothing. */
const CODE_STOPWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'import', 'export', 'from',
  'type', 'types', 'interface', 'class', 'extends', 'implements', 'string',
  'number', 'boolean', 'void', 'null', 'undefined', 'true', 'false', 'async',
  'await', 'then', 'catch', 'throw', 'case', 'switch', 'break', 'continue',
  'public', 'private', 'protected', 'readonly', 'static', 'this', 'that',
  'with', 'when', 'where', 'which', 'while', 'each', 'into', 'over', 'they',
  'them', 'their', 'there', 'these', 'those', 'than', 'been', 'being', 'have',
  'has', 'had', 'does', 'done', 'will', 'would', 'could', 'should', 'must',
]);

/**
 * How many distinct change-words a served block must share before it is worth
 * spending tokens on. Two keeps too much noise; three is the lowest that stays precise.
 */
export const MIN_CHANGE_OVERLAP = 3;

/**
 * Distinctive tokens of a file path: split on separators, drop stopwords, path
 * scaffolding and bare numbers (a date or a migration's `0030` names no topic, and
 * matched rules that carry a date). Enriches the ranking query.
 */
export function pathTokens(filePath) {
  const out = [];
  const seen = new Set();
  for (const raw of String(filePath).toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || /^\d+$/.test(raw)) continue;
    if (STOPWORDS.has(raw) || PATH_STOPWORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}
