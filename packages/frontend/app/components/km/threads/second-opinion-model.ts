/**
 * A second opinion in Harbor Code: the chat's last question goes to another
 * agent, look only, and its answer shows beside the first one.
 *
 * The question goes to a new chat of the other agent's own, in the same
 * folder, with the chat before it carried as a switch carries it
 * (`switchPreface`: the chat as text, what Harbor learned here and Harbor's
 * rules for the folder) and a line saying it is a second opinion. The desktop
 * app runs it with `lookOnly` (thread-runs.ts): each agent's read-only mode,
 * whatever the box's mode is, and nothing asked in the chat. The other agent
 * never sees the first answer, so the two are its own.
 *
 * The run lives here, outside any view, like the box's runs
 * (`use-thread-run.ts`), and streams through the same thread events. Kept on
 * this computer: the opinions kept in a chat ("Keep in chat"), and the
 * opinions' own chats, which the list leaves out.
 */
import { useSyncExternalStore } from "react";

import {
  agentName,
  type AgentCatalogEntry,
  isWritableAgent,
  threadsBridge,
  type ThreadMessage,
  type ThreadRunEvent,
  type ThreadUsage,
} from "./model";
import { ownWords, switchPreface } from "./switches";
import { addEvent, type LivePart } from "./use-thread-run";

/** Where the opinions kept in a chat, and the opinions' own chats, are kept. */
export const OPINIONS_KEY = "harbor.threads.second-opinions";

/** The line inside what Harbor carried that says what is asked. */
export const OPINION_NOTE =
  "Harbor is asking you for a second opinion on my next message, which another agent has already answered. Answer it in your own words. Look only: read what you need, change no files and run nothing that changes anything.";

/** The agents a second opinion can go to: installed, writable, and not the chat's own. */
export function opinionAgents(
  catalog: readonly AgentCatalogEntry[],
  chatVendor: string,
): AgentCatalogEntry[] {
  return catalog.filter(
    (entry) =>
      entry.installed &&
      isWritableAgent(entry.vendor) &&
      entry.vendor !== chatVendor,
  );
}

/**
 * The agent asked first: Codex for a chat on Claude Code, Claude Code for any
 * other, or the first installed one when that one is not. Null with none.
 */
export function defaultOpinionAgent(
  chatVendor: string,
  installed: readonly string[],
): string | null {
  const first = chatVendor === "claude" ? "codex" : "claude";
  if (installed.includes(first)) return first;
  return installed.find((vendor) => vendor !== chatVendor) ?? null;
}

/**
 * The agent `/second` names ("codex", "Claude Code", "gemini"), from the ones
 * offered; the default for no words; null for words that name none of them.
 */
export function opinionAgentNamed(
  words: string,
  chatVendor: string,
  offered: readonly AgentCatalogEntry[],
): string | null {
  const asked = words.trim().toLowerCase();
  const vendors = offered.map((entry) => entry.vendor);
  if (asked === "") return defaultOpinionAgent(chatVendor, vendors);
  const found = offered.find((entry) => {
    const names = [entry.vendor, entry.name, agentName(entry.vendor)].map(
      (name) => name.toLowerCase(),
    );
    return names.some((name) => name === asked || name.startsWith(asked));
  });
  return found?.vendor ?? null;
}

/** The chat's last question and the reply to it, and what was said before it. */
export interface LastTurn {
  /** The person's own words, without anything Harbor carried before them. */
  question: string;
  /** The messages before the question: what a second opinion carries. */
  before: readonly ThreadMessage[];
  /** The agent's reply to it: the chat's last agent message. */
  reply: ThreadMessage;
}

/** The last agent reply and the question it answered, or null while there is none. */
export function lastTurn(messages: readonly ThreadMessage[]): LastTurn | null {
  let replyAt = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "agent") {
      replyAt = index;
      break;
    }
  }
  const reply = messages[replyAt];
  if (!reply) return null;
  for (let index = replyAt - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const question = ownWords(message.text).trim();
    if (question === "") continue;
    return { question, before: messages.slice(0, index), reply };
  }
  return null;
}

/** What the other agent gets: the chat carried, the second-opinion line, then the question. */
export function opinionText(input: {
  turn: LastTurn;
  /** The chat's agent. */
  from: string;
  learned: readonly string[];
  folder: readonly string[];
}): string {
  const carried = switchPreface({
    messages: input.turn.before,
    from: input.from,
    learned: input.learned,
    folder: input.folder,
    textLength: input.turn.question.length,
    note: OPINION_NOTE,
  });
  return `${carried.preface}\n\n${input.turn.question}`;
}

// ---- what is kept on this computer ------------------------------------------

/** A second opinion kept in a chat, under the reply it answered beside. */
export interface KeptOpinion {
  /** The chat it was asked in. */
  chatId: string;
  /** The reply it sits under (`lineKey` of that reply). */
  replyKey: string;
  vendor: string;
  question: string;
  text: string;
  at: string;
}

interface Kept {
  /** The opinions' own chats, left out of the list. */
  sessions: string[];
  kept: KeptOpinion[];
}

const EMPTY: Kept = { sessions: [], kept: [] };

function isKeptOpinion(value: unknown): value is KeptOpinion {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return ["chatId", "replyKey", "vendor", "question", "text", "at"].every(
    (key) => typeof row[key] === "string",
  );
}

/** What is kept; anything malformed is left out. */
export function readKept(): Kept {
  if (typeof window === "undefined") return EMPTY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(OPINIONS_KEY) ?? "{}");
  } catch {
    return EMPTY;
  }
  if (typeof parsed !== "object" || parsed === null) return EMPTY;
  const { sessions, kept } = parsed as Record<string, unknown>;
  return {
    sessions: Array.isArray(sessions)
      ? sessions.filter((id): id is string => typeof id === "string")
      : [],
    kept: Array.isArray(kept) ? kept.filter(isKeptOpinion) : [],
  };
}

function writeKept(next: Kept): void {
  try {
    window.localStorage.setItem(OPINIONS_KEY, JSON.stringify(next));
  } catch {
    // A full store keeps what it had; the opinion still shows until the page closes.
  }
  keptCache = null;
  changed();
}

let keptCache: { raw: string | null; kept: Kept } | null = null;

function keptSnapshot(): Kept {
  const raw =
    typeof window === "undefined"
      ? null
      : window.localStorage.getItem(OPINIONS_KEY);
  if (keptCache?.raw !== raw) keptCache = { raw, kept: readKept() };
  return keptCache.kept;
}

/** Keep an opinion in its chat. */
export function keepOpinion(opinion: KeptOpinion): void {
  const now = readKept();
  writeKept({ ...now, kept: [...now.kept, opinion] });
}

/** Take a kept opinion out of its chat. */
export function dropKept(opinion: KeptOpinion): void {
  const now = readKept();
  writeKept({
    ...now,
    kept: now.kept.filter(
      (each) => !(each.chatId === opinion.chatId && each.at === opinion.at),
    ),
  });
}

function noteSession(sessionId: string): void {
  const now = readKept();
  if (now.sessions.includes(sessionId)) return;
  writeKept({ ...now, sessions: [...now.sessions, sessionId] });
}

/** The threads without the opinions' own chats. */
export function withoutOpinions<T extends { id: string }>(
  threads: readonly T[],
  sessions: readonly string[],
): T[] {
  if (sessions.length === 0) return [...threads];
  const hidden = new Set(sessions);
  return threads.filter((thread) => !hidden.has(thread.id));
}

// ---- the run ------------------------------------------------------------------

/** One second opinion, asked in a chat under one reply. */
export interface Opinion {
  chatId: string;
  replyKey: string;
  vendor: string;
  /** The model asked; null is the agent's own default. */
  model: string | null;
  question: string;
  /** The id the run goes by: the new chat's page id. */
  pageId: string;
  /** The agent's own id for its chat, once it says. */
  sessionId: string | null;
  runId: string | null;
  parts: LivePart[];
  running: boolean;
  error: string | null;
  sentAt: string;
  /** What it used, read once it ends; null until then, or when it cannot be read. */
  usage: ThreadUsage | null;
}

const opinions = new Map<string, Opinion>();
/**
 * The runs stopped before the app had them (it answers a send only after
 * keeping the folder's state, and a stop before then finds nothing): each is
 * asked to stop again the moment its id comes back.
 */
const stopAsked = new Set<string>();
const watchers = new Set<() => void>();
let version = 0;
let unlisten: (() => void) | null = null;

function changed(): void {
  version += 1;
  for (const watcher of watchers) watcher();
}

function update(chatId: string, next: Partial<Opinion>): void {
  const now = opinions.get(chatId);
  if (!now) return;
  opinions.set(chatId, { ...now, ...next });
  changed();
}

async function readUsage(chatId: string, sessionId: string): Promise<void> {
  const read = threadsBridge()?.thread;
  if (!read) return;
  try {
    const reply = await read(sessionId);
    if (reply.ok && opinions.get(chatId)?.sessionId === sessionId) {
      update(chatId, { usage: reply.thread.usage ?? null });
    }
  } catch {
    // No usage line: the answer itself is what matters.
  }
}

function onEvent(event: ThreadRunEvent): void {
  const entry = [...opinions.values()].find(
    (opinion) => opinion.pageId === event.threadId,
  );
  if (!entry) return;
  if (entry.runId !== null && event.runId !== entry.runId) return;
  const { chatId } = entry;
  if (event.kind === "session") {
    noteSession(event.sessionId);
    update(chatId, { sessionId: event.sessionId });
    return;
  }
  if (event.kind === "done") {
    update(chatId, {
      running: false,
      runId: null,
      error: event.ok
        ? null
        : (event.error ??
          `${agentName(entry.vendor)} stopped without a reply.`),
    });
    const sessionId = opinions.get(chatId)?.sessionId ?? null;
    if (sessionId) void readUsage(chatId, sessionId);
    return;
  }
  if (
    event.kind === "text" ||
    event.kind === "text-delta" ||
    event.kind === "tool"
  ) {
    update(chatId, { parts: addEvent(entry.parts, event) });
  }
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  if (!unlisten) {
    const listen = threadsBridge()?.onThreadEvent;
    if (listen) unlisten = listen(onEvent);
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key === OPINIONS_KEY) watcher();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    watchers.delete(watcher);
    window.removeEventListener("storage", onStorage);
  };
}

/** The opinion asked in a chat, or null. */
export function useOpinion(chatId: string | null): Opinion | null {
  useSyncExternalStore(
    watch,
    () => version,
    () => 0,
  );
  return chatId ? (opinions.get(chatId) ?? null) : null;
}

/** The opinions kept in chats, and the opinions' own chats. */
export function useKeptOpinions(): Kept {
  return useSyncExternalStore(watch, keptSnapshot, () => EMPTY);
}

/**
 * Ask `vendor` for a second opinion in the folder `cwd`: one at a time per
 * chat; a new one replaces the one before (stopping it if it still runs).
 * Answers why it could not start, or null when it did.
 */
export async function askOpinion(input: {
  chatId: string;
  replyKey: string;
  vendor: string;
  /** Null asks the agent's own default model. */
  model: string | null;
  cwd: string;
  question: string;
  text: string;
}): Promise<string | null> {
  const bridge = threadsBridge();
  if (!bridge?.sendToThread) {
    return "Restart Harbor to ask for a second opinion: this window is older than it.";
  }
  // Listening before the run starts, so no event is missed.
  if (!unlisten && bridge.onThreadEvent)
    unlisten = bridge.onThreadEvent(onEvent);
  const before = opinions.get(input.chatId);
  if (before) stopRun(before);
  const pageId = crypto.randomUUID();
  const opinion: Opinion = {
    chatId: input.chatId,
    replyKey: input.replyKey,
    vendor: input.vendor,
    model: input.model,
    question: input.question,
    pageId,
    sessionId: null,
    runId: null,
    parts: [],
    running: true,
    error: null,
    sentAt: new Date().toISOString(),
    usage: null,
  };
  opinions.set(input.chatId, opinion);
  changed();
  let reply: Awaited<ReturnType<NonNullable<typeof bridge.sendToThread>>>;
  try {
    reply = await bridge.sendToThread({
      id: pageId,
      vendor: input.vendor,
      cwd: input.cwd,
      text: input.text,
      mode: "ask",
      model: input.model,
      newChat: true,
      lookOnly: true,
    });
  } catch (err) {
    reply = {
      ok: false,
      error: err instanceof Error ? err.message : "Harbor could not ask.",
    };
  }
  if (stopAsked.delete(pageId) && reply.ok) {
    void bridge.stopThread?.(pageId);
  }
  if (opinions.get(input.chatId)?.pageId !== pageId) return null;
  if (!reply.ok) {
    update(input.chatId, { running: false, error: reply.error });
    return reply.error;
  }
  // The run may have ended before its id came back.
  if (opinions.get(input.chatId)?.running) {
    update(input.chatId, { runId: reply.runId });
  }
  return null;
}

/** Stop an opinion's run, now and again once its id is back when the app has it not yet. */
function stopRun(opinion: Opinion): void {
  if (!opinion.running) return;
  if (opinion.runId === null) stopAsked.add(opinion.pageId);
  void threadsBridge()?.stopThread?.(opinion.pageId);
}

/** Stop the opinion running in a chat. */
export function stopOpinion(chatId: string): void {
  const opinion = opinions.get(chatId);
  if (opinion) stopRun(opinion);
}

/** Close the opinion in a chat (stopping it if it still runs). */
export function closeOpinion(chatId: string): void {
  stopOpinion(chatId);
  if (opinions.delete(chatId)) changed();
}

/** The answer's words so far, its text parts joined. */
export function opinionWords(parts: readonly LivePart[]): string {
  return parts
    .flatMap((part) => (part.kind === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

/** For tests: forget every opinion and stop listening. */
export function resetOpinions(): void {
  opinions.clear();
  stopAsked.clear();
  unlisten?.();
  unlisten = null;
  keptCache = null;
  changed();
}

/** The agent and model a second opinion goes to. */
export interface OpinionChoice {
  vendor: string;
  /** Null is the agent's own default. */
  model: string | null;
}

const CHOICE_KEY = "harbor.threads.opinion-choice";

function readChoices(): Record<string, OpinionChoice> {
  try {
    const raw = localStorage.getItem(CHOICE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, OpinionChoice> = {};
    for (const [from, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const { vendor, model } = value as Record<string, unknown>;
      if (typeof vendor !== "string") continue;
      out[from] = { vendor, model: typeof model === "string" ? model : null };
    }
    return out;
  } catch {
    return {};
  }
}

/** The agent and model last picked for second opinions on chats with `chatVendor`. */
export function readOpinionChoice(chatVendor: string): OpinionChoice | null {
  return readChoices()[chatVendor] ?? null;
}

/** Remember the pick, so the button asks the same agent and model next time. */
export function saveOpinionChoice(
  chatVendor: string,
  choice: OpinionChoice,
): void {
  try {
    localStorage.setItem(
      CHOICE_KEY,
      JSON.stringify({ ...readChoices(), [chatVendor]: choice }),
    );
  } catch {
    // Storage full or blocked: the pick still holds for this window.
  }
}

/** The agent refused the model it was asked to use (its plan or account does not allow it). */
export function refusedModel(error: string): boolean {
  return /model\b.*\b(not supported|not available|not found|does not exist|unknown|invalid|not allowed)|unknown model|invalid model/i.test(
    error,
  );
}
