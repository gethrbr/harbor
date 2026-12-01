/**
 * `/review`'s loading state: the queue's own rows, drawn empty.
 *
 * The placeholders go inside the real `<ul>`, so the surface, its radius and
 * its dividers do not change when data lands. Each placeholder is `InboxRow`'s
 * collapsed state: the same grid (`review-columns.tsx`) with a bar per column,
 * so the loaded row has the same height.
 *
 * The action rail is absent: the real one shows on hover, so a placeholder
 * would draw a control nobody can see at rest.
 */
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import {
  REVIEW_CELL,
  REVIEW_ROW_GRID,
  REVIEW_ROW_PADDING,
  REVIEW_WIDE_CELL,
} from "./review-columns";

/**
 * Not `REVIEW_PAGE_SIZE` (25). The first page is 25 rows and drawing all of
 * them is ~1,700px of shimmer below the fold; eight fills a screen, which is
 * the part whose stability anyone can see.
 */
const SKELETON_ROWS = 8;

/**
 * Cycled, never randomised - a placeholder that reshuffles while you look at it
 * is worse than a blank box. The claim is a rule body truncated to one line,
 * so it is usually long; From and Space are a name each.
 */
const HEADLINE_WIDTHS = ["w-[86%]", "w-[64%]", "w-[93%]", "w-[72%]"];
const NAME_WIDTHS = ["w-16", "w-20", "w-14", "w-[4.5rem]"];

/** Per-row phase, so the sweep reads as one wave down the queue. */
function rowDelay(index: number): React.CSSProperties {
  return { "--skeleton-delay": `${index * 0.04}s` } as React.CSSProperties;
}

/**
 * `aria-hidden` on the rows: eight rows of bars announced one by one is noise,
 * and the fact worth announcing - that the queue is loading - is the `sr-only`
 * status line the route renders beside them.
 */
export function ReviewRowsSkeleton({
  rows = SKELETON_ROWS,
}: {
  rows?: number;
}) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <li
          key={i}
          aria-hidden
          style={rowDelay(i)}
          className={cn("skeleton-group", REVIEW_ROW_GRID, REVIEW_ROW_PADDING)}
        >
          {/* The selection gutter, reserved on every row as `InboxRow`
              reserves it. */}
          <div className={REVIEW_CELL}>
            <Skeleton className="size-4 rounded-[5px]" />
          </div>
          <div className={REVIEW_CELL}>
            <Skeleton
              className={cn(
                "h-3 rounded-full",
                HEADLINE_WIDTHS[i % HEADLINE_WIDTHS.length],
              )}
            />
          </div>
          {/* The kind badge: its own shape, 20px tall, as the badge is. At
              every width, as the row's is. */}
          <div className={REVIEW_CELL}>
            <Skeleton className="h-5 w-14 rounded-md" />
          </div>
          <div className={cn(REVIEW_CELL, REVIEW_WIDE_CELL)}>
            <Skeleton
              className={cn(
                "h-2.5 rounded-full",
                NAME_WIDTHS[i % NAME_WIDTHS.length],
              )}
            />
          </div>
          <div className={cn(REVIEW_CELL, REVIEW_WIDE_CELL)}>
            <Skeleton
              className={cn(
                "h-2.5 rounded-full",
                NAME_WIDTHS[(i + 2) % NAME_WIDTHS.length],
              )}
            />
          </div>
          <div className={cn(REVIEW_CELL, REVIEW_WIDE_CELL, "justify-end")}>
            <Skeleton className="h-2.5 w-5 rounded-full" />
          </div>
          <div />
        </li>
      ))}
    </>
  );
}
