/**
 * A chat that is running somewhere else: Claude Code will not let a second
 * process add to a session that runs in the background (`claude --bg`), so a
 * send from Harbor ends at once with Claude Code's own terminal advice
 * ("That session is running in the background (5cbaf4e7). Run `claude attach
 * 5cbaf4e7` ..."). Nothing was sent, and nothing broke: the page says so in
 * plain words and offers a copy of the chat or another try.
 */

/**
 * Claude Code's words for it (2.1.337): "That session is running in the
 * background (<id>)", with `claude attach` / `--fork-session` advice after.
 */
const CLAUDE_BUSY =
  /\bsession is (?:already |still )?running in the background\b/i;

/** Whether an agent's failure means the chat runs in another window, so nothing was sent. */
export function busyElsewhere(error: string | null | undefined): boolean {
  return typeof error === "string" && CLAUDE_BUSY.test(error);
}

/** What the card says instead of the agent's own words. */
export const BUSY_ELSEWHERE =
  "This chat is still running in Claude Code in another window, so Harbor can't add to it now.";

/** The line over a paused queue in that chat. */
export const BUSY_ELSEWHERE_PAUSE =
  "This chat is running in another window. Your messages wait here.";
