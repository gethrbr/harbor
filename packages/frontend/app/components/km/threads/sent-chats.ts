/**
 * A new chat in the thread list from the moment its first message goes out.
 * Its agent writes the chat's file only once it starts, so the list read it
 * seconds later and the chat seemed lost meanwhile (founder, 12-14). The page
 * draws this stand-in until the list has the real chat.
 */
import { type AgentThread, promptTitle } from "./model";

/** A new chat drawn in the list before the list has read it. */
export interface SentChat {
  readonly thread: AgentThread;
  /** The id its agent gave it, when not the one it was sent under; null until known. */
  readonly listedAs: string | null;
}

/** A sent new chat's row as the list draws it: titled by your words, now. */
export function sentChatRow(sent: {
  id: string;
  vendor: string;
  cwd: string | null;
  repo: string | null;
  text: string;
}): AgentThread {
  const at = new Date().toISOString();
  return {
    id: sent.id,
    vendor: sent.vendor,
    originUrl: null,
    repo: sent.repo,
    branch: null,
    cwd: sent.cwd,
    at,
    prompts: [{ text: sent.text, at }],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
    title: promptTitle(sent.text),
  };
}
