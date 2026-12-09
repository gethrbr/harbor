/**
 * How old a rule or note is, from its file: when the file was made
 * (`addedAt`, its birth time, absent where the file system keeps none) and
 * when it last changed (`writtenAt`, its mtime). Harbor's own rules have no
 * file, so they have no age here.
 *
 * Memory and Instructions sort by it (Newest, Oldest) and filter to what has
 * not changed in {@link STALE_DAYS} days, the first step of a cleanup. The
 * CLI says the same: `harbor memory list oldest`, `harbor memory rm older 90d`.
 */
import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";

/** "Not changed in 90 days": the cleanup filter's line. */
export const STALE_DAYS = 90;

const DAY_MS = 86_400_000;

/** The list's orders: as the files list them (the default), or by when they last changed. */
export const SORTS = ["file", "newest", "oldest"] as const;
export type Sort = (typeof SORTS)[number];

export const SORT_LABEL: Record<Sort, string> = {
  file: "As written",
  newest: "Newest",
  oldest: "Oldest",
};

const SORT_PARAM = "sort";
const STALE_PARAM = "old";

/** `?sort=newest`; the files' own order when absent or unknown. */
export function sortFrom(params: URLSearchParams): Sort {
  return SORTS.find((s) => s === params.get(SORT_PARAM)) ?? "file";
}

export function withSort(params: URLSearchParams, sort: Sort): URLSearchParams {
  const next = new URLSearchParams(params);
  // A column's order (`list-sort.tsx`) shares the param; its direction goes with it.
  next.delete("dir");
  if (sort === "file") next.delete(SORT_PARAM);
  else next.set(SORT_PARAM, sort);
  return next;
}

/** `?old=1`: only what has not changed in {@link STALE_DAYS} days. */
export function staleFrom(params: URLSearchParams): boolean {
  return params.get(STALE_PARAM) === "1";
}

export function withStale(
  params: URLSearchParams,
  on: boolean,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (on) next.set(STALE_PARAM, "1");
  else next.delete(STALE_PARAM);
  return next;
}

/** Whole days since `at`, or null when it is unknown. */
export function daysSince(
  at: string | null | undefined,
  now: Date,
): number | null {
  if (!at) return null;
  const then = Date.parse(at);
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.floor((now.getTime() - then) / DAY_MS));
}

/** Not changed in `days` days. Unknown dates (Harbor's rules) never count. */
export function isStale(
  item: Pick<KnowledgeItemView, "writtenAt">,
  now: Date,
  days = STALE_DAYS,
): boolean {
  const age = daysSince(item.writtenAt, now);
  return age !== null && age >= days;
}

/** "today", "yesterday", "5 days ago", "3 weeks ago", "4 months ago", "2 years ago". */
export function agoLabel(at: string, now: Date): string {
  const days = daysSince(at, now) ?? 0;
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  const years = Math.floor(days / 365);
  return years === 1 ? "a year ago" : `${years} years ago`;
}

/** The row's short age: "2d", "3w", "4mo", "1y". Null without a date. */
export function shortAge(at: string | null, now: Date): string | null {
  const days = daysSince(at, now);
  if (days === null) return null;
  if (days === 0) return "today";
  if (days < 14) return `${days}d`;
  if (days < 60) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

/** "Oct 16", or "Oct 16, 2024" for another year. */
export function dateLabel(at: string, now: Date): string {
  const day = new Date(at);
  return day.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(day.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/**
 * The panel's age line: "Added Oct 16 · changed 2 days ago". Only what the
 * scan knows: "Changed 2 days ago" without a birth time, null without either.
 */
export function ageLine(
  item: Pick<KnowledgeItemView, "writtenAt" | "addedAt">,
  now: Date,
): string | null {
  const changed = item.writtenAt ? agoLabel(item.writtenAt, now) : null;
  const added = item.addedAt ? dateLabel(item.addedAt, now) : null;
  if (added && changed) {
    // Made and never changed since: one fact, not two.
    return item.addedAt?.slice(0, 10) === item.writtenAt?.slice(0, 10)
      ? `Added ${added}`
      : `Added ${added} · changed ${changed}`;
  }
  if (changed) return `Changed ${changed}`;
  return added ? `Added ${added}` : null;
}

/**
 * The panel's use line, only when it is measured: "Used 4 times in the last
 * 30 days" or "Not used in the last 30 days". Null when Harbor does not know.
 */
export function useLine(
  item: Pick<KnowledgeItemView, "usedCount">,
): string | null {
  if (item.usedCount === null) return null;
  if (item.usedCount === 0) return "Not used in the last 30 days";
  return `Used ${item.usedCount === 1 ? "once" : `${item.usedCount} times`} in the last 30 days`;
}

/**
 * The rows in `sort` order. Newest and Oldest go by when the file last
 * changed; rows with no date (Harbor's rules) keep their order at the end.
 * Stable, so rows of one file keep their file order.
 */
export function sortRows<T extends Pick<KnowledgeItemView, "writtenAt">>(
  rows: readonly T[],
  sort: Sort,
): T[] {
  if (sort === "file") return [...rows];
  const time = (row: T): number | null => {
    const at = row.writtenAt ? Date.parse(row.writtenAt) : NaN;
    return Number.isFinite(at) ? at : null;
  };
  return rows
    .map((row, index) => ({ row, index, at: time(row) }))
    .sort((a, b) => {
      if (a.at === null || b.at === null) {
        return a.at === b.at ? a.index - b.index : a.at === null ? 1 : -1;
      }
      const diff = sort === "newest" ? b.at - a.at : a.at - b.at;
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map(({ row }) => row);
}
