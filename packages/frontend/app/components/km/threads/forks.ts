/**
 * "Fork from here" on one of your messages: a new chat with the same agent
 * and folder, whose first message carries the chat up to that point (that
 * message and the agent's answer to it) as a compact transcript, so the new
 * chat continues from there. The CLIs have no way to resume a chat at a
 * chosen message (Claude Code's `--fork-session` copies the whole chat), so
 * the words travel in the message itself.
 *
 * Which chat a fork came from is kept on this computer, like your names and
 * pins (`thread-marks.ts`): the agents' own files are never written.
 */
import type { ChatLine, ThreadMessage } from "./model";

export const FORKS_KEY = "harbor.threads.forks";

/** The most characters the carried chat takes in the first message. */
export const FORK_CAP = 12_000;
/** The most characters one message takes in the carried chat. */
export const FORK_MESSAGE_CAP = 2_000;

/**
 * The fence around what Harbor carries into a message (a fork's earlier chat,
 * a switch's chat and rules). Harbor's capture and recall read only the words
 * after it (`cli/src/hooks/_carried.mjs`), so a correction said in the earlier
 * chat is not learned again as if said now. The tag is listed in the
 * backend's `AGENT_CONTEXT_TAGS`.
 */
export const CARRIED_OPEN = "<carried_chat>";
export const CARRIED_CLOSE = "</carried_chat>";

/** The fence's tag in carried text, any case or spacing, so it cannot end the fence early. */
const CARRIED_TAG_IN_TEXT = /<(\s*\/?\s*carried_chat)/gi;

/** How a fork's carried part ends, inside the fence. */
const FORK_LAST_LINE =
  "Carry on from there. My next message follows this block.";

/**
 * `inner` inside the fence. A fence tag already in it (a fork of a chat that
 * was itself carried on) has its `<` swapped, so the first close is this
 * fence's own. The person's words go after it, outside.
 */
export function carriedFence(inner: string): string {
  return `${CARRIED_OPEN}\n${inner.replace(CARRIED_TAG_IN_TEXT, "\u2039$1")}\n${CARRIED_CLOSE}`;
}

/**
 * A message that opens with the fence, split: what was carried, and the
 * person's own words after it. A message cut short before the close (one read
 * from Harbor's kept prompts) is all carried. Null when it has no fence.
 */
export function splitCarried(
  text: string,
): { carried: string; rest: string } | null {
  const start = text.trimStart();
  if (!start.startsWith(CARRIED_OPEN)) return null;
  const body = start.slice(CARRIED_OPEN.length);
  const end = body.indexOf(CARRIED_CLOSE);
  if (end < 0) return { carried: body.trim(), rest: "" };
  return {
    carried: body.slice(0, end).trim(),
    rest: body.slice(end + CARRIED_CLOSE.length).replace(/^\s*\n/, ""),
  };
}

/** The chat a fork came from: its id and its title when it was forked. */
export interface ForkOrigin {
  readonly fromId: string;
  readonly title: string;
}

/** A fork waiting for its first message on the New chat page. */
export interface PendingFork extends ForkOrigin {
  /** What goes before your first message: the carried chat. */
  readonly preface: string;
  /** How many messages it carries. */
  readonly count: number;
}

/** One message, cut in the middle when it is long (a switch carries messages the same way). */
export function capped(text: string): string {
  const words = text.trim();
  if (words.length <= FORK_MESSAGE_CAP) return words;
  const half = Math.floor((FORK_MESSAGE_CAP - 20) / 2);
  return `${words.slice(0, half)}\n[... cut ...]\n${words.slice(-half)}`;
}

/**
 * The messages up to the end of the turn `from` starts: every message before
 * it, it, and what the agent said after it until your next message.
 */
export function messagesUpTo(
  lines: readonly ChatLine[],
  from: ThreadMessage,
): ThreadMessage[] {
  const messages = lines.flatMap((line) =>
    line.kind === "message" ? [line.message] : [],
  );
  const at = messages.indexOf(from);
  if (at < 0) return [];
  let end = at + 1;
  while (end < messages.length && messages[end]?.role === "agent") end += 1;
  return messages.slice(0, end);
}

/**
 * The words before your first message in the fork: who said what, newest
 * kept when the whole would pass `FORK_CAP`, with a line saying how many
 * older ones were left out.
 */
export function forkPreface(
  messages: readonly ThreadMessage[],
  title: string,
  agent: string,
): string {
  const rows = messages
    .filter((message) => message.text.trim() !== "")
    .map(
      (message) =>
        `${message.role === "user" ? "Me" : `You (${agent})`}: ${capped(message.text)}`,
    );
  const kept: string[] = [];
  let size = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index] ?? "";
    if (kept.length > 0 && size + row.length + 2 > FORK_CAP) break;
    kept.unshift(row);
    size += row.length + 2;
  }
  const left = rows.length - kept.length;
  const body = [
    ...(left > 0
      ? [
          `(${left} earlier message${left === 1 ? "" : "s"} left out to keep this short.)`,
        ]
      : []),
    ...kept,
  ].join("\n\n");
  return carriedFence(
    [
      `${PREFACE_START}"${title}". Here is that chat up to the point I am carrying on from:`,
      "<earlier-chat>",
      body,
      "</earlier-chat>",
      FORK_LAST_LINE,
    ].join("\n\n"),
  );
}

/** A fork ready for the New chat page, or null when the message is not in the chat. */
export function pendingFork(
  lines: readonly ChatLine[],
  from: ThreadMessage,
  origin: ForkOrigin,
  agent: string,
): PendingFork | null {
  const messages = messagesUpTo(lines, from);
  if (messages.length === 0) return null;
  return {
    ...origin,
    preface: forkPreface(messages, origin.title, agent),
    count: messages.length,
  };
}

function readAll(): Record<string, ForkOrigin> {
  if (typeof window === "undefined") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(FORKS_KEY) ?? "{}");
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const kept: Record<string, ForkOrigin> = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const { fromId, title } = value as Record<string, unknown>;
    if (typeof fromId === "string" && typeof title === "string") {
      kept[id] = { fromId, title };
    }
  }
  return kept;
}

/** Keep where a new chat was forked from. */
export function rememberFork(id: string, origin: ForkOrigin): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      FORKS_KEY,
      JSON.stringify({ ...readAll(), [id]: origin }),
    );
  } catch {
    // A full or blocked store only loses the link back.
  }
}

/** Where a chat was forked from, or null. */
export function forkOrigin(id: string): ForkOrigin | null {
  return readAll()[id] ?? null;
}

const PREFACE_START = "This chat carries on from an earlier chat with you, ";
/** How a fork sent before the fence ended what it carried. */
const LEGACY_PREFACE_END =
  "</earlier-chat>\n\nCarry on from there. My next message:\n\n";

/**
 * A first message a fork sent, split: the earlier chat's title and your own
 * words after it. Null for any other message. Reads a fenced message and one
 * sent before the fence.
 */
export function splitForked(
  text: string,
): { title: string; rest: string } | null {
  const fenced = splitCarried(text);
  if (fenced && !fenced.carried.startsWith(PREFACE_START)) return null;
  const carried = fenced ? fenced.carried : text;
  if (!carried.startsWith(PREFACE_START)) return null;
  let rest: string;
  if (fenced) {
    rest = fenced.rest;
  } else {
    const end = text.indexOf(LEGACY_PREFACE_END);
    if (end < 0) return null;
    rest = text.slice(end + LEGACY_PREFACE_END.length);
  }
  const title = /^"(.*?)"\. Here is that chat/.exec(
    carried.slice(PREFACE_START.length),
  )?.[1];
  return { title: title ?? "an earlier chat", rest };
}
