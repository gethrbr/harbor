// The end-of-turn capture ask, carried to the next prompt, for a host whose turn end has
// no quiet way to continue.
//
// Gemini CLI's AfterAgent can only force another turn by a `deny`, and Gemini shows every
// one to the person as `Agent execution blocked: <reason>` with "This request failed"
// under it (gemini-cli 0.72 `handleAgentExecutionBlockedEvent`), then sends the reason as
// a prompt of its own. Its AfterAgent output has no `additionalContext`. So on Gemini the
// Stop hook saves the ask here, and the next prompt's hook puts it in that prompt's hidden
// context (BeforeAgent `additionalContext`, which Gemini sends as `<hook_context>`): the
// agent records first, then answers the person, and nothing is shown.
//
// Kept in the session's rule note (`_spoken-rule.mjs`), so it expires with it
// (`pruneCaptureMarkers`) and needs no file of its own.
//
// Runs in the user's Node: built-ins and sibling hook modules only.

import { readRuleNote, writeRuleNote } from './_spoken-rule.mjs';

/** The trigger's closing line: on a later prompt the agent answers the person, not `Done.`. */
const REPLY_LINE = ' Reply only ';

/**
 * The ask as the next prompt carries it: the trigger's opening words kept (the CLI and
 * the server find a pass by them, `CAPTURE_TRIGGER_SENTINEL`), its reply line replaced by
 * the order of work for a turn that also has the person's message to answer.
 *
 * @param {string} reason the Stop block reason (`renderCaptureTrigger`).
 * @returns {string}
 */
export function renderDeferredCapture(reason) {
  const at = reason.lastIndexOf(REPLY_LINE);
  const head = (at === -1 ? reason : reason.slice(0, at)).trim();
  return (
    `${head} This is for the work before the message below: do it first, ` +
    'then answer the message as usual, and do not mention the pass.'
  );
}

/**
 * Save the ask for this session's next prompt. Best-effort, like the note itself.
 *
 * @param {string} sessionId
 * @param {string} reason the Stop block reason.
 */
export function deferCaptureAsk(sessionId, reason) {
  if (typeof reason !== 'string' || reason.trim() === '') return;
  writeRuleNote(sessionId, { deferredCapture: { text: reason, at: new Date().toISOString() } });
}

/**
 * The ask saved for this prompt, ready to send, or null; it is cleared as it is read, so
 * it is sent once.
 *
 * @param {string} sessionId
 * @returns {string|null}
 */
export function takeDeferredCaptureAsk(sessionId) {
  const saved = readRuleNote(sessionId)?.deferredCapture;
  if (saved === undefined || saved === null) return null;
  writeRuleNote(sessionId, { deferredCapture: null });
  return typeof saved.text === 'string' && saved.text.trim() !== '' ? renderDeferredCapture(saved.text) : null;
}
