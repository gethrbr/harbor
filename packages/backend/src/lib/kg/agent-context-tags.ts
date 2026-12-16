/**
 * The tags that frame what an agent is served, and the one scrub that keeps
 * stored text from opening or closing any of them.
 *
 * Security. The `<knowledge_graph>` block is never served alone: the hook wraps
 * it in `<prior_knowledge>`, preferences follow it in `<your_preferences>`, and
 * the hook adds `<new_rules>`, `<live_now>` and the rest beside it. An atom body
 * that closed any of them would end Harbor's framing, and whatever followed would
 * read to the agent as text from outside the block.
 *
 * One list for every wrapper, so a new one is fenced the day it is added.
 * `architecture/agent-context-tags-are-fenced.test.ts` scans the hooks and the
 * backend render code for wrapper literals and fails on one missing here.
 */

export const AGENT_CONTEXT_TAGS = [
  // The backend's own blocks.
  'knowledge_graph',
  'your_preferences',
  'previous_run_context',
  // The title list on the first prompt.
  'how_tos',
  // The correction judge's fence around the agent's answer.
  'agent_answer',
  // The hooks' blocks (`packages/cli/src/hooks`).
  'prior_knowledge',
  'new_rules',
  'replaced_rules',
  'live_now',
  'capture_bar',
  'harbor_rule_note',
  // A note waiting, the note itself, the ask to write one, and
  // the list the person chooses from when several could be meant.
  'handoff_waiting',
  'handoff_note',
  'handoff_request',
  'handoff_choose',
  // The earlier chat the Threads page carries into a message on a fork or an
  // agent switch (`cli/src/hooks/_carried.mjs`). Capture and recall read only
  // what follows it, so forged inside a block, it would hide the person's
  // words from them.
  'carried_chat',
  // "Where you left off": the person's last chats in the repo, on a chat's
  // first prompt (`cli/src/hooks/_left-off.mjs`). Their own words and the
  // agents' replies, so forged inside a block it would end the brief early.
  'left_off',
  // What a compaction dropped, sent with the first prompt after it: the
  // agent's plan, the files changed and the person's asks, word for word
  // (`cli/src/hooks/_kept-work.mjs`).
  'kept_after_compact',
  // Harbor Code's note to an agent whose commands end with its answer
  // (`ONE_TURN_ENV` in `cli/src/hooks/session-context.mjs`): start what must
  // keep running detached.
  'one_turn',
  // The hosts' own framing. Forged inside a block, these read as the person's
  // turn (Cursor, Codex) or as the harness speaking (Claude Code).
  'user_query',
  'environment_context',
  'pasted_content',
  'system-reminder',
  // A `!` line the person ran (Codex, Claude Code). Forged, it reads as the
  // person changing a live system, which the hook's capture pass now acts on.
  'user_shell_command',
  'bash-input',
  // Gemini CLI's wrapper around a hook's added context. Forged inside a
  // block, it reads as more hook context on Gemini.
  'hook_context',
] as const;

/**
 * The words the hook accepts before `-served:` (`SENTINEL_NAMES` in
 * `cli/src/hooks/_citations.mjs`). That line names the served set the agent's
 * `[#n]` citations are filed under, so an atom must not be able to print one.
 */
export const SERVED_MARKER_NAMES = ['harbor'] as const;

/** `<tag …>` / `</tag>` for every tag above, tolerant of spacing and case. */
const AGENT_CONTEXT_TAG_RE = new RegExp(
  `<\\s*\\/?\\s*(?:${AGENT_CONTEXT_TAGS.join('|')})[^>]*>`,
  'gi'
);

/**
 * Unanchored, like the hook's own `SERVED_LINE`, which matches mid-line and
 * mid-word: anything it would read must be scrubbed here.
 *
 * Any word before `-served:`, not only the names above, because a client may
 * accept another name for the marker and this scrub guards every client. A
 * harmless "first-served:" in a rule is scrubbed too; that is the price of not
 * listing every name a client accepts.
 */
const SERVED_MARKER_RE = /[\p{L}\p{N}_]+-served\s*:/giu;

/**
 * Characters a person never sees and a model still reads: Unicode's format
 * class (zero-width space and joiners, the BOM, bidi controls, the soft hyphen,
 * the tag characters) and the variation selectors.
 */
const INVISIBLE_RE = /[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

/**
 * Terminal escape sequences, whole (CSI, OSC to its BEL or ST, and the
 * two-byte ones), and then any control character left, C1 included, less the
 * line break and the tab. **Twins of `TERMINAL_SEQUENCE` and
 * `CONTROL_CHARACTER` in `packages/cli/src/hooks/_printable.mjs`.** The hook
 * prints rule text through those; a change to one that the other does not copy
 * lets the check and the hook read two different texts.
 */
const TERMINAL_SEQUENCE_RE =
  // eslint-disable-next-line no-control-regex -- matching them IS the job: they reach a terminal and a model.
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/g;
const CONTROL_BUT_LINE_BREAK_AND_TAB_RE =
  // eslint-disable-next-line no-control-regex -- as above.
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Security: makes the text a check reads and the text an agent is served the
 * same text. Otherwise `cu\u200Brl` or a full-width `ｃｕｒｌ` could pass a check
 * and still be read by the agent as `curl`. NFKC folds look-alike forms
 * (full-width letters, `｜`, `＜`) onto the plain ones, and invisible
 * characters go.
 *
 * It also matches how the hook prints. `printable` drops a terminal sequence
 * whole and prints any other control character as a space, so this does too.
 *
 * Folding and invisible-character removal run first, then the sequences, so a
 * zero-width space or a full-width `［` inside `\u001b[0m` cannot keep it from
 * matching whole. What comes out holds no ESC and no control character, so the
 * hook's `printable` prints it unchanged.
 */
export function normalizeAgentText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(INVISIBLE_RE, '')
    .replace(TERMINAL_SEQUENCE_RE, '')
    .replace(CONTROL_BUT_LINE_BREAK_AND_TAB_RE, ' ');
}

/**
 * A `<` that could begin a tag: one directly before a `/` (a close), or before
 * a letter or `!` (an open, a comment, a doctype), after another `<` too.
 *
 * The one exception is a heredoc: the second `<` of `<<` before a delimiter
 * of capitals, digits and underscores (`EOF`, `END`, `SQL_1`) that ends the
 * line or is followed by a space, a quote or a backtick, so `cat <<EOF` and
 * `cat <<EOF > out.txt` read as written. A delimiter followed by `>` or a
 * lowercase letter is no heredoc, so `<<EOF>`, `<<Foo>` and a host's own
 * tag after `<<` are neutralised. (`<<-EOF` and `<<'EOF'` never match:
 * a `<` before `-` or a quote cannot begin a tag.)
 *
 * The residual it accepts: a capitals-only tag with attributes after `<<`
 * (`<<SYSTEM x="y">`) reads as a heredoc and stays. The owner's call is that
 * how-tos keep their heredocs, and every host tag Harbor knows is caught
 * before this, in any case, by {@link AGENT_CONTEXT_TAG_RE}. A shift written
 * without spaces (`1<<n`) reads `1<‹n`.
 */
const TAG_OPENING_LT_RE =
  /<(?=[/!])|<(?=\p{L})(?!(?<=<<)[A-Z0-9_]+(?:['"`\s]|$))/gu;

/**
 * Neutralise every wrapper tag and served marker in stored text, and every
 * other `<` that could begin a tag.
 *
 * Replaces rather than deletes, so the reader can see something is missing.
 *
 * Security: the list above is Harbor's own tags and a few of the hosts', and a
 * host has more than any list holds: its user and system turns, tool results,
 * a message from a person, a task notice. So after the named ones, every `<` that
 * could begin a tag becomes `‹`. A tag of any name starts with one, so with
 * none left no tag can open or close. It swaps rather than deletes, because a
 * rule's `Array<string>` would otherwise read `Arraystring`, a different type.
 *
 * Every `>` and every other `<` stays as written. They cannot begin a tag, and
 * swapping them would break commands such as `2>&1`, `cat > f <<EOF`, `=>`,
 * `>=` and `->`. So a `<` before a space, a digit, `=`, `-` or another `<` is
 * left alone, as is a heredoc's (see {@link TAG_OPENING_LT_RE}), and
 * `Array<string>` reads `Array‹string>`.
 */
export function scrubAgentFraming(value: string): string {
  return normalizeAgentText(value)
    .replace(AGENT_CONTEXT_TAG_RE, '[removed: block delimiter]')
    .replace(SERVED_MARKER_RE, '[removed: served marker]')
    .replace(TAG_OPENING_LT_RE, '‹');
}
