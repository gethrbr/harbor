/**
 * Tokens used per day over the last 7 days, from each agent's own transcript
 * on this computer: `harbor thread <id> --json` carries a chat's usage turn by
 * turn, each with when its prompt was sent.
 *
 * Measured 2026-12-11 on a Mac with 30 chats in the week: one CLI read per
 * chat took 0.18 s median (0.95 s the slowest), 6.8 s one after another and
 * 1.95 s four at a time. So reads run four at a time, and each chat's days
 * are kept on this computer under the chat's last activity: a chat that has
 * not moved since is not read again, and a Home visit reads only what changed.
 *
 * What it counts: every token the model read or wrote (input, output, cache
 * reads and cache writes), as the chat's Memory column adds them. Only the
 * chats Harbor lists (`harbor threads`), and in a very long chat only the
 * newest turns `harbor thread` keeps.
 */
import { useQuery } from "@tanstack/react-query";

import {
  type AgentThread,
  type ThreadsBridge,
  threadsBridge,
  type ThreadUsage,
} from "./threads/model";

export const WEEK_TOKENS_KEY = "harbor.home.week-tokens.v1";
/** Chats read at once: the measured sweet spot before the CLI's start-up cost stops paying. */
export const WEEK_TOKENS_PARALLEL = 4;

interface CachedChat {
  /** The chat's last activity when it was read. */
  readonly at: string;
  /** Tokens by local day, `YYYY-MM-DD`. */
  readonly days: Record<string, number>;
}

type Cache = Record<string, CachedChat>;

export interface WeekTokens {
  /** Tokens by local day, `YYYY-MM-DD`. */
  readonly byDay: Record<string, number>;
  /** Chats with activity in the week. */
  readonly chats: number;
  /** Of them, read from their transcript on this visit (the rest from the cache). */
  readonly read: number;
  /** How long this visit's reads took, in milliseconds. */
  readonly ms: number;
  /** Chats whose usage could not be read. */
  readonly failed: number;
}

/** `YYYY-MM-DD` on this computer's calendar. */
export function localDay(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `${at.getFullYear()}-${month}-${day}`;
}

/** The tokens one chat used, by local day. A turn with no time is left out. */
export function tokensByDay(
  usage: ThreadUsage | null | undefined,
): Record<string, number> {
  const days: Record<string, number> = {};
  if (!usage) return days;
  for (const turn of usage.turns) {
    if (!turn.at) continue;
    const at = new Date(turn.at);
    if (Number.isNaN(at.getTime())) continue;
    const day = localDay(at);
    days[day] =
      (days[day] ?? 0) +
      turn.input +
      turn.output +
      turn.cacheRead +
      turn.cacheWrite;
  }
  return days;
}

function readCache(): Cache {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(WEEK_TOKENS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Cache)
      : {};
  } catch {
    return {};
  }
}

function writeCache(cache: Cache): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WEEK_TOKENS_KEY, JSON.stringify(cache));
  } catch {
    // A full store only costs the next visit a re-read.
  }
}

/** Runs `work` on each item, at most `limit` at once. */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await work(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, lane),
  );
}

/**
 * Tokens by day for `dates` (oldest first), reading only chats active since
 * the first of them and not already read at their current last activity.
 */
export async function readWeekTokens(
  bridge: Required<Pick<ThreadsBridge, "threads" | "thread">>,
  dates: readonly string[],
  clock: () => number = () => performance.now(),
): Promise<WeekTokens> {
  const first = dates[0] ?? "";
  const listed = await bridge.threads();
  if (!listed.ok) throw new Error(listed.error);
  const inWeek = listed.threads.filter(
    (thread: AgentThread) => localDay(new Date(thread.at)) >= first,
  );

  const cache = readCache();
  const fresh: Cache = {};
  const stale: AgentThread[] = [];
  for (const thread of inWeek) {
    const kept = cache[thread.id];
    if (kept && kept.at === thread.at) fresh[thread.id] = kept;
    else stale.push(thread);
  }

  let failed = 0;
  const started = clock();
  await eachLimited(stale, WEEK_TOKENS_PARALLEL, async (thread) => {
    try {
      const reply = await bridge.thread(thread.id);
      if (!reply.ok) {
        failed += 1;
        return;
      }
      fresh[thread.id] = {
        at: thread.at,
        days: tokensByDay(reply.thread.usage),
      };
    } catch {
      failed += 1;
    }
  });
  const ms = clock() - started;
  // Only this week's chats are kept, so the store never grows past a week.
  writeCache(fresh);

  const byDay: Record<string, number> = {};
  for (const date of dates) byDay[date] = 0;
  for (const chat of Object.values(fresh)) {
    for (const [day, tokens] of Object.entries(chat.days)) {
      if (day in byDay) byDay[day] = (byDay[day] ?? 0) + tokens;
    }
  }
  return {
    byDay,
    chats: inWeek.length,
    read: stale.length,
    ms,
    failed,
  };
}

/** Why tokens cannot be counted here, or null when they can. */
export function cannotCountTokens(): string | null {
  const bridge = threadsBridge();
  if (!bridge?.threads || !bridge.thread) {
    return "Tokens are counted in the Harbor app, from the agents' own chats on this computer.";
  }
  return null;
}

/** Tokens by day for the given week; off outside the app. */
export function useWeekTokens(dates: readonly string[]) {
  return useQuery({
    queryKey: ["home", "week-tokens", dates.join(",")],
    queryFn: () => {
      const bridge = threadsBridge();
      const { threads, thread } = bridge ?? {};
      if (!bridge || !threads || !thread) {
        throw new Error("No Harbor app to read the chats.");
      }
      return readWeekTokens(
        {
          threads: () => threads.call(bridge),
          thread: (id: string) => thread.call(bridge, id),
        },
        dates,
      );
    },
    enabled: dates.length > 0 && cannotCountTokens() === null,
    staleTime: 1000 * 60 * 5,
    retry: false,
  });
}
