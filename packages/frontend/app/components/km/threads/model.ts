/**
 * Threads: every agent chat on this computer, with what Harbor did in it
 * (HARBOR_CODE_PLAN.md, step 1). The desktop app reads them with
 * `harbor threads --json`; a plain browser has no way to, so the page says
 * to open the app.
 */
import { AGENT_IDS, type AgentId } from "@/lib/api/knowledge-contract";

import { AGENTS } from "../model";

export interface ThreadPrompt {
  readonly at: string;
  readonly text: string;
}

/** How often Harbor sent rules in one thread, from its recall log. */
export interface ThreadDelivery {
  /** With the first prompt. */
  readonly start: number;
  /** As the work moved to new files. */
  readonly updates: number;
  /** Again after the agent compacted the chat. */
  readonly afterCompact: number;
  /** Prompts where nothing new was worth sending. */
  readonly nothingNew: number;
}

/** One thread, as `harbor threads --json` prints it. */
export interface AgentThread {
  readonly id: string;
  readonly vendor: string;
  readonly originUrl: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly cwd: string | null;
  /** The last thing that happened in it. */
  readonly at: string;
  /** The last few prompts Harbor kept, oldest first. */
  readonly prompts: readonly ThreadPrompt[];
  readonly reply: string | null;
  readonly delivery: ThreadDelivery;
}

export type ThreadsReply =
  | { ok: true; threads: AgentThread[] }
  | { ok: false; error: string };

/** One message of a chat, as `harbor thread <id> --json` reads it. */
export interface ThreadMessage {
  readonly role: "user" | "agent";
  readonly text: string;
  readonly at: string | null;
}

/** Something Harbor did in a chat, when it did it. */
export interface ThreadEvent {
  readonly kind: "start" | "update" | "afterCompact";
  readonly at: string;
}

/** The whole chat of one thread, with Harbor's events at their times. */
export interface ThreadDetail {
  readonly id: string;
  readonly vendor: string;
  /** "transcript": the agent's own chat file was read; "snapshot": only Harbor's kept prompts. */
  readonly source: "transcript" | "snapshot";
  readonly messages: readonly ThreadMessage[];
  readonly events: readonly ThreadEvent[];
  /** Older messages were left out. */
  readonly truncated: boolean;
}

export type ThreadReply =
  | { ok: true; thread: ThreadDetail }
  | { ok: false; error: string };

/** The part of `window.harbor` this page uses; absent in a browser and in an app from before it. */
export interface ThreadsBridge {
  threads?(): Promise<ThreadsReply>;
  /** Absent in an app from before the whole chat could be read. */
  thread?(id: string): Promise<ThreadReply>;
}

/** One line of the chat as drawn: a message, or one of Harbor's events. */
export type ChatLine =
  | { readonly kind: "message"; readonly message: ThreadMessage }
  | {
      readonly kind: "event";
      readonly event: ThreadEvent;
      readonly count: number;
    };

function timeOf(at: string | null): number {
  return at ? Date.parse(at) : Number.NaN;
}

/**
 * The chat as drawn: messages in order, with Harbor's events placed where they
 * happened. Events of one kind in a row (between the same two messages) fold
 * into one line with a count, so 15 updates in one turn read as one line.
 * Events from before the first shown message belong to older words and are
 * left out, except the first prompt's rules; events after the last message
 * come last.
 */
export function chatLines(
  messages: readonly ThreadMessage[],
  events: readonly ThreadEvent[],
): ChatLine[] {
  const pending = [...events].sort((a, b) => timeOf(a.at) - timeOf(b.at));
  const lines: ChatLine[] = [];
  const pushEvent = (event: ThreadEvent): void => {
    const last = lines[lines.length - 1];
    if (last?.kind === "event" && last.event.kind === event.kind) {
      lines[lines.length - 1] = { ...last, count: last.count + 1 };
      return;
    }
    lines.push({ kind: "event", event, count: 1 });
  };
  const firstAt = timeOf(messages[0]?.at ?? null);
  let index = 0;
  if (!Number.isNaN(firstAt)) {
    const older = pending.filter((event) => timeOf(event.at) < firstAt);
    for (const event of older) if (event.kind === "start") pushEvent(event);
    index = older.length;
  }
  for (const message of messages) {
    const at = timeOf(message.at);
    while (index < pending.length && !Number.isNaN(at)) {
      const next = pending[index];
      if (!next || timeOf(next.at) > at) break;
      pushEvent(next);
      index += 1;
    }
    lines.push({ kind: "message", message });
  }
  for (const event of pending.slice(index)) pushEvent(event);
  return lines;
}

/** The chat from what the thread list already has: the kept prompts, Harbor's counts, the last reply. */
export function snapshotLines(thread: AgentThread): ChatLine[] {
  const { delivery } = thread;
  const lines: ChatLine[] = [];
  const startAt = thread.prompts[0]?.at ?? thread.at;
  if (delivery.start > 0) {
    lines.push({
      kind: "event",
      event: { kind: "start", at: startAt },
      count: 1,
    });
  }
  for (const prompt of thread.prompts) {
    lines.push({
      kind: "message",
      message: { role: "user", text: prompt.text, at: prompt.at },
    });
  }
  if (delivery.updates > 0) {
    lines.push({
      kind: "event",
      event: { kind: "update", at: thread.at },
      count: delivery.updates,
    });
  }
  if (delivery.afterCompact > 0) {
    lines.push({
      kind: "event",
      event: { kind: "afterCompact", at: thread.at },
      count: delivery.afterCompact,
    });
  }
  if (thread.reply) {
    lines.push({
      kind: "message",
      message: { role: "agent", text: thread.reply, at: thread.at },
    });
  }
  return lines;
}

export function threadsBridge(): ThreadsBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** The agent's id when it is one Harbor knows, so the page can show its logo. */
export function agentIdOf(vendor: string): AgentId | null {
  return AGENT_IDS.find((id) => id === vendor) ?? null;
}

/** "Claude Code", or the vendor's own word for an agent Harbor has no name for. */
export function agentName(vendor: string): string {
  const id = agentIdOf(vendor);
  return id ? AGENTS[id].name : vendor;
}

/**
 * A prompt as a title: one line, without the agent's "[Image #2]" markers,
 * and a bare link shown as its site ("linkedin.com"), so a list row reads.
 */
export function promptTitle(text: string): string {
  return text
    .replace(/\[Image #\d+\]/g, " ")
    .replace(/https?:\/\/(?:www\.)?([^/\s]+)\S*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** What the list calls a thread: its first prompt, as a title. */
export function threadTitle(thread: AgentThread): string {
  for (const prompt of thread.prompts) {
    const title = promptTitle(prompt.text);
    if (title !== "") return title;
  }
  return "A chat with no words kept";
}

/** "4m", "3h", "2d": how long ago, for the list. */
export function agoLabel(at: string, now: Date): string {
  const minutes = Math.max(
    0,
    Math.round((now.getTime() - Date.parse(at)) / 60_000),
  );
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** The repos the threads ran in, for the project filter, A to Z. */
export function threadRepos(threads: readonly AgentThread[]): string[] {
  const repos = new Set<string>();
  for (const thread of threads) if (thread.repo) repos.add(thread.repo);
  return [...repos].sort((a, b) => a.localeCompare(b));
}

/** The agents that have threads, in Harbor's usual agent order. */
export function threadAgents(threads: readonly AgentThread[]): string[] {
  const seen = new Set(threads.map((t) => t.vendor));
  const known: string[] = AGENT_IDS.filter((id) => seen.has(id));
  const other = [...seen].filter((v) => !agentIdOf(v)).sort();
  return [...known, ...other];
}

export interface ThreadFilter {
  readonly query: string;
  readonly repo: string | null;
  readonly agent: string | null;
}

export function filterThreads(
  threads: readonly AgentThread[],
  filter: ThreadFilter,
): AgentThread[] {
  const words = filter.query.trim().toLowerCase();
  return threads.filter((thread) => {
    if (filter.repo && thread.repo !== filter.repo) return false;
    if (filter.agent && thread.vendor !== filter.agent) return false;
    if (words === "") return true;
    const text = [
      ...thread.prompts.map((p) => p.text),
      thread.reply ?? "",
      thread.repo ?? "",
      thread.branch ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return text.includes(words);
  });
}

/** True when Harbor sent anything at all in the thread. */
export function sentAnything(delivery: ThreadDelivery): boolean {
  return delivery.start + delivery.updates + delivery.afterCompact > 0;
}
