// Text that is not ours, made safe to print in the person's terminal.
//
// Every line a hook prints that carries words Harbor did not write goes through here.
// A rule's text, an author's name, a Space or workspace name, a guardrail's reason, a
// version off the registry: each comes off the wire or out of a file the server wrote,
// and Claude Code and Codex render escape codes on the channels these lines take. An
// ESC in any of them would reach the terminal as a command (a link, a clipboard write, a
// cleared screen), not as text. Every such line shares this one copy.
//
// Runs in the user's Node. No imports.

/**
 * Whole sequences go first, so no `[31m` is left behind; then any control character
 * left, C1 included. Twins in the server's `normalizeAgentText` (`agent-context-tags.ts`),
 * so the install check reads the rule as this prints it: change both or neither.
 */
const TERMINAL_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/g;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/g;
/** The same, less the newline a message of several lines is allowed. */
const CONTROL_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

/** Printable, whitespace flattened: one line. */
export function printable(raw) {
  return String(raw ?? '')
    .replace(TERMINAL_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * {@link printable} for a message whose lines are its shape (a guardrail's refusal: the
 * reason, then the command to run instead). Every newline stays; the rest goes the same way.
 */
export function printableLines(raw) {
  return String(raw ?? '').replace(TERMINAL_SEQUENCE, '').replace(CONTROL_BUT_NEWLINE, ' ');
}
