/**
 * The thread list as a calm inbox. Chats that need you lead under "Needs
 * you": one waiting on your OK, and one whose run failed or finished since you
 * last had it open. Pinned chats come next, then the rest by day. Chats you
 * marked done wait in a "Done" section at the foot, folded away, and come
 * back on their own when they get new activity (thread-marks.ts).
 *
 * Kept pure, so the list draws it and the page's keys walk it in one order.
 */
import type { AgentThread } from "./model";
import type { RunEnds } from "./run-ends";

/** Why a chat is under "Needs you", most pressing first. */
export type NeedsYouReason = "waiting" | "ranOut" | "failed" | "finished";

const RANK: Readonly<Record<NeedsYouReason, number>> = {
  waiting: 0,
  ranOut: 1,
  failed: 1,
  finished: 2,
};

export interface InboxInput {
  /** The chats not marked done, as the filter keeps them. */
  readonly live: readonly AgentThread[];
  /** The chats marked done, as the filter keeps them. */
  readonly done: readonly AgentThread[];
  /** Pinned ids, the first pinned first. */
  readonly pinned: readonly string[];
  /** Chats with an approval waiting on you. */
  readonly waiting: ReadonlySet<string>;
  /** Runs that ended in chats you have not been back to. */
  readonly ends: RunEnds;
  /** Chats with an agent answering now. */
  readonly running: ReadonlySet<string>;
}

export interface InboxGroups {
  readonly needsYou: readonly AgentThread[];
  /** Why each chat in `needsYou` is there, by id. */
  readonly reasons: ReadonlyMap<string, NeedsYouReason>;
  readonly pinned: readonly AgentThread[];
  /** The rest, newest first. */
  readonly rest: readonly AgentThread[];
  readonly done: readonly AgentThread[];
}

/** Why the chat needs you, or null. A chat answering now only needs you for an approval. */
export function needsYouReason(
  id: string,
  input: Pick<InboxInput, "waiting" | "ends" | "running">,
): NeedsYouReason | null {
  if (input.waiting.has(id)) return "waiting";
  if (input.running.has(id)) return null;
  const end = input.ends[id];
  if (!end) return null;
  if (end.ok) return "finished";
  return end.limit ? "ranOut" : "failed";
}

function newestFirst(a: AgentThread, b: AgentThread): number {
  return (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0);
}

/**
 * The chats in their groups. A chat that needs you leaves Pinned for "Needs
 * you"; a done chat leaves Done only for an approval waiting on you.
 */
export function groupInbox(input: InboxInput): InboxGroups {
  const reasons = new Map<string, NeedsYouReason>();
  for (const thread of input.live) {
    const reason = needsYouReason(thread.id, input);
    if (reason) reasons.set(thread.id, reason);
  }
  // Marking a chat done is how you say you have seen how its run ended, so
  // only an approval still waiting brings a done chat back up. A run that
  // ends later moves the chat on, and that alone takes it out of Done.
  for (const thread of input.done) {
    if (input.waiting.has(thread.id)) reasons.set(thread.id, "waiting");
  }
  const needsYou = [...input.live, ...input.done]
    .filter((thread) => reasons.has(thread.id))
    .sort(
      (a, b) =>
        RANK[reasons.get(a.id) ?? "finished"] -
          RANK[reasons.get(b.id) ?? "finished"] || newestFirst(a, b),
    );
  const calm = input.live.filter((thread) => !reasons.has(thread.id));
  const pinnedIds = new Set(input.pinned);
  const pinned = input.pinned
    .map((id) => calm.find((thread) => thread.id === id))
    .filter((thread): thread is AgentThread => thread !== undefined);
  const rest = calm
    .filter((thread) => !pinnedIds.has(thread.id))
    .sort(newestFirst);
  const done = input.done.filter((thread) => !reasons.has(thread.id));
  return { needsYou, reasons, pinned, rest, done };
}

/** Every chat in the order the list shows it; the done ones only while Done is open. */
export function inboxOrder(
  groups: InboxGroups,
  doneOpen: boolean,
): AgentThread[] {
  return [
    ...groups.needsYou,
    ...groups.pinned,
    ...groups.rest,
    ...(doneOpen ? groups.done : []),
  ];
}

/**
 * Focused on one project, how many chats in each other project need you,
 * most first (then by name), so the focused list still says so.
 */
export function needsYouElsewhere(
  needsYou: readonly AgentThread[],
  focus: string,
): { repo: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const thread of needsYou) {
    if (!thread.repo || thread.repo === focus) continue;
    counts.set(thread.repo, (counts.get(thread.repo) ?? 0) + 1);
  }
  return [...counts]
    .map(([repo, count]) => ({ repo, count }))
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
}
