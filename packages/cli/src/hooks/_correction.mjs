// The prompt hook sends a correction the person typed,
// with the agent's last answer, so the server can read the standing rule in
// it. The gate here mirrors `lib/kg/correction-rule.ts` on the server: acks,
// pasted output, image-only prompts and under 25 characters of prose are not
// sent at all.
//
// The hook does not wait for a verdict: the server answers 202 and reads the
// correction after the response, so this adds one short request beside the
// recall call and nothing to the turn when the server is slow (2 s cap).
import { ownWords } from './_carried.mjs';
import {
  hostAgentName,
  isCaptureTriggerPrompt,
  isHostCommand,
  isHostNotice,
  postJson,
  readLastReply,
  redactSecrets,
} from './_shared.mjs';

export const CORRECTION_MIN_PROSE_CHARS = 25;
export const CORRECTION_REPLY_MAX_CHARS = 1200;
export const CORRECTION_ANSWER_MAX_CHARS = 1500;
const CORRECTION_TIMEOUT_MS = 2000;

// The same words as the server's set; `correction-report.test.ts` fails the day they differ.
const ACK_WORDS = new Set([
  'ok', 'okay', 'k', 'kk', 'yes', 'yeah', 'yep', 'yup', 'ya', 'no', 'nope', 'nah', 'go', 'do it',
  'go ahead', 'sure', 'nvm', 'never mind', 'nevermind', 'thanks', 'thank you', 'thx', 'ty', 'good',
  'great', 'nice', 'cool', 'fine', 'continue', 'proceed', 'next', 'done', 'wait', 'stop', 'yalla',
  'lol', 'wow', 'hmm', 'yo', 'כן', 'לא', 'סבבה', 'יאללה', 'תודה',
]);
const ACK_SEPARATOR_RE = /[\s.!,?]+/u;
// The closing tag may carry attributes: Claude Code writes `</pasted_content id="x">`.
const TAG_BLOCK_RE = /<([A-Za-z_][\w-]*)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/g;
const BARE_TAG_RE = /<\/?[A-Za-z_][\w-]*\b[^>]*>/g;
const FENCE_RE = /(?:```|~~~)[\s\S]*?(?:```|~~~)/g;
const ATTACHMENT_RE = /\[(?:Image|Pasted text|Attachment)[^\]]*\]/gi;
const LETTER_RE = /\p{L}/u;

/**
 * The prose the person typed, with pasted material, host markup and an earlier chat Harbor
 * carried in ahead of it (`_carried.mjs`) removed.
 */
export function typedProse(prompt) {
  return ownWords(String(prompt ?? ''))
    .replace(FENCE_RE, ' ')
    .replace(TAG_BLOCK_RE, ' ')
    .replace(BARE_TAG_RE, ' ')
    .replace(ATTACHMENT_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Whether `prose` is acknowledgements alone, word by word, in linear time.
// Security #88: one regex repeating a group that held both `k` and `kk`
// backtracked exponentially on a run of `k` ending in another letter. A
// two-word ack is tried before its first word, and no ack starts with the
// second word of one, so reading left to right never has to go back.
function isOnlyAcks(prose) {
  const words = prose.toLowerCase().split(ACK_SEPARATOR_RE);
  // Punctuation may end the prompt, never start it.
  if (words[words.length - 1] === '') words.pop();
  if (words.length === 0) return false;
  for (let at = 0; at < words.length; at += 1) {
    if (ACK_WORDS.has(`${words[at]} ${words[at + 1]}`)) at += 1;
    else if (!ACK_WORDS.has(words[at])) return false;
  }
  return true;
}

/** Whether a prompt carries enough of the person's own words to send. */
export function worthSending(prompt) {
  if (typeof prompt !== 'string') return false;
  const prose = typedProse(prompt);
  if (prose.length < CORRECTION_MIN_PROSE_CHARS) return false;
  if (!LETTER_RE.test(prose)) return false;
  if (isOnlyAcks(prose)) return false;
  return true;
}

/** The request body, or null when this prompt is not sent. Pure, for the tests. */
export function correctionBody({ sessionId, originUrl, prompt, transcriptPath }) {
  if (!sessionId || !originUrl || !worthSending(prompt)) return null;
  // A slash command's words are its arguments (`/compact keep the API notes`), not a correction.
  if (isCaptureTriggerPrompt(prompt) || isHostNotice(prompt) || isHostCommand(prompt)) return null;
  // Read with the answer or not at all: without it the server's false fires
  // double, and a false fire now goes live on trial.
  const answer = transcriptPath ? readLastReply(transcriptPath, CORRECTION_ANSWER_MAX_CHARS) : '';
  if (!answer) return null;
  // Only the typed words go: a pasted block, a fence or a host tag is cut
  // first, so nothing another author wrote is sent as the person's correction.
  return {
    sessionId,
    originUrl,
    agent: hostAgentName(),
    said: redactSecrets(typedProse(prompt)).slice(0, CORRECTION_REPLY_MAX_CHARS),
    answer,
  };
}

/** Send the correction, if there is one to send. Never throws; the turn goes on either way. */
export async function reportCorrection(apiBase, authHeader, ctx) {
  const body = correctionBody(ctx);
  if (body === null) return null;
  try {
    return await postJson(`${apiBase}/context/correction`, authHeader, body, CORRECTION_TIMEOUT_MS);
  } catch {
    return null;
  }
}
