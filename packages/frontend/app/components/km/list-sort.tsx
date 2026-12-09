/**
 * Sorting a list by its column heads, the same on every page: a press on a
 * head orders by it, a second press turns the order round, a third puts the
 * page's own order back. The order lives in the address
 * (`?sort=name&dir=desc`), so a reload, Back and a shared link keep it.
 */
import { useCallback, useMemo } from "react";

import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { useSearchParams } from "react-router";

import { cn } from "@/lib/utils";

export type SortDir = "asc" | "desc";

/** The list's order: a column and a direction, or the page's own (`col` null). */
export interface ListSort<K extends string> {
  col: K | null;
  dir: SortDir;
}

/** What a row sorts by in one column. Null (unknown) always goes last. */
export type SortKey<T> = (row: T) => string | number | null | undefined;

const SORT_PARAM = "sort";
const DIR_PARAM = "dir";

/** `?sort=col&dir=asc|desc`; the page's own order when absent or not a column of this list. */
export function listSortFrom<K extends string>(
  params: URLSearchParams,
  cols: readonly K[],
): ListSort<K> {
  const col = cols.find((c) => c === params.get(SORT_PARAM)) ?? null;
  const dir: SortDir = params.get(DIR_PARAM) === "desc" ? "desc" : "asc";
  return { col, dir };
}

/**
 * The next order after a press on `col`: by it (in `first`), then the other
 * way round, then the page's own order again.
 */
export function nextListSort<K extends string>(
  current: ListSort<K>,
  col: K,
  first: SortDir,
): ListSort<K> {
  if (current.col !== col) return { col, dir: first };
  if (current.dir === first)
    return { col, dir: first === "asc" ? "desc" : "asc" };
  return { col: null, dir: "asc" };
}

export function withListSort<K extends string>(
  params: URLSearchParams,
  sort: ListSort<K>,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (sort.col === null) {
    next.delete(SORT_PARAM);
    next.delete(DIR_PARAM);
  } else {
    next.set(SORT_PARAM, sort.col);
    next.set(DIR_PARAM, sort.dir);
  }
  return next;
}

const COLLATOR = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});

/**
 * The rows in the list's order. Stable: rows that tie keep the page's own
 * order. Unknown values sit at the end whichever way round.
 */
export function sortRows<T, K extends string>(
  rows: readonly T[],
  sort: ListSort<K>,
  keys: Record<K, SortKey<T>>,
): T[] {
  if (sort.col === null) return [...rows];
  const key = keys[sort.col];
  const sign = sort.dir === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: key(row) }))
    .sort((a, b) => {
      const aNone = a.value === null || a.value === undefined || a.value === "";
      const bNone = b.value === null || b.value === undefined || b.value === "";
      if (aNone || bNone) {
        if (aNone && bNone) return a.index - b.index;
        return aNone ? 1 : -1;
      }
      const order =
        typeof a.value === "number" && typeof b.value === "number"
          ? a.value - b.value
          : COLLATOR.compare(String(a.value), String(b.value));
      return order === 0 ? a.index - b.index : order * sign;
    })
    .map((entry) => entry.row);
}

export interface ListSortControl<K extends string> {
  sort: ListSort<K>;
  /** A press on a head: `first` is the order a first press gives (dates and counts: "desc"). */
  onSort: (col: K, first?: SortDir) => void;
}

/** The list's order from the address, and the press that changes it. */
export function useListSort<K extends string>(
  cols: readonly K[],
): ListSortControl<K> {
  const [params, setParams] = useSearchParams();
  const sort = useMemo(() => listSortFrom(params, cols), [params, cols]);
  const onSort = useCallback(
    (col: K, first: SortDir = "asc") => {
      setParams(
        (prev) =>
          withListSort(
            prev,
            nextListSort(listSortFrom(prev, cols), col, first),
          ),
        {
          replace: true,
          preventScrollReset: true,
        },
      );
    },
    [setParams, cols],
  );
  return { sort, onSort };
}

/**
 * A column's name, as the button that orders the list by it. The arrow shows
 * the order; an idle head shows a faint one on hover.
 */
export function SortHead<K extends string>({
  label,
  col,
  sort,
  onSort,
  first = "asc",
  align = "start",
  className,
}: {
  label: string;
  col: K;
  sort: ListSort<K>;
  onSort: (col: K, first?: SortDir) => void;
  /** The order a first press gives: "desc" for dates and counts, biggest first. */
  first?: SortDir;
  align?: "start" | "end";
  className?: string;
}): React.ReactElement {
  const on = sort.col === col;
  const Arrow = sort.dir === "asc" ? ArrowUp : ArrowDown;
  const backToPage = on && sort.dir !== first;
  return (
    <span
      role="columnheader"
      aria-sort={
        on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"
      }
      className={cn(
        "flex min-w-0",
        align === "end" && "justify-end",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => onSort(col, first)}
        title={
          backToPage
            ? "Back to the list's own order"
            : `Sort by ${label.toLowerCase()}`
        }
        className={cn(
          "group/sort -mx-1 inline-flex h-6 min-w-0 items-center gap-1 rounded px-1 outline-none transition-colors duration-fast hover:text-text-primary focus-visible:ring-2 focus-visible:ring-ring",
          align === "end" && "flex-row-reverse",
          on && "text-text-primary",
        )}
      >
        <span className="truncate">{label}</span>
        {on ? (
          <Arrow aria-hidden className="size-3 flex-none" />
        ) : (
          <ChevronsUpDown
            aria-hidden
            className="size-3 flex-none opacity-0 transition-opacity duration-fast group-hover/sort:opacity-60 group-focus-visible/sort:opacity-60"
          />
        )}
      </button>
    </span>
  );
}
