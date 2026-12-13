/**
 * What the memory rail shows: one mark per rule the agent holds in this chat,
 * in the order it arrived. Pure, so each rule of it is tested on its own.
 *
 * A mark is a rule Harbor sent into the chat (`session-rules`), or one Harbor
 * learned here that has not been sent yet (a "Harbor learned" line), or a rule
 * the guard or the turn check acted on that the sent list does not hold.
 * Each says what happened to it, from the records only:
 *
 * - `sent`: it went to the agent, nothing more is known.
 * - `learned`: Harbor caught it in this chat.
 * - `warning`: the guard stopped or held a call against it, the turn check
 *   sent a turn back for it, or a record says the agent broke it.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";
import type { SessionRule } from "@/lib/api/session-rules";

import { type Carried, carriedFrom, whySent } from "./memory-reach";
import type { ChatLine } from "./model";

export type RailState = "sent" | "learned" | "warning";

/** Why a mark is amber, in the words its hover says. */
export type RailWarning =
  | { kind: "stopped"; subject: string; held: boolean }
  | { kind: "sent-back"; subject: string }
  | { kind: "broke" };

export interface RailMark {
  /** Stable across reads: `rule:<id>`, `learned:<id>` or `stop:<rule key>`. */
  key: string;
  /** The Harbor rule it is; null for a learning not yet a rule. */
  conventionId: string | null;
  text: string;
  /** When it arrived in the chat, ISO. */
  at: string;
  state: RailState;
  warning: RailWarning | null;
  /** Why Harbor sent it; null for one it did not send. */
  why: string | null;
  /** Learned in another chat; `crossAgent` when with another agent. */
  carried: Carried | null;
  /** Harbor caught it in this chat. */
  learnedHere: boolean;
  /** A check saw the agent keep to it. */
  kept: boolean;
}

function time(at: string): number {
  return Date.parse(at) || 0;
}

/**
 * The chat's marks, oldest first. `sessions` are the chat's agent sessions,
 * `agent` the agent it runs now; `agentOf` names the agent of every chat this
 * Mac knows, so a rule carried from another agent says which.
 */
export function railMarks(input: {
  rules: readonly SessionRule[];
  lines: readonly ChatLine[];
  sessions: readonly string[];
  agent: AgentId | null;
  agentOf: ReadonlyMap<string, AgentId>;
}): RailMark[] {
  const { rules, lines, sessions, agent, agentOf } = input;
  const marks = new Map<string, RailMark>();
  const byGuardKey = new Map<string, string>();

  for (const rule of rules) {
    const key = `rule:${rule.conventionId}`;
    for (const guard of rule.guardKeys) byGuardKey.set(guard, key);
    byGuardKey.set(rule.conventionId, key);
    marks.set(key, {
      key,
      conventionId: rule.conventionId,
      text: rule.text,
      at: rule.firstSentAt,
      state: rule.status === "broke" ? "warning" : "sent",
      warning: rule.status === "broke" ? { kind: "broke" } : null,
      why: whySent(rule),
      carried: carriedFrom(rule.learnedIn, { sessions, agent }, agentOf),
      learnedHere:
        rule.learnedIn != null && sessions.includes(rule.learnedIn.sessionId),
      kept: rule.status === "ok",
    });
  }

  for (const line of lines) {
    if (line.kind === "learned") {
      const { learning } = line;
      if (learning.status === "dismissed") continue;
      const ruleKey = learning.rule ? `rule:${learning.rule.id}` : null;
      const sent = ruleKey ? marks.get(ruleKey) : undefined;
      if (sent) {
        sent.learnedHere = true;
        if (sent.state === "sent") sent.state = "learned";
        sent.carried = null;
        continue;
      }
      const key = `learned:${learning.id}`;
      marks.set(key, {
        key,
        conventionId:
          learning.rule?.type === "convention" ? learning.rule.id : null,
        text: learning.text,
        at: learning.createdAt,
        state: "learned",
        warning: null,
        why: null,
        carried: null,
        learnedHere: true,
        kept: false,
      });
      continue;
    }
    if (line.kind !== "stopped" && line.kind !== "sent-back") continue;
    const acted = line.kind === "stopped" ? line.block : line.sentBack;
    const warning: RailWarning =
      line.kind === "stopped"
        ? {
            kind: "stopped",
            subject: line.block.subject,
            held: line.block.outcome === "asked",
          }
        : { kind: "sent-back", subject: line.sentBack.subject };
    const key = byGuardKey.get(acted.ruleId) ?? `stop:${acted.ruleId}`;
    const mark = marks.get(key);
    if (mark) {
      mark.state = "warning";
      mark.warning = warning;
      continue;
    }
    marks.set(key, {
      key,
      conventionId: null,
      text: acted.rule,
      at: acted.at,
      state: "warning",
      warning,
      why: null,
      carried: null,
      learnedHere: false,
      kept: false,
    });
  }

  return [...marks.values()].sort(
    (a, b) => time(a.at) - time(b.at) || a.key.localeCompare(b.key),
  );
}

/** The amber state in words: "Stopped `git push --force`", "Sent a turn back". */
export function warningWords(warning: RailWarning): string {
  if (warning.kind === "broke") return "A record says it was broken here";
  if (warning.kind === "sent-back")
    return `Sent a turn back: ${warning.subject}`;
  return `${warning.held ? "Held" : "Stopped"} ${warning.subject}`;
}

/** The short state word a row ends on, or null for a plain sent rule. */
export function stateWord(mark: RailMark): string | null {
  if (mark.warning?.kind === "stopped") {
    return mark.warning.held ? "Held" : "Stopped";
  }
  if (mark.warning?.kind === "sent-back") return "Sent back";
  if (mark.warning?.kind === "broke") return "Broke";
  if (mark.learnedHere) return "Learned here";
  if (mark.kept) return "Kept";
  return null;
}

// ---- the closed rail: a few groups, not one mark per rule ------------------

/**
 * One mark in the closed rail. A source group counts the rules that were
 * simply followed, by where they came from: the chats of one agent, or the
 * project's rules. A state group counts the rules something happened to in
 * this chat: learned here, or stopped, held, sent back or broken.
 */
export type RailGroup =
  | { kind: "agent"; key: string; agent: AgentId; marks: RailMark[] }
  | { kind: "project"; key: string; marks: RailMark[] }
  | { kind: "learned"; key: string; marks: RailMark[] }
  | { kind: "warning"; key: string; marks: RailMark[] };

/**
 * The closed rail's groups: state groups first (what happened here is the
 * news), then one per agent the followed rules were learned with, most first,
 * then the project's rules. Empty groups are left out.
 */
export function railGroups(marks: readonly RailMark[]): RailGroup[] {
  const warning: RailMark[] = [];
  const learned: RailMark[] = [];
  const project: RailMark[] = [];
  const byAgent = new Map<AgentId, RailMark[]>();
  for (const mark of marks) {
    if (mark.state === "warning") warning.push(mark);
    else if (mark.state === "learned") learned.push(mark);
    else if (mark.carried?.from) {
      const list = byAgent.get(mark.carried.from) ?? [];
      list.push(mark);
      byAgent.set(mark.carried.from, list);
    } else project.push(mark);
  }
  const groups: RailGroup[] = [];
  if (warning.length > 0) {
    groups.push({ kind: "warning", key: "warning", marks: warning });
  }
  if (learned.length > 0) {
    groups.push({ kind: "learned", key: "learned", marks: learned });
  }
  const agents = [...byAgent.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  for (const [agent, list] of agents) {
    groups.push({ kind: "agent", key: `agent:${agent}`, agent, marks: list });
  }
  if (project.length > 0) {
    groups.push({ kind: "project", key: "project", marks: project });
  }
  return groups;
}

/** What a group mark's hover says: "22 project rules", "9 learned in Claude Code chats". */
export function groupWords(
  group: RailGroup,
  nameOf: (id: AgentId) => string,
): string {
  const count = group.marks.length;
  const rules = count === 1 ? "rule" : "rules";
  if (group.kind === "project") return `${count} project ${rules}`;
  if (group.kind === "agent") {
    return `${count} learned in ${nameOf(group.agent)} chats`;
  }
  if (group.kind === "learned") return `${count} learned in this chat`;
  const words = group.marks.map((mark) => stateWord(mark) ?? "Stopped");
  const kinds = [...new Set(words)].map((word) => word.toLowerCase());
  return `${count} ${rules} ${kinds.join(", ")} here`;
}

// ---- the travel moment plays once per rule and agent, ever ------------------

const TRAVELED_KEY = "harbor.rail.traveled";
/** The most kept, so the record stays small; the oldest go first. */
const TRAVELED_MAX = 400;

function readTraveled(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const kept: unknown = JSON.parse(
      window.localStorage.getItem(TRAVELED_KEY) ?? "[]",
    );
    return Array.isArray(kept)
      ? kept.filter((one): one is string => typeof one === "string")
      : [];
  } catch {
    return [];
  }
}

/** The key one travel is kept under: the rule and the agent it reached. */
export function travelKey(conventionId: string, agent: AgentId): string {
  return `${conventionId}>${agent}`;
}

/** Whether this rule has already been shown reaching this agent. */
export function hasTraveled(key: string): boolean {
  return readTraveled().includes(key);
}

/** Keep that the travel was shown, so it never plays again. */
export function markTraveled(key: string): void {
  if (typeof window === "undefined") return;
  const kept = readTraveled().filter((one) => one !== key);
  kept.push(key);
  try {
    window.localStorage.setItem(
      TRAVELED_KEY,
      JSON.stringify(kept.slice(-TRAVELED_MAX)),
    );
  } catch {
    // A full or blocked store only means it may play once more.
  }
}
