/**
 * Which threads have something you have not seen: a thread is new to you when
 * its last activity is later than the last time you had it open. Kept in
 * localStorage, one timestamp per thread: the chats are read from this
 * computer's agents, so what you have seen of them belongs to this computer
 * too, and nothing needs a server.
 *
 * A thread you never opened is measured against `since`, the first time this
 * page ran here, so a first visit does not mark years of chats as new.
 */
import { useEffect, useState } from "react";

export const SEEN_KEY = "harbor.threads.seen";

/** Threads remembered at most; the oldest visits are dropped past it. */
export const SEEN_LIMIT = 500;

export interface SeenThreads {
  /** When this page first ran on this computer. */
  readonly since: string;
  /** Thread id to the last activity you saw in it. */
  readonly at: Readonly<Record<string, string>>;
}

interface ThreadStamp {
  readonly id: string;
  readonly at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The kept visits, or a fresh start at `now` when there are none or they are broken. */
export function parseSeen(raw: string | null, now: Date): SeenThreads {
  const fresh: SeenThreads = { since: now.toISOString(), at: {} };
  if (!raw) return fresh;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fresh;
  }
  if (!isRecord(parsed) || typeof parsed.since !== "string") return fresh;
  if (Number.isNaN(Date.parse(parsed.since))) return fresh;
  const at: Record<string, string> = {};
  if (isRecord(parsed.at)) {
    for (const [id, stamp] of Object.entries(parsed.at)) {
      if (typeof stamp === "string" && !Number.isNaN(Date.parse(stamp))) {
        at[id] = stamp;
      }
    }
  }
  return { since: parsed.since, at };
}

/** True when the thread moved on after you last had it open. */
export function hasNewActivity(
  thread: ThreadStamp,
  seen: SeenThreads,
): boolean {
  const last = Date.parse(seen.at[thread.id] ?? seen.since);
  const at = Date.parse(thread.at);
  if (Number.isNaN(at)) return false;
  return at > last;
}

/**
 * The visits with this thread seen up to `at`. Returns the same object when
 * nothing changes, so a caller can skip the write. Never moves a visit back.
 */
export function noteVisit(seen: SeenThreads, thread: ThreadStamp): SeenThreads {
  const known = seen.at[thread.id];
  if (known && Date.parse(known) >= Date.parse(thread.at)) return seen;
  const at: Record<string, string> = { ...seen.at, [thread.id]: thread.at };
  const ids = Object.keys(at);
  if (ids.length > SEEN_LIMIT) {
    ids
      .sort((a, b) => Date.parse(at[a] ?? "") - Date.parse(at[b] ?? ""))
      .slice(0, ids.length - SEEN_LIMIT)
      .forEach((id) => delete at[id]);
  }
  return { since: seen.since, at };
}

function readStore(): SeenThreads {
  const now = new Date();
  if (typeof window === "undefined") return parseSeen(null, now);
  try {
    const kept = parseSeen(window.localStorage.getItem(SEEN_KEY), now);
    // Write the start so the next launch measures from the same moment.
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(kept));
    return kept;
  } catch {
    return parseSeen(null, now);
  }
}

/** Said on the window when chats were marked seen from outside the hook (`markSeen`). */
const SEEN_EVENT = "harbor:threads-seen";

/** Mark these chats seen up to their latest activity: "Mark as read" on many at once. */
export function markSeen(threads: readonly ThreadStamp[]): void {
  if (typeof window === "undefined") return;
  const next = threads.reduce(noteVisit, readStore());
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(next));
  } catch {
    // A full or blocked storage only costs the dot after a restart.
  }
  window.dispatchEvent(new Event(SEEN_EVENT));
}

/**
 * The visits on this computer; the open thread is marked seen up to its
 * latest activity, again each time it moves on while you watch it.
 */
export function useSeenThreads(open: ThreadStamp | null): SeenThreads {
  const [seen, setSeen] = useState<SeenThreads>(readStore);
  const openId = open?.id ?? null;
  const openAt = open?.at ?? null;
  useEffect(() => {
    if (openId === null || openAt === null) return;
    setSeen((current) => {
      const next = noteVisit(current, { id: openId, at: openAt });
      if (next === current) return current;
      try {
        window.localStorage.setItem(SEEN_KEY, JSON.stringify(next));
      } catch {
        // A full or blocked storage only costs the dot after a restart.
      }
      return next;
    });
  }, [openId, openAt]);
  useEffect(() => {
    const reread = (): void => setSeen(readStore());
    window.addEventListener(SEEN_EVENT, reread);
    return () => window.removeEventListener(SEEN_EVENT, reread);
  }, []);
  return seen;
}
