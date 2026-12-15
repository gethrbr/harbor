/**
 * Runs that ended in a chat you have not been back to: finished or failed.
 * The list puts these chats under "Needs you" (thread-inbox.ts) until you
 * open the chat and move on from it. Kept in localStorage like `seen.ts`, so a
 * run that finished while the app was closed still waits for you.
 *
 * It listens to the same run events as the live answer, on its own, so a run
 * in a chat you are not looking at is still caught. A run you stopped
 * yourself ("Stopped.") is not kept: you were there.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

import { threadsBridge, type ThreadRunEvent } from "./model";

export const ENDS_KEY = "harbor.threads.ends";

/** Chats remembered at most; the oldest ends are dropped past it. */
export const ENDS_LIMIT = 200;

/** How a run ended, and when. */
export interface RunEnd {
  readonly at: string;
  readonly ok: boolean;
  /** It stopped on the agent's usage limit: not a failure, the chat waits to move on. */
  readonly limit?: boolean;
}

/** Thread id to its last unseen run end. */
export type RunEnds = Readonly<Record<string, RunEnd>>;

export const NO_ENDS: RunEnds = {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The kept ends; none when there are none or they are broken. */
export function parseEnds(raw: string | null): RunEnds {
  if (!raw) return NO_ENDS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NO_ENDS;
  }
  if (!isRecord(parsed)) return NO_ENDS;
  const kept: Record<string, RunEnd> = {};
  for (const [id, end] of Object.entries(parsed)) {
    if (!isRecord(end)) continue;
    if (typeof end.at !== "string" || Number.isNaN(Date.parse(end.at))) {
      continue;
    }
    if (typeof end.ok !== "boolean") continue;
    kept[id] = {
      at: end.at,
      ok: end.ok,
      ...(end.limit === true ? { limit: true } : {}),
    };
  }
  return kept;
}

/** The ends with a run in each of `ids` ended at `now`; the oldest go past the limit. */
export function noteEnd(
  ends: RunEnds,
  ids: readonly string[],
  ok: boolean,
  now: Date,
  limit = false,
): RunEnds {
  const next: Record<string, RunEnd> = { ...ends };
  for (const id of ids) {
    next[id] = { at: now.toISOString(), ok, ...(limit ? { limit: true } : {}) };
  }
  const all = Object.keys(next);
  if (all.length > ENDS_LIMIT) {
    all
      .sort(
        (a, b) => Date.parse(next[a]?.at ?? "") - Date.parse(next[b]?.at ?? ""),
      )
      .slice(0, all.length - ENDS_LIMIT)
      .forEach((id) => delete next[id]);
  }
  return next;
}

/** The ends without `id`'s; the same object when it had none. */
export function clearEnd(ends: RunEnds, id: string): RunEnds {
  if (ends[id] === undefined) return ends;
  const next: Record<string, RunEnd> = { ...ends };
  delete next[id];
  return next;
}

// One store for the app, so a run that ends on another page is still kept.
let current: RunEnds | null = null;
const listeners = new Set<() => void>();
let unlisten: (() => void) | null = null;
/** A new chat's run, to the agent's own id once known: the list goes by that one. */
const sessions = new Map<string, string>();

function read(): RunEnds {
  if (current) return current;
  if (typeof window === "undefined") return NO_ENDS;
  try {
    current = parseEnds(window.localStorage.getItem(ENDS_KEY));
  } catch {
    current = NO_ENDS;
  }
  return current;
}

function update(change: (ends: RunEnds) => RunEnds): void {
  const was = read();
  const next = change(was);
  if (next === was) return;
  current = next;
  try {
    window.localStorage.setItem(ENDS_KEY, JSON.stringify(next));
  } catch {
    // A full or blocked storage keeps them until the app closes.
  }
  for (const listener of listeners) listener();
}

/** Keep a run's end, by the chat's id and the agent's own id for it. */
export function onRunEndEvent(event: ThreadRunEvent, now = new Date()): void {
  if (event.kind === "session") {
    sessions.set(event.runId, event.sessionId);
    return;
  }
  if (event.kind !== "done") return;
  const sessionId = sessions.get(event.runId);
  sessions.delete(event.runId);
  if (!event.ok && event.error === "Stopped.") return;
  const ids = sessionId ? [event.threadId, sessionId] : [event.threadId];
  const ranOut = !event.ok && event.limit !== undefined;
  update((ends) => noteEnd(ends, ids, event.ok, now, ranOut));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!unlisten) {
    const listen = threadsBridge()?.onThreadEvent;
    if (listen) unlisten = listen((event) => onRunEndEvent(event));
  }
  // Another window of the app changed them.
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== ENDS_KEY) return;
    current = parseEnds(event.newValue);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Forget the store's copy and its listener; tests start each case from storage. */
export function resetEndsForTests(): void {
  current = null;
  sessions.clear();
  unlisten?.();
  unlisten = null;
}

/** The unseen run ends on this computer. */
export function useRunEnds(): RunEnds {
  return useSyncExternalStore(subscribe, read, () => NO_ENDS);
}

/**
 * Clears the open chat's run end when you move on from it, not as it opens,
 * so its row does not jump out from under you while you read it. A run that
 * ends while you watch is cleared the same way.
 */
export function useClearEndOnLeave(openId: string | null): void {
  const left = useRef<string | null>(null);
  useEffect(() => {
    const was = left.current;
    left.current = openId;
    if (was !== null && was !== openId) update((all) => clearEnd(all, was));
  }, [openId]);
}
