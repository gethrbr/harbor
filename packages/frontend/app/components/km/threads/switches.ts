/**
 * Switching agents in the middle of a chat (HARBOR_CODE_PLAN.md, step 5).
 *
 * Each agent keeps its own native chat: a switch to an agent that has not been
 * in this chat starts a new chat of its own, whose first message carries this
 * one as text (`switchPreface`), with what Harbor learned in it and Harbor's
 * rules for the folder. A switch back to an agent that was here resumes its own
 * chat, with what happened while it was away (`awayPreface`). The person's
 * words always come after what Harbor carried.
 *
 * Harbor's own handoff (`harbor handoff`, the hooks' `_handoff.mjs`) is not
 * used here: its note is written by the old agent in a turn of its own (an
 * extra paid answer), and without that it falls back to a snapshot of the last
 * three prompts. The chat itself, as Harbor already reads it, carries more and
 * needs nothing from the old agent.
 *
 * Which chats are one is kept on this computer, like forks and thread marks
 * (`forks.ts`, `thread-marks.ts`): a group is the agents' sessions in the
 * order the chat moved through them. The agents' own files are never written.
 * The list shows a group once, and the chat view shows every session's
 * messages in time order, each marked with its agent.
 */
import { useSyncExternalStore } from "react";

import type { KnowledgeItem } from "@/lib/api/knowledge-contract";

import { AGENTS } from "../model";
import {
  capped,
  carriedFence,
  FORK_CAP,
  splitCarried,
  splitForked,
} from "./forks";
import {
  agentName,
  type AgentThread,
  type ThreadDetail,
  type ThreadLearning,
  type ThreadMessage,
  type ThreadUsage,
} from "./model";

export const SWITCHES_KEY = "harbor.threads.switches";

/** The most characters the carried chat takes, before the person's words. */
export const SWITCH_CHAT_CAP = FORK_CAP;
/** The most rules a switch carries. */
export const SWITCH_RULES_MAX = 20;
/** The most characters one carried rule takes. */
export const SWITCH_RULE_CAP = 240;
/** What the desktop app takes in one message (`MAX_SEND_TEXT`). */
export const SEND_LIMIT = 20_000;

/** One stretch of the chat on one agent: its session, from when. */
export interface SwitchSegment {
  readonly sessionId: string;
  readonly vendor: string;
  /** When the chat moved to it, ISO; "" for the chat's first agent. */
  readonly at: string;
}

/** One chat across agents: the sessions in the order the chat moved. */
export interface SwitchGroup {
  /** The first session's id. */
  readonly id: string;
  readonly segments: readonly SwitchSegment[];
}

// ---- the store --------------------------------------------------------------

function isSegment(value: unknown): value is SwitchSegment {
  if (typeof value !== "object" || value === null) return false;
  const { sessionId, vendor, at } = value as Record<string, unknown>;
  return (
    typeof sessionId === "string" &&
    sessionId !== "" &&
    typeof vendor === "string" &&
    typeof at === "string"
  );
}

/** The groups kept on this computer; anything malformed is left out. */
export function readSwitches(): SwitchGroup[] {
  if (typeof window === "undefined") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(SWITCHES_KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const groups: SwitchGroup[] = [];
  for (const value of parsed) {
    if (typeof value !== "object" || value === null) continue;
    const { id, segments } = value as Record<string, unknown>;
    if (typeof id !== "string" || !Array.isArray(segments)) continue;
    const kept = segments.filter(isSegment);
    if (kept.length >= 2) groups.push({ id, segments: kept });
  }
  return groups;
}

const watchers = new Set<() => void>();
let cache: { raw: string | null; groups: SwitchGroup[] } | null = null;

function snapshot(): SwitchGroup[] {
  const raw =
    typeof window === "undefined"
      ? null
      : window.localStorage.getItem(SWITCHES_KEY);
  if (cache?.raw !== raw) cache = { raw, groups: readSwitches() };
  return cache.groups;
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === SWITCHES_KEY) watcher();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    watchers.delete(watcher);
    window.removeEventListener("storage", onStorage);
  };
}

const NONE: SwitchGroup[] = [];

/** Every chat that moved between agents, kept current as one moves again. */
export function useSwitchGroups(): readonly SwitchGroup[] {
  return useSyncExternalStore(watch, snapshot, () => NONE);
}

/** The group a session is in, or null. */
export function groupOf(
  groups: readonly SwitchGroup[],
  sessionId: string,
): SwitchGroup | null {
  return (
    groups.find((group) =>
      group.segments.some((segment) => segment.sessionId === sessionId),
    ) ?? null
  );
}

/**
 * Keep that the chat in session `from` (on `fromVendor`) moved to session
 * `to` (on `toVendor`) at `at`. A session already in a group adds to it.
 */
export function rememberSwitch(
  from: { sessionId: string; vendor: string },
  to: { sessionId: string; vendor: string },
  at: string,
): void {
  if (typeof window === "undefined") return;
  const groups = readSwitches();
  const found = groupOf(groups, from.sessionId);
  const next: SwitchSegment = { ...to, at };
  const updated: SwitchGroup = found
    ? { ...found, segments: [...found.segments, next] }
    : {
        id: from.sessionId,
        segments: [{ ...from, at: "" }, next],
      };
  const rest = groups.filter((group) => group !== found);
  try {
    window.localStorage.setItem(
      SWITCHES_KEY,
      JSON.stringify([...rest, updated]),
    );
  } catch {
    // A full or blocked store only loses the link: each chat still stands alone.
  }
  for (const watcher of watchers) watcher();
}

/** Forget every link: for tests. */
export function resetSwitches(): void {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(SWITCHES_KEY);
  }
  cache = null;
  for (const watcher of watchers) watcher();
}

// ---- the group in the list --------------------------------------------------

/** The session the chat runs on now: the last one it moved to. */
export function activeSegment(group: SwitchGroup): SwitchSegment {
  return group.segments[group.segments.length - 1] as SwitchSegment;
}

/** Each session once, in the order the chat first reached it. */
export function sessionsOf(group: SwitchGroup): SwitchSegment[] {
  const seen = new Set<string>();
  return group.segments.filter((segment) => {
    if (seen.has(segment.sessionId)) return false;
    seen.add(segment.sessionId);
    return true;
  });
}

/**
 * The session that stands for the group in the list: the newest one the list
 * has (a session just started may not be listed yet), or null when none is.
 */
export function standIn(
  group: SwitchGroup,
  listed: ReadonlySet<string>,
): string | null {
  for (let index = group.segments.length - 1; index >= 0; index -= 1) {
    const id = group.segments[index]?.sessionId;
    if (id && listed.has(id)) return id;
  }
  return null;
}

/** The list with each group shown once, by its stand-in. */
export function withoutSwitched(
  threads: readonly AgentThread[],
  groups: readonly SwitchGroup[],
): AgentThread[] {
  if (groups.length === 0) return [...threads];
  const listed = new Set(threads.map((thread) => thread.id));
  const hidden = new Set<string>();
  for (const group of groups) {
    const shown = standIn(group, listed);
    for (const segment of group.segments) {
      if (segment.sessionId !== shown) hidden.add(segment.sessionId);
    }
  }
  return threads.filter((thread) => !hidden.has(thread.id));
}

/** The thread to open for an id that may be an older session of a group. */
export function openedAs(
  groups: readonly SwitchGroup[],
  threads: readonly AgentThread[],
  id: string | null,
): string | null {
  if (!id) return id;
  const group = groupOf(groups, id);
  if (!group) return id;
  return standIn(group, new Set(threads.map((thread) => thread.id))) ?? id;
}

// ---- one chat from every session ---------------------------------------------

function timeOf(at: string | null): number {
  return at ? Date.parse(at) : Number.NaN;
}

/**
 * The sessions' chats as one, in time order, each message marked with its
 * agent. A message with no time stays after the one before it in its own chat.
 * Harbor's lines under a message (learned, stopped) keep pointing at it.
 */
export function mergeDetails(
  parts: readonly { detail: ThreadDetail; vendor: string }[],
  active: { id: string; vendor: string },
): ThreadDetail {
  const lists = parts.map(({ detail, vendor }) =>
    detail.messages.map((message) => ({ ...message, vendor })),
  );
  const heads = lists.map(() => 0);
  const indexes = lists.map((list) => list.map(() => -1));
  const messages: ThreadMessage[] = [];
  for (;;) {
    let pick = -1;
    for (let at = 0; at < lists.length; at += 1) {
      const message = lists[at]?.[heads[at] ?? 0];
      if (!message) continue;
      const time = timeOf(message.at);
      if (Number.isNaN(time)) {
        pick = at;
        break;
      }
      const best = pick < 0 ? undefined : lists[pick]?.[heads[pick] ?? 0];
      if (!best || time < timeOf(best.at)) pick = at;
    }
    if (pick < 0) break;
    const head = heads[pick] ?? 0;
    const message = lists[pick]?.[head];
    if (!message) break;
    (indexes[pick] as number[])[head] = messages.length;
    messages.push(message);
    heads[pick] = head + 1;
  }
  const moved = (part: number, index: number | null): number | null =>
    index === null ? null : (indexes[part]?.[index] ?? null);
  const anyLearned = parts.some(({ detail }) => Array.isArray(detail.learned));
  const edited = parts.flatMap(({ detail }) => detail.edited ?? []);
  return {
    id: active.id,
    vendor: active.vendor,
    source: parts.every(({ detail }) => detail.source === "transcript")
      ? "transcript"
      : "snapshot",
    messages,
    events: parts
      .flatMap(({ detail }) => detail.events)
      .sort((a, b) => timeOf(a.at) - timeOf(b.at)),
    truncated: parts.some(({ detail }) => detail.truncated),
    learned: anyLearned
      ? parts.flatMap(({ detail }, part) =>
          (detail.learned ?? []).map((learning) => ({
            ...learning,
            messageIndex: moved(part, learning.messageIndex),
          })),
        )
      : null,
    blocked: parts.flatMap(({ detail }, part) =>
      (detail.blocked ?? []).map((block) => ({
        ...block,
        messageIndex: moved(part, block.messageIndex),
      })),
    ),
    edited: parts.some(({ detail }) => Array.isArray(detail.edited))
      ? [...new Set(edited)]
      : null,
    usage: mergeUsage(parts, active.id),
    howTos: parts.some(({ detail }) => Array.isArray(detail.howTos))
      ? parts.flatMap(({ detail }, part) =>
          (detail.howTos ?? []).map((howTo) => ({
            ...howTo,
            messageIndex: moved(part, howTo.messageIndex),
          })),
        )
      : null,
    subagents: parts.some(({ detail }) => Array.isArray(detail.subagents))
      ? parts.flatMap(({ detail }, part) =>
          (detail.subagents ?? []).map((agent) => ({
            ...agent,
            messageIndex: moved(part, agent.messageIndex),
          })),
        )
      : null,
  };
}

/**
 * What a switched chat used: every session's tokens and cost added up, and
 * the context of the session open now (the agent being talked to). Null when
 * a session has no usage, so a total is never quietly short.
 */
function mergeUsage(
  parts: readonly { detail: ThreadDetail }[],
  activeId: string,
): ThreadUsage | null {
  const usages: ThreadUsage[] = [];
  for (const { detail } of parts) {
    if (!detail.usage) return null;
    usages.push(detail.usage);
  }
  if (usages.length === 0) return null;
  const add = (pick: (usage: ThreadUsage) => number): number =>
    usages.reduce((total, usage) => total + pick(usage), 0);
  const costs = usages.map((usage) => usage.estimatedCostUsd);
  const active = parts.find(({ detail }) => detail.id === activeId)?.detail;
  return {
    input: add((usage) => usage.input),
    output: add((usage) => usage.output),
    cacheRead: add((usage) => usage.cacheRead),
    cacheWrite: add((usage) => usage.cacheWrite),
    models: [...new Set(usages.flatMap((usage) => usage.models))],
    estimatedCostUsd: costs.some((cost) => cost === null)
      ? null
      : costs.reduce<number>((total, cost) => total + (cost ?? 0), 0),
    pricesAsOf: usages[usages.length - 1]?.pricesAsOf ?? "",
    turns: usages
      .flatMap((usage) => usage.turns)
      .sort((a, b) => timeOf(a.at) - timeOf(b.at)),
    context: active?.usage?.context ?? null,
  };
}

// ---- what the new agent gets -------------------------------------------------

const NEW_START = "Harbor moved this chat to you from ";
const BACK_START = "Harbor moved this chat back to you from ";
/** The last line inside the fence: the person's words follow it. */
const CARRIED_LAST_LINE =
  "That is all Harbor carried. My next message follows this block.";
/** How a switch sent before the fence ended what it carried. */
const LEGACY_PREFACE_END =
  "\n\nThat is all Harbor carried. My next message:\n\n";
const RULES_OPEN = "<carried-rules>";
const RULES_CLOSE = "</carried-rules>";
const LEFT_OUT = /^\((\d+) earlier messages? left out/m;

/** What a switch carries, before the person's words. */
export interface Carried {
  /** The words that go before the person's message: one `<carried_chat>` fence. */
  preface: string;
  /** How many messages it carries. */
  messages: number;
  /** How many older messages were left out to keep it short. */
  leftOut: number;
  /** How many rules it carries. */
  rules: number;
}

/**
 * A message's words without what Harbor put before them (a fork's, a switch's
 * or a combine's carried chats). Any other fenced message is read the same way.
 */
export function ownWords(text: string): string {
  return (
    splitSwitched(text)?.rest ??
    splitForked(text)?.rest ??
    splitCarried(text)?.rest ??
    text
  );
}

/** How the person's first message is marked when the rows after it were cut. */
const FIRST_MARK = " (first message)";

/**
 * The messages as rows, newest kept within `cap` characters. When older ones
 * must go, the person's first message stays at the top: it usually says what
 * the whole chat is for, and the newest part alone often does not.
 */
export function chatRows(
  messages: readonly ThreadMessage[],
  fallbackVendor: string,
  cap: number,
): { body: string; kept: number; leftOut: number } {
  const rows = messages
    .map((message) => ({ message, words: ownWords(message.text).trim() }))
    .filter(({ words }) => words !== "")
    .map(({ message, words }) => ({
      user: message.role === "user",
      speaker:
        message.role === "user"
          ? "Me"
          : agentName(message.vendor ?? fallbackVendor),
      words: capped(words),
    }));
  const rowText = (row: (typeof rows)[number], mark = ""): string =>
    `${row.speaker}${mark}: ${row.words}`;
  const fill = (room: number, from: number): string[] => {
    const kept: string[] = [];
    let size = 0;
    for (let index = rows.length - 1; index >= from; index -= 1) {
      const row = rows[index];
      if (!row) continue;
      const text = rowText(row);
      if (kept.length > 0 && size + text.length + 2 > room) break;
      kept.unshift(text);
      size += text.length + 2;
    }
    return kept;
  };
  let kept = fill(cap, 0);
  let first: string | null = null;
  const firstAt = rows.findIndex((row) => row.user);
  const firstRow = rows[firstAt];
  if (kept.length < rows.length && firstRow) {
    // Keep the first request, and fill what room is left with the newest.
    first = rowText(firstRow, FIRST_MARK);
    kept = fill(Math.max(0, cap - first.length - 2), firstAt + 1);
  }
  const leftOut = rows.length - kept.length - (first === null ? 0 : 1);
  const body = [
    ...(first === null ? [] : [first]),
    ...(leftOut > 0
      ? [
          `(${leftOut} earlier message${leftOut === 1 ? "" : "s"} left out to keep this short.)`,
        ]
      : []),
    ...kept,
  ].join("\n\n");
  return {
    body,
    kept: kept.length + (first === null ? 0 : 1),
    leftOut,
  };
}

/** One rule on one line, cut when long. */
function ruleLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= SWITCH_RULE_CAP
    ? line
    : `${line.slice(0, SWITCH_RULE_CAP - 3)}...`;
}

/**
 * The rules block: what was learned in this chat first, then the folder's;
 * each once. `learnedIn` names where the first ones were learned.
 */
export function rulesBlock(
  learned: readonly string[],
  folder: readonly string[],
  learnedIn = "this chat",
): { block: string; count: number } {
  const seen = new Set<string>();
  const take = (texts: readonly string[]): string[] => {
    const lines: string[] = [];
    for (const text of texts) {
      const line = ruleLine(text);
      const key = line.toLowerCase();
      if (line === "" || seen.has(key) || seen.size >= SWITCH_RULES_MAX) {
        continue;
      }
      seen.add(key);
      lines.push(`- ${line}`);
    }
    return lines;
  };
  const fromChat = take(learned);
  const fromFolder = take(folder);
  if (seen.size === 0) return { block: "", count: 0 };
  return {
    block: [
      RULES_OPEN,
      ...(fromChat.length > 0
        ? [`Harbor learned these in ${learnedIn}:`, ...fromChat]
        : []),
      ...(fromFolder.length > 0
        ? ["Harbor's rules for this folder:", ...fromFolder]
        : []),
      RULES_CLOSE,
    ].join("\n"),
    count: seen.size,
  };
}

/** Room for the chat: the cap, or less when the person's words are long. */
function chatRoom(textLength: number, rules: string): number {
  return Math.max(
    1_000,
    Math.min(SWITCH_CHAT_CAP, SEND_LIMIT - textLength - rules.length - 1_200),
  );
}

/** What Harbor learned in the chat that an agent should still follow. */
export function learnedRules(
  learned: readonly ThreadLearning[] | null | undefined,
  since: string | null = null,
): string[] {
  const after = since ? Date.parse(since) : Number.NaN;
  return (learned ?? [])
    .filter((learning) => learning.status !== "dismissed")
    .filter(
      (learning) =>
        Number.isNaN(after) || Date.parse(learning.createdAt) > after,
    )
    .map((learning) => learning.text);
}

/** Harbor's own rules that reach the project `repoId`, newest first. */
export function folderRules(
  items: readonly KnowledgeItem[],
  repoId: string | null,
): string[] {
  if (!repoId) return [];
  const time = (item: KnowledgeItem): number =>
    item.writtenAt === null ? 0 : Date.parse(item.writtenAt) || 0;
  return items
    .filter(
      (item) =>
        item.source.kind === "harbor" &&
        (item.repoId === repoId || item.repoId === null),
    )
    .sort((a, b) => time(b) - time(a))
    .map((item) => item.text);
}

/**
 * The first message to an agent that was not in this chat: the chat so far
 * as text, the rules, then the person's words. It says plainly that the agent
 * saw none of the tool calls, files or output, so it never assumes it did.
 */
export function switchPreface(input: {
  messages: readonly ThreadMessage[];
  from: string;
  learned: readonly string[];
  folder: readonly string[];
  /** How long the person's words are, so the whole stays under the send limit. */
  textLength: number;
  /** A line of Harbor's own inside the fence, before its last line (a second opinion's ask). */
  note?: string;
}): Carried {
  const rules = rulesBlock(input.learned, input.folder);
  const chat = chatRows(
    input.messages,
    input.from,
    chatRoom(input.textLength + (input.note?.length ?? 0), rules.block),
  );
  const name = agentName(input.from);
  const preface = [
    `${NEW_START}${name}. You were not in it, so this is what Harbor carried: the chat as text${rules.count > 0 ? " and the rules Harbor keeps here" : ""}. You did not see ${name}'s tool calls, files or command output, so check anything you rely on.`,
    "<earlier-chat>",
    chat.body === "" ? "(Nothing was said yet.)" : chat.body,
    "</earlier-chat>",
    ...(rules.block ? [rules.block] : []),
    ...(input.note ? [input.note] : []),
    CARRIED_LAST_LINE,
  ].join("\n\n");
  return {
    preface: carriedFence(preface.replace(/\n\n\n+/g, "\n\n")),
    messages: chat.kept,
    leftOut: chat.leftOut,
    rules: rules.count,
  };
}

/**
 * The first message back to an agent that was in this chat before: what
 * happened while it was away, and what Harbor learned since, then the
 * person's words. Its own chat still has everything from before.
 */
export function awayPreface(input: {
  messages: readonly ThreadMessage[];
  from: string;
  learned: readonly string[];
  textLength: number;
}): Carried {
  const rules = rulesBlock(input.learned, []);
  const chat = chatRows(
    input.messages,
    input.from,
    chatRoom(input.textLength, rules.block),
  );
  const name = agentName(input.from);
  const preface = [
    `${BACK_START}${name}. This is what happened while you were away, as text${rules.count > 0 ? ", and what Harbor learned since" : ""}. You did not see ${name}'s tool calls, files or command output, so check anything you rely on.`,
    "<while-away>",
    chat.body === "" ? "(Nothing was said while you were away.)" : chat.body,
    "</while-away>",
    ...(rules.block ? [rules.block] : []),
    CARRIED_LAST_LINE,
  ].join("\n\n");
  return {
    preface: carriedFence(preface),
    messages: chat.kept,
    leftOut: chat.leftOut,
    rules: rules.count,
  };
}

/** A message a switch sent, split: what it carried, and the person's own words. */
export interface SwitchedMessage {
  /** "new": the agent's first message in this chat; "back": it came back to it. */
  readonly kind: "new" | "back";
  readonly rules: number;
  readonly leftOut: number;
  /** The person's own words after what Harbor carried. */
  readonly rest: string;
}

/**
 * A first message a switch sent, split, or null for any other message. A
 * message cut short before the end of what was carried (a chat read only from
 * Harbor's kept prompts) still counts, with no words of the person's. Reads a
 * fenced message and one sent before the fence.
 */
export function splitSwitched(text: string): SwitchedMessage | null {
  const fenced = splitCarried(text);
  const head = fenced ? fenced.carried : text;
  const kind = head.startsWith(NEW_START)
    ? "new"
    : head.startsWith(BACK_START)
      ? "back"
      : null;
  if (!kind) return null;
  const end = fenced ? -1 : text.indexOf(LEGACY_PREFACE_END);
  const carried = fenced ? fenced.carried : end < 0 ? text : text.slice(0, end);
  const rest = fenced
    ? fenced.rest
    : end < 0
      ? ""
      : text.slice(end + LEGACY_PREFACE_END.length);
  const open = carried.indexOf(RULES_OPEN);
  const close = carried.indexOf(RULES_CLOSE);
  const rules =
    open >= 0 && close > open
      ? carried
          .slice(open, close)
          .split("\n")
          .filter((line) => line.startsWith("- ")).length
      : 0;
  return {
    kind,
    rules,
    leftOut: Number(LEFT_OUT.exec(carried)?.[1] ?? 0),
    rest,
  };
}

function rulesWords(count: number): string {
  return `${count} rule${count === 1 ? "" : "s"}`;
}

/**
 * The quiet divider over a switch, as the chat shows it. It says only what
 * the text carried: the chat (or its newest part) and the rules counted in it.
 */
export function switchLine(switched: SwitchedMessage, vendor: string): string {
  const name = agentName(vendor);
  const rules = switched.rules > 0 ? ` and ${rulesWords(switched.rules)}` : "";
  if (switched.kind === "back") {
    return `Switched back to ${name}. Harbor carried what happened since${rules}.`;
  }
  const chat =
    switched.leftOut > 0 ? "the newest part of the chat" : "the chat";
  return `Switched to ${name}. Harbor carried ${chat}${rules}.`;
}

/** What a switch carried, read back from the message it sent. */
export interface CarriedSummary {
  /** How many messages of the chat went, the pinned first one included. */
  readonly messages: number;
  /** The files the carried text names (paths like `src/cart.ts`), each once. */
  readonly files: readonly string[];
  /** Exactly what Harbor put before the person's words. */
  readonly sent: string;
}

const SPEAKERS = ["Me", ...Object.values(AGENTS).map((agent) => agent.name)];

/** A carried row starts with who said it: "Me: ", "Codex: ", "Me (first message): ". */
function isRow(chunk: string): boolean {
  return SPEAKERS.some(
    (name) =>
      chunk.startsWith(`${name}: `) ||
      chunk.startsWith(`${name}${FIRST_MARK}: `),
  );
}

const FILE_EXTENSIONS =
  "tsx?|jsx?|mjs|cjs|json|mdx?|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|css|scss|html|vue|svelte|ya?ml|toml|sh|sql|prisma|txt|lock|xml|gradle|tf|ini|conf";
/** A file path or name with a code file's extension, not part of a link. */
const FILE_PATH = new RegExp(
  `(?<![\\w/.:@-])((?:[\\w@.-]+/)*[\\w@-][\\w@.-]*\\.(?:${FILE_EXTENSIONS}))(?![\\w/-])`,
  "g",
);

/** The files a text names, each once, in the order they first come. */
export function filesNamed(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(FILE_PATH)) {
    const path = match[1];
    if (path) seen.add(path);
  }
  return [...seen];
}

/**
 * What a switch's first message carried: how many messages, the files they
 * name, and the exact text, or null for any other message.
 */
export function carriedSummary(text: string): CarriedSummary | null {
  const switched = splitSwitched(text);
  if (!switched) return null;
  const sent = text.slice(0, text.length - switched.rest.length).trim();
  const inner = splitCarried(sent)?.carried ?? sent;
  const open = inner.search(/<(earlier-chat|while-away)>/);
  const close = inner.search(/<\/(earlier-chat|while-away)>/);
  const chat = open >= 0 && close > open ? inner.slice(open, close) : "";
  const messages = chat
    .split("\n\n")
    .filter((chunk) => isRow(chunk.trim())).length;
  return { messages, files: filesNamed(inner), sent };
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/**
 * The switch card's line after "Harbor", from the carried text itself:
 * "carried over to Codex: your first message and the last 12 messages, 3 of
 * your rules, 4 files mentioned".
 */
export function carriedLine(
  switched: SwitchedMessage,
  summary: CarriedSummary,
  /** The agent it went to, as the chat names it ("Codex"). */
  name: string,
): string {
  const parts: string[] = [];
  if (switched.kind === "back") {
    parts.push(
      summary.messages === 0
        ? "nothing new was said"
        : `${count(summary.messages, "message")} since it left`,
    );
  } else if (summary.messages === 0) {
    parts.push("nothing was said yet");
  } else if (switched.leftOut > 0) {
    parts.push(
      `your first message and the last ${count(summary.messages - 1, "message")}`,
    );
  } else {
    parts.push(
      summary.messages === 1
        ? "the 1 message"
        : `all ${count(summary.messages, "message")}`,
    );
  }
  if (switched.rules > 0) {
    parts.push(`${switched.rules.toLocaleString("en-US")} of your rules`);
  }
  if (summary.files.length > 0) {
    parts.push(`${count(summary.files.length, "file")} mentioned`);
  }
  const head =
    switched.kind === "back"
      ? `carried back to ${name}`
      : `carried over to ${name}`;
  return `${head}: ${parts.join(", ")}`;
}

/** The line under the box while a switch waits for the next message. */
export function pendingLine(
  carried: Carried,
  vendor: string,
  back: boolean,
): string {
  const name = agentName(vendor);
  const rules = carried.rules > 0 ? ` and ${rulesWords(carried.rules)}` : "";
  if (back) {
    return `Your next message goes back to ${name}'s own chat, with what happened since${rules}.`;
  }
  const chat =
    carried.leftOut > 0 ? "the newest part of this chat" : "this chat";
  return `Your next message starts ${name} here. Harbor carries ${chat}${rules}.`;
}

/**
 * The messages since `vendor`'s session last had the chat: those of the
 * sessions the chat moved to after it left.
 */
export function messagesSince(
  group: SwitchGroup,
  vendor: string,
  messages: readonly ThreadMessage[],
): { messages: ThreadMessage[]; leftAt: string | null } {
  let last = -1;
  group.segments.forEach((segment, index) => {
    if (segment.vendor === vendor) last = index;
  });
  if (last < 0) return { messages: [], leftAt: null };
  const leftAt = group.segments[last + 1]?.at ?? null;
  if (!leftAt) return { messages: [], leftAt: null };
  const from = Date.parse(leftAt);
  return {
    messages: messages.filter(
      (message) =>
        message.vendor !== vendor &&
        (message.at === null || Date.parse(message.at) >= from),
    ),
    leftAt,
  };
}
