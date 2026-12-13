/**
 * Where a rule came from and which agents it reached, in the words the chat
 * and the Memory view say it. Pure, so each rule is tested on its own.
 *
 * Every answer rests on a record: the rules a chat's sessions got and the
 * words they matched (`session-rules`), the chat a rule was caught in
 * (`learnedIn`, your own captures only), and which agent each chat on this
 * Mac ran (`harbor threads`). When a record is missing the words say less;
 * they never guess an agent.
 */
import {
  EVERYWHERE,
  inPlace,
  kindOf,
  mergeRules,
  placeOf,
  readersOf,
} from "@/components/km/manager";
import type { AgentId, KnowledgeItemView } from "@/lib/api/knowledge-contract";
import type { RuleOrigin, SessionRule } from "@/lib/api/session-rules";

import { agentIdOf, type AgentThread } from "./model";
import type { SwitchGroup } from "./switches";

/** A project as the summary names it. */
export interface ProjectName {
  id: string;
  name: string;
}

/**
 * The project a chat ran in; null when Harbor has none for it. Harbor names a
 * project by its folder (`~/harbor` is "harbor") while a chat's repo name
 * comes from its git remote ("harbor-cloud"), so the folder is tried first.
 * The same order as the Threads page's own `projectOf`.
 */
export function chatProjectOf(
  thread: Pick<AgentThread, "cwd" | "repo">,
  repos: readonly ProjectName[],
): ProjectName | null {
  const folder = thread.cwd?.split("/").filter(Boolean).pop() ?? null;
  for (const name of [folder, thread.repo]) {
    const found = name ? repos.find((repo) => repo.name === name) : undefined;
    if (found) return found;
  }
  return null;
}

/** Which agent ran each session this Mac knows: the chats listed, and each agent a switch moved to. */
export function sessionAgents(
  threads: readonly Pick<AgentThread, "id" | "vendor">[],
  groups: readonly SwitchGroup[],
): Map<string, AgentId> {
  const agents = new Map<string, AgentId>();
  for (const thread of threads) {
    const id = agentIdOf(thread.vendor);
    if (id) agents.set(thread.id, id);
  }
  for (const group of groups) {
    for (const segment of group.segments) {
      const id = agentIdOf(segment.vendor);
      if (id && !agents.has(segment.sessionId)) {
        agents.set(segment.sessionId, id);
      }
    }
  }
  return agents;
}

/** Why Harbor sent a rule, in a few words: always on, the words it matched, or picked for the project. */
export function whySent(
  rule: Pick<SessionRule, "alwaysOn" | "matched">,
): string {
  if (rule.alwaysOn) return "Sent with every prompt";
  const words = rule.matched ?? [];
  if (words.length === 0) return "Picked for this project";
  const quoted = words.map((word) => `"${word}"`);
  const listed =
    quoted.length === 1
      ? quoted[0]
      : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
  return `Your prompt said ${listed}`;
}

/** "Dec 9": a day, short, in the person's own calendar. */
export function shortDay(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** A rule learned in another chat, as the row says it. */
export interface Carried {
  /** The chat it was learned in. */
  sessionId: string;
  at: string;
  /** The agent that chat ran; null when this Mac does not know the chat. */
  from: AgentId | null;
  /** True when it was learned with another agent than the one that got it now. */
  crossAgent: boolean;
}

/**
 * Whether a rule sent into this chat was learned in a different chat, and
 * with which agent. Null for a rule learned here, or with no known origin.
 */
export function carriedFrom(
  origin: RuleOrigin | null | undefined,
  here: { sessions: readonly string[]; agent: AgentId | null },
  agentOf: ReadonlyMap<string, AgentId>,
): Carried | null {
  if (!origin || here.sessions.includes(origin.sessionId)) return null;
  const from = agentOf.get(origin.sessionId) ?? null;
  return {
    sessionId: origin.sessionId,
    at: origin.at,
    from,
    crossAgent: from !== null && here.agent !== null && from !== here.agent,
  };
}

/** "Learned in Claude Code on Dec 9", or "Learned in another chat on Dec 9". */
export function carriedWords(
  carried: Carried,
  nameOf: (id: AgentId) => string,
): string {
  const where = carried.from ? nameOf(carried.from) : "another chat";
  const day = shortDay(carried.at);
  return day ? `Learned in ${where} on ${day}` : `Learned in ${where}`;
}

// ---- the Memory view: every rule a project's agents get ---------------------

/** The Harbor rule id in a Harbor item's path (`harbor:<id>`), else null. */
export function conventionIdOf(item: KnowledgeItemView): string | null {
  if (item.source.kind !== "harbor") return null;
  const id = item.source.path.replace(/^harbor:/, "");
  return id === "" || id === item.source.path ? null : id;
}

/** One rule in the Memory view, with who taught it, who got it and its record. */
export interface MemoryRow {
  item: KnowledgeItemView;
  /** The Harbor rule's id; null for a rule written in a file. */
  conventionId: string | null;
  /** In this project only (true), or in every project. */
  here: boolean;
  /** The agents that get it: every agent for a Harbor rule, a file's readers for a file. */
  readers: AgentId[];
  /** Of those, the ones a chat here got it in; a file's readers load it themselves. */
  received: AgentId[];
  /** The chat it was learned in, when known. */
  origin: (RuleOrigin & { from: AgentId | null }) | null;
  /** Times the guard stopped or held a command against it, in the chats read. */
  stops: number;
  /** Times agents got it, as Knowledge counts it. */
  used: number;
  /** Times it was broken, as Knowledge counts it. */
  broke: number;
}

/**
 * Every rule a project's agents get (Harbor's and the files'), one row each,
 * the most useful first: the ones that stopped something, then the ones
 * broken, then the most used. `served` is what the project's recent chats got
 * (`session-rules`); `origins` the chat each Harbor rule was learned in.
 */
export function memoryRows(
  items: readonly KnowledgeItemView[],
  projectId: string | null,
  agents: readonly AgentId[],
  served: readonly SessionRule[],
  agentOf: ReadonlyMap<string, AgentId>,
  origins: Readonly<Record<string, RuleOrigin>>,
): MemoryRow[] {
  const servedOf = new Map(served.map((rule) => [rule.conventionId, rule]));
  const rows: MemoryRow[] = [];
  for (const item of mergeRules(items).rules) {
    const kind = kindOf(item.source.kind);
    if (kind !== "files" && kind !== "harbor") continue;
    const everywhere = placeOf(item) === EVERYWHERE;
    const here = projectId !== null && inPlace(item, projectId);
    if (!here && !everywhere) continue;
    const conventionId = conventionIdOf(item);
    const readers = readersOf(item, agents);
    const sent = conventionId ? servedOf.get(conventionId) : undefined;
    const received =
      kind === "files"
        ? readers
        : readers.filter((id) =>
            (sent?.sessions ?? []).some(
              (session) => agentOf.get(session) === id,
            ),
          );
    const origin =
      (conventionId ? origins[conventionId] : undefined) ??
      sent?.learnedIn ??
      null;
    const stops = (sent?.signals ?? []).filter(
      (signal) =>
        signal.kind === "guard" &&
        (signal.mode === "BLOCK" || signal.mode === "HOLD"),
    ).length;
    rows.push({
      item,
      conventionId,
      here,
      readers,
      received,
      origin: origin
        ? { ...origin, from: agentOf.get(origin.sessionId) ?? null }
        : null,
      stops,
      used: item.usedCount ?? sent?.timesSent ?? 0,
      broke: item.brokenCount,
    });
  }
  return rows.sort(
    (a, b) =>
      b.stops - a.stops ||
      b.broke - a.broke ||
      b.used - a.used ||
      Number(b.origin !== null) - Number(a.origin !== null) ||
      a.item.text.localeCompare(b.item.text),
  );
}

/** The rows one agent gets; all of them with no agent picked. */
export function rowsFor(
  rows: readonly MemoryRow[],
  agent: AgentId | null,
): MemoryRow[] {
  return agent ? rows.filter((row) => row.readers.includes(agent)) : [...rows];
}

/** "Sent 14 times", "Broke once", "Stopped 2 commands": only what happened. */
export function recordParts(
  row: Pick<MemoryRow, "used" | "broke" | "stops">,
): string[] {
  const times = (n: number): string =>
    n === 1 ? "once" : n === 2 ? "twice" : `${n.toLocaleString("en-US")} times`;
  const parts: string[] = [];
  if (row.used > 0) parts.push(`Sent ${times(row.used)}`);
  if (row.broke > 0) parts.push(`Broke ${times(row.broke)}`);
  if (row.stops > 0) {
    parts.push(
      `Stopped ${row.stops === 1 ? "1 command" : `${row.stops.toLocaleString("en-US")} commands`}`,
    );
  }
  return parts.length > 0 ? parts : ["Not sent yet"];
}

/** The record in one line: "Sent 14 times · Broke once · Stopped 2 commands". */
export function recordWords(
  row: Pick<MemoryRow, "used" | "broke" | "stops">,
): string {
  return recordParts(row).join(" · ");
}

/**
 * The chats to read for a project: the newest of each agent first, so every
 * agent that worked here is asked about, then the newest of the rest.
 */
export function chatsToRead(
  threads: readonly Pick<AgentThread, "id" | "vendor" | "at">[],
  max: number,
): string[] {
  const newest = [...threads].sort((a, b) => b.at.localeCompare(a.at));
  const picked: string[] = [];
  const vendors = new Set<string>();
  for (const thread of newest) {
    if (vendors.has(thread.vendor)) continue;
    vendors.add(thread.vendor);
    picked.push(thread.id);
  }
  for (const thread of newest) {
    if (picked.length >= max) break;
    if (!picked.includes(thread.id)) picked.push(thread.id);
  }
  return picked.slice(0, max);
}
