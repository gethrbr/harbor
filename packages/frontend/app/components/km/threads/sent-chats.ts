/**
 * A new chat in the thread list from the moment its first message goes out.
 * Its agent writes the chat's file only once it starts, so the list read it
 * seconds later and the chat seemed lost meanwhile (founder, 12-14). The page
 * draws this stand-in until the list has the real chat.
 */
import { useSyncExternalStore } from "react";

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

/**
 * The id a sent chat's row goes by in the list: the one its agent named it
 * (`listedAs`, or `named` by its draft id while it still answers), else the
 * draft id it went out under.
 */
export function sentChatId(
  sent: SentChat,
  named: ReadonlyMap<string, string>,
): string {
  return sent.listedAs ?? named.get(sent.thread.id) ?? sent.thread.id;
}

/**
 * The draft id each new chat went out under, by the id its agent named it
 * (Codex, Cursor, OpenCode, Antigravity), with the pairs `kept` from before:
 * the key that chat's row keeps in the list. A Claude Code chat runs under its
 * draft id, so its stand-in and the listed chat are one row; keyed by the new
 * id, an Antigravity chat's stand-in faded out as a second row faded in, and
 * the rows under them jumped (Roei, 2026-12-15).
 */
export function draftsByChat(
  sent: readonly SentChat[],
  named: ReadonlyMap<string, string>,
  kept: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const drafts = new Map(kept);
  for (const [draft, chat] of named)
    if (chat !== draft) drafts.set(chat, draft);
  for (const each of sent) {
    if (each.listedAs && each.listedAs !== each.thread.id) {
      drafts.set(each.listedAs, each.thread.id);
    }
  }
  return drafts;
}

/**
 * The chat a page asked to open `id` shows. A draft id whose agent named the
 * chat its own (Codex, Cursor, OpenCode, Antigravity) opens that chat once the
 * list has it: the draft id is the page's alone, so reading it failed with
 * "No thread <draft id>" while the answer streamed below.
 */
export function chatOfDraft(
  id: string | null,
  sent: readonly SentChat[],
  named: ReadonlyMap<string, string>,
  listed: (id: string) => boolean,
): string | null {
  if (!id) return id;
  const found = sent.find((each) => each.thread.id === id);
  const own = found ? sentChatId(found, named) : named.get(id);
  return own && own !== id && listed(own) ? own : id;
}

// Module-level store for in-flight new chats so navigating away from /threads
// (to Home, Memory, Projects, Settings) and back never wipes a running draft's row.
let sentStore: readonly SentChat[] = [];
const sentListeners = new Set<() => void>();

function notifySent(): void {
  for (const listener of sentListeners) listener();
}

function subscribeSent(listener: () => void): () => void {
  sentListeners.add(listener);
  return () => sentListeners.delete(listener);
}

/** The sent new chats still waiting to appear in the real list; survives route unmounts. */
export function useSentChats(): readonly SentChat[] {
  return useSyncExternalStore(
    subscribeSent,
    () => sentStore,
    () => sentStore,
  );
}

export function addSentChat(chat: SentChat): void {
  sentStore = [
    chat,
    ...sentStore.filter((each) => each.thread.id !== chat.thread.id),
  ];
  notifySent();
}

export function dropSentChat(id: string): void {
  const next = sentStore.filter((each) => each.thread.id !== id);
  if (next.length === sentStore.length) return;
  sentStore = next;
  notifySent();
}

export function listSentChatAs(id: string, listedAs: string): void {
  let changed = false;
  sentStore = sentStore.map((each) => {
    if (each.thread.id !== id || each.listedAs === listedAs) return each;
    changed = true;
    return { ...each, listedAs };
  });
  if (changed) notifySent();
}

export function filterSentChats(keep: (sent: SentChat) => boolean): void {
  const next = sentStore.filter(keep);
  if (next.length === sentStore.length) return;
  sentStore = next;
  notifySent();
}

export function hasSentChat(id: string): boolean {
  return sentStore.some((each) => each.thread.id === id);
}

/** Forget every sent stand-in chat: for tests. */
export function resetSentChats(): void {
  if (sentStore.length === 0) return;
  sentStore = [];
  notifySent();
}
