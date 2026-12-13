// A chat Harbor carried into a person's message, told apart from what the person typed.
//
// The Threads page sends an earlier chat inside the person's next message in two cases: a fork
// ("Fork from here", `frontend/.../threads/forks.ts`) and a switch to another agent mid-chat
// (`switches.ts`). Harbor puts that carried part first, inside one fence, and the person's own
// words after it:
//
//   <carried_chat>
//   ...the earlier chat, as text, and the rules Harbor carried...
//   </carried_chat>
//
//   what the person typed now
//
// Everything that reads the person's words (recall's search text, the correction report, the
// spoken-rule note, the Stop pass's hints, `harbor thread`) reads them through `ownWords`, so a
// correction said in the earlier chat is not learned again as if said now, and a long carried
// block does not steer recall.
//
// Messages sent before the fence carried the chat as plain text with fixed words around it;
// those are read too (`LEGACY_CARRIED`).
//
// Node built-ins only, like every hook module, and nothing here throws.

/** The fence's tag. Listed in `AGENT_CONTEXT_TAGS` (backend `lib/kg/agent-context-tags.ts`). */
export const CARRIED_TAG = 'carried_chat';

/**
 * The fence at the start of a text, to its first close, or to the end when it is not closed (a
 * message kept cut short). Only at the start: Harbor always puts it first, and a person who types
 * the tag mid-message (writing about this very feature) keeps every word.
 */
const FENCED_CARRIED = /^\s*<carried_chat>([\s\S]*?)(?:<\/carried_chat>|$)/;

/** The carried part of a message sent before the fence: its fixed opening, to its fixed close. */
const LEGACY_CARRIED =
  /^\s*((?:This chat carries on from an earlier chat with you, |Harbor moved this chat (?:back )?to you from )[\s\S]*?)(?:(?:Carry on from there|That is all Harbor carried)\. My next message:|$)/;

/**
 * A message split into what Harbor carried and the person's own words.
 *
 * @param {unknown} text
 * @returns {{ carried: string | null, rest: string }} `carried` is null when nothing was carried.
 */
export function splitCarried(text) {
  if (typeof text !== 'string') return { carried: null, rest: '' };
  const match = FENCED_CARRIED.exec(text) ?? LEGACY_CARRIED.exec(text);
  if (match === null) return { carried: null, rest: text };
  return { carried: match[1].trim(), rest: text.slice(match[0].length).trimStart() };
}

/**
 * The person's own words in a message: the text without what Harbor carried into it.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function ownWords(text) {
  return splitCarried(text).rest;
}
