/**
 * What you did to threads in the list: a name of your own, pinned to the
 * top, or archived out of the way. Kept in localStorage like `seen.ts`: the
 * chats are read from this computer's agents and their files are the agents'
 * own, so Harbor never writes into them; your marks live beside them here.
 *
 * An archived thread comes back on its own when it moves on after you
 * archived it (you or the agent carried it on somewhere else), so archiving
 * never hides new work.
 *
 * A thread can also be marked unread (the dot comes back until you open it
 * again) or deleted from Harbor's list. Deleting only hides it here, for
 * good: the agent's own chat files are never touched.
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";

import {
  type AgentThread,
  filterThreads,
  type ThreadFilter,
  threadTitle,
} from "./model";

export const MARKS_KEY = "harbor.threads.marks";

/** The longest name kept; a longer one is cut there. */
export const NAME_LIMIT = 120;

export interface ThreadMarks {
  /** Thread id to the name you gave it. */
  readonly names: Readonly<Record<string, string>>;
  /** Pinned thread ids, the first pinned first. */
  readonly pinned: readonly string[];
  /** Thread id to when you archived it. */
  readonly archived: Readonly<Record<string, string>>;
  /** Thread ids you marked unread: the dot shows until you open them. */
  readonly unread: readonly string[];
  /** Thread id to when you deleted it from Harbor's list. */
  readonly deleted: Readonly<Record<string, string>>;
  /**
   * Thread id to when a snooze ends. A snoozed thread is done (archived) until
   * then, and comes back marked unread (`wakeSnoozed`). Absent in marks kept
   * before snoozing existed.
   */
  readonly snoozed?: Readonly<Record<string, string>>;
}

export const NO_MARKS: ThreadMarks = {
  names: {},
  pinned: [],
  archived: {},
  unread: [],
  deleted: {},
};

/** Ids kept from a stored list: strings only, each once. */
function idList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string"))]
    : [];
}

/** Id to time, kept from a stored record: only the entries with a real time. */
function stampRecord(value: unknown): Record<string, string> {
  const kept: Record<string, string> = {};
  if (!isRecord(value)) return kept;
  for (const [id, at] of Object.entries(value)) {
    if (typeof at === "string" && !Number.isNaN(Date.parse(at))) kept[id] = at;
  }
  return kept;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The kept marks; none when there are none or they are broken. */
export function parseMarks(raw: string | null): ThreadMarks {
  if (!raw) return NO_MARKS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NO_MARKS;
  }
  if (!isRecord(parsed)) return NO_MARKS;
  const names: Record<string, string> = {};
  if (isRecord(parsed.names)) {
    for (const [id, name] of Object.entries(parsed.names)) {
      if (typeof name === "string" && name.trim() !== "") {
        names[id] = name.trim().slice(0, NAME_LIMIT);
      }
    }
  }
  return {
    names,
    pinned: idList(parsed.pinned),
    archived: stampRecord(parsed.archived),
    unread: idList(parsed.unread),
    deleted: stampRecord(parsed.deleted),
    // Only when kept: marks from before snoozing read as they always did.
    ...(isRecord(parsed.snoozed)
      ? { snoozed: stampRecord(parsed.snoozed) }
      : {}),
  };
}

/** The marks with the thread named `name`; an empty name gives it back its own. */
export function renameThread(
  marks: ThreadMarks,
  id: string,
  name: string,
): ThreadMarks {
  const clean = name.replace(/\s+/g, " ").trim().slice(0, NAME_LIMIT);
  const names = { ...marks.names };
  if (clean === "") delete names[id];
  else names[id] = clean;
  return { ...marks, names };
}

/** Pinned or not. Pinning an archived thread brings it back. */
export function pinThread(
  marks: ThreadMarks,
  id: string,
  pinned: boolean,
): ThreadMarks {
  const rest = marks.pinned.filter((one) => one !== id);
  if (!pinned) return { ...marks, pinned: rest };
  const archived = { ...marks.archived };
  delete archived[id];
  return { ...marks, pinned: [...rest, id], archived };
}

/** Archived (at `now`) or back. Archiving unpins. */
export function archiveThread(
  marks: ThreadMarks,
  id: string,
  archived: boolean,
  now: Date,
): ThreadMarks {
  const kept = { ...marks.archived };
  // Done by hand, or back by hand: either ends a snooze.
  const snoozed = { ...(marks.snoozed ?? {}) };
  delete snoozed[id];
  if (!archived) {
    delete kept[id];
    return { ...marks, archived: kept, snoozed };
  }
  kept[id] = now.toISOString();
  return {
    ...marks,
    pinned: marks.pinned.filter((one) => one !== id),
    archived: kept,
    snoozed,
  };
}

/**
 * Snoozed until `until`: done now (out of the list, unpinned), back on its
 * own then, marked unread. New activity before then brings it back sooner,
 * as it does for any done thread.
 */
export function snoozeThread(
  marks: ThreadMarks,
  id: string,
  until: Date,
  now: Date,
): ThreadMarks {
  const done = archiveThread(marks, id, true, now);
  return {
    ...done,
    snoozed: { ...(done.snoozed ?? {}), [id]: until.toISOString() },
  };
}

/** When the thread's snooze ends, while it is snoozed; else null. */
export function snoozedUntil(id: string, marks: ThreadMarks): Date | null {
  const until = marks.snoozed?.[id];
  return until ? new Date(until) : null;
}

/**
 * The marks with every snooze that has ended woken: out of Done and marked
 * unread. The same marks when none has, so a check writes nothing.
 */
export function wakeSnoozed(marks: ThreadMarks, now: Date): ThreadMarks {
  const ended = Object.entries(marks.snoozed ?? {}).filter(
    ([, until]) => Date.parse(until) <= now.getTime(),
  );
  if (ended.length === 0) return marks;
  const archived = { ...marks.archived };
  const snoozed = { ...(marks.snoozed ?? {}) };
  const unread = [...marks.unread];
  for (const [id] of ended) {
    delete snoozed[id];
    if (archived[id] === undefined) continue;
    delete archived[id];
    if (!unread.includes(id)) unread.push(id);
  }
  return { ...marks, archived, snoozed, unread };
}

/** How often the page checks for snoozes that ended. */
export const WAKE_EVERY_MS = 30_000;

/** True while the thread is archived: it has not moved on since. */
export function isArchived(
  thread: Pick<AgentThread, "id" | "at">,
  marks: ThreadMarks,
): boolean {
  const when = marks.archived[thread.id];
  if (!when) return false;
  const at = Date.parse(thread.at);
  return Number.isNaN(at) || at <= Date.parse(when);
}

/**
 * Marked unread or not. Returns the same marks when nothing changes, so
 * opening a thread that was never marked writes nothing.
 */
export function markUnread(
  marks: ThreadMarks,
  id: string,
  unread: boolean,
): ThreadMarks {
  const has = marks.unread.includes(id);
  if (has === unread) return marks;
  return {
    ...marks,
    unread: unread
      ? [...marks.unread, id]
      : marks.unread.filter((one) => one !== id),
  };
}

export function isMarkedUnread(id: string, marks: ThreadMarks): boolean {
  return marks.unread.includes(id);
}

/**
 * Deleted from Harbor's list (at `now`) or back. Only Harbor's list forgets
 * it: the agent's own chat files stay where they are. Deleting drops its
 * other marks too, so a thread brought back starts plain.
 */
export function deleteThread(
  marks: ThreadMarks,
  id: string,
  deleted: boolean,
  now: Date,
): ThreadMarks {
  const kept = { ...marks.deleted };
  if (!deleted) {
    delete kept[id];
    return { ...marks, deleted: kept };
  }
  kept[id] = now.toISOString();
  const archived = { ...marks.archived };
  delete archived[id];
  return {
    ...marks,
    pinned: marks.pinned.filter((one) => one !== id),
    unread: marks.unread.filter((one) => one !== id),
    archived,
    deleted: kept,
  };
}

export function isDeleted(id: string, marks: ThreadMarks): boolean {
  return marks.deleted[id] !== undefined;
}

export function isPinned(id: string, marks: ThreadMarks): boolean {
  return marks.pinned.includes(id);
}

/** The thread's name: yours when you gave it one, else its first words. */
export function titleOf(thread: AgentThread, marks: ThreadMarks): string {
  return marks.names[thread.id] ?? threadTitle(thread);
}

export interface ArrangedThreads {
  /** The threads to list: pinned first, then newest first. */
  readonly threads: AgentThread[];
  /** How many of the filtered threads are archived. */
  readonly archivedCount: number;
}

/**
 * The threads the list shows. The filter also finds a thread by the name
 * you gave it. Without `showArchived` the archived ones are left out and the
 * pinned ones lead; with it, only the archived ones show.
 */
export function arrangeThreads(
  threads: readonly AgentThread[],
  filter: ThreadFilter,
  marks: ThreadMarks,
  showArchived: boolean,
): ArrangedThreads {
  const words = filter.query.trim().toLowerCase();
  const found = new Set(filterThreads(threads, filter).map((t) => t.id));
  const kept = (
    words === ""
      ? threads.filter((t) => found.has(t.id))
      : filterThreads(threads, { ...filter, query: "" }).filter(
          (t) =>
            found.has(t.id) ||
            (marks.names[t.id] ?? "").toLowerCase().includes(words),
        )
  ).filter((t) => !isDeleted(t.id, marks));
  const archived = kept.filter((t) => isArchived(t, marks));
  if (showArchived) {
    return { threads: archived, archivedCount: archived.length };
  }
  const live = kept.filter((t) => !isArchived(t, marks));
  const pinned = marks.pinned
    .map((id) => live.find((t) => t.id === id))
    .filter((t): t is AgentThread => t !== undefined);
  const rest = live.filter((t) => !marks.pinned.includes(t.id));
  return { threads: [...pinned, ...rest], archivedCount: archived.length };
}

// One store for the page, so the list, the open chat and the keys agree.
let current: ThreadMarks | null = null;
const listeners = new Set<() => void>();

function read(): ThreadMarks {
  if (current) return current;
  if (typeof window === "undefined") return NO_MARKS;
  try {
    current = parseMarks(window.localStorage.getItem(MARKS_KEY));
  } catch {
    current = NO_MARKS;
  }
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another window of the app changed them.
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== MARKS_KEY) return;
    current = parseMarks(event.newValue);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Change the marks, keep them, and tell every reader. */
export function updateMarks(change: (marks: ThreadMarks) => ThreadMarks): void {
  const next = change(read());
  if (next === current) return;
  current = next;
  try {
    window.localStorage.setItem(MARKS_KEY, JSON.stringify(next));
  } catch {
    // A full or blocked storage keeps the marks until the app closes.
  }
  for (const listener of listeners) listener();
}

/**
 * A chat that moved to another agent's session keeps your name and pin: the
 * list shows it under the newest session (`switches.ts`), and both were kept
 * under the one it left.
 */
export function carryMarks(from: string, to: string): void {
  if (from === to) return;
  updateMarks((marks) => {
    const name = marks.names[from];
    const pinnedAt = marks.pinned.indexOf(from);
    if (name === undefined && pinnedAt === -1) return marks;
    const pinned =
      pinnedAt === -1
        ? marks.pinned
        : marks.pinned.flatMap((id) =>
            id === from ? [to] : id === to ? [] : [id],
          );
    return {
      ...marks,
      names: name === undefined ? marks.names : { ...marks.names, [to]: name },
      pinned,
    };
  });
}

/** Forget the store's copy; tests start each case from storage. */
export function resetMarksForTests(): void {
  current = null;
}

export interface ThreadMarkActions {
  marks: ThreadMarks;
  rename: (id: string, name: string) => void;
  pin: (id: string, pinned: boolean) => void;
  archive: (id: string, archived: boolean) => void;
  markUnread: (id: string, unread: boolean) => void;
  remove: (id: string, deleted: boolean) => void;
  /** Done until `until`, then back, unread. */
  snooze: (id: string, until: Date) => void;
}

/** The marks on this computer, and the ways to change them. */
export function useThreadMarks(): ThreadMarkActions {
  const marks = useSyncExternalStore(subscribe, read, () => NO_MARKS);
  const rename = useCallback(
    (id: string, name: string) =>
      updateMarks((was) => renameThread(was, id, name)),
    [],
  );
  const pin = useCallback(
    (id: string, pinned: boolean) =>
      updateMarks((was) => pinThread(was, id, pinned)),
    [],
  );
  const archive = useCallback(
    (id: string, archived: boolean) =>
      updateMarks((was) => archiveThread(was, id, archived, new Date())),
    [],
  );
  const unread = useCallback(
    (id: string, next: boolean) =>
      updateMarks((was) => markUnread(was, id, next)),
    [],
  );
  const remove = useCallback(
    (id: string, deleted: boolean) =>
      updateMarks((was) => deleteThread(was, id, deleted, new Date())),
    [],
  );
  const snooze = useCallback(
    (id: string, until: Date) =>
      updateMarks((was) => snoozeThread(was, id, until, new Date())),
    [],
  );
  // Snoozes that ended come back, now and every half minute.
  useEffect(() => {
    const wake = (): void => updateMarks((was) => wakeSnoozed(was, new Date()));
    wake();
    const timer = window.setInterval(wake, WAKE_EVERY_MS);
    return () => window.clearInterval(timer);
  }, []);
  return { marks, rename, pin, archive, markUnread: unread, remove, snooze };
}
