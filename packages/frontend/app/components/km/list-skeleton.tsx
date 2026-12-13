/**
 * The one loading shape every list page uses: the page's own frame (the
 * toolbar row, the 32px column names on the panel) and 44px rows on
 * the list's own columns, each cell a quiet bar of a believable width. When
 * the data lands, the rows take the bars' places and nothing moves.
 */

import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import { LIST_GRID, LIST_ROW, PAGE_EDGE } from "./page-frame";

/**
 * A skeleton's way in: drawn only once a read has taken 150ms, so a fast
 * read never flashes grey bars.
 */
export const SKELETON_DELAY =
  "animate-in fade-in-0 fill-mode-both delay-150 duration-fast";

/** A skeleton bar: one line of text's height, the muted ink of the page. */
export const SKELETON_BAR = "h-2.5 rounded-sm bg-muted";

/** The first column's widths, row by row: a list's names are never one length. */
const LEAD_WIDTHS = [
  "w-[72%]",
  "w-[54%]",
  "w-[66%]",
  "w-[44%]",
  "w-[80%]",
  "w-[58%]",
  "w-[62%]",
  "w-[48%]",
];
/** The other columns' widths: short values (a place, a count, a date). */
const CELL_WIDTHS = ["w-16", "w-12", "w-20", "w-14", "w-10", "w-[4.5rem]"];

/**
 * How many columns a list's `grid-cols-[a_b_c]` names: its base form, and its
 * `lg:` form when it has one (a wide window shows more columns). Three when
 * the class names none.
 */
export function columnCounts(cols: string): { base: number; wide: number } {
  const count = (raw: string | undefined): number | null =>
    raw === undefined ? null : raw.split("_").length;
  const base = count(/(?:^|\s)grid-cols-\[([^\]]+)\]/.exec(cols)?.[1]) ?? 3;
  const wide = count(/(?:^|\s)lg:grid-cols-\[([^\]]+)\]/.exec(cols)?.[1]);
  return { base, wide: Math.max(base, wide ?? base) };
}

/** A bar's place in the row: the last column (dates, counts) sits right. */
function cellPlace(cell: number, base: number, wide: number): string {
  return cn(
    // Columns only a wide window has are drawn only there.
    cell >= base && "hidden lg:block",
    cell > 0 && cell === base - 1 && "justify-self-end",
    cell > 0 && base !== wide && cell === base - 1 && "lg:justify-self-start",
    cell > 0 && base !== wide && cell === wide - 1 && "lg:justify-self-end",
  );
}

/** Rows of bars on the list's columns, for a page already in its card. */
export function SkeletonRows({
  cols,
  rows = 8,
}: {
  /** The list's `grid-cols-[...]`, the same as its rows'. */
  cols: string;
  rows?: number;
}): React.ReactElement {
  const { base, wide } = columnCounts(cols);
  return (
    <div aria-hidden>
      {Array.from({ length: rows }, (_, row) => (
        <div
          key={row}
          className={cn(
            LIST_GRID,
            cols,
            LIST_ROW,
            "hover:bg-transparent active:bg-transparent",
          )}
        >
          {Array.from({ length: wide }, (_, cell) => (
            <Skeleton
              key={cell}
              className={cn(
                SKELETON_BAR,
                cell === 0
                  ? LEAD_WIDTHS[row % LEAD_WIDTHS.length]
                  : CELL_WIDTHS[(row + cell) % CELL_WIDTHS.length],
                cellPlace(cell, base, wide),
              )}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/** The column names' row (32px), as short quiet bars. */
export function SkeletonHead({ cols }: { cols: string }): React.ReactElement {
  const { base, wide } = columnCounts(cols);
  return (
    <div
      aria-hidden
      className={cn(LIST_GRID, cols, "h-8 border-b border-border")}
    >
      {Array.from({ length: wide }, (_, cell) => (
        <Skeleton
          key={cell}
          className={cn(
            "h-2 rounded-sm bg-muted/60",
            cell === 0 ? "w-16" : "w-10",
            cellPlace(cell, base, wide),
          )}
        />
      ))}
    </div>
  );
}

/**
 * A whole list page while its first read is on the way: the toolbar's
 * search field, the column names and the rows, where the list will be.
 */
export function ListSkeleton({
  what,
  cols = "grid-cols-[minmax(0,1fr)_140px_96px]",
  toolbar = true,
  rows,
}: {
  /** What is being read, for screen readers: "your projects". */
  what: string;
  /** The list's `grid-cols-[...]`, so the bars sit on its columns. */
  cols?: string;
  /** False on a page with no toolbar row. */
  toolbar?: boolean;
  rows?: number;
}): React.ReactElement {
  return (
    <div
      role="status"
      className={cn("flex min-h-0 flex-1 flex-col", SKELETON_DELAY)}
    >
      <span className="sr-only">Reading {what}…</span>
      {toolbar && (
        <div
          aria-hidden
          className={cn(
            "flex h-11 flex-none items-center gap-2 pt-4",
            PAGE_EDGE,
          )}
        >
          <Skeleton className="h-7 w-[260px] rounded-md bg-muted/60" />
          <Skeleton className="h-7 w-20 rounded-md bg-muted/40" />
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col pt-2">
        <div className="min-h-0 flex-1 overflow-hidden px-2">
          <SkeletonHead cols={cols} />
          <SkeletonRows cols={cols} rows={rows} />
        </div>
      </div>
    </div>
  );
}
