/**
 * `/review`'s columns: one template for the queue's rows, its conflict rows,
 * its loading rows and the head above them.
 *
 * One template is shared by four components, so no column drifts out of line
 * with the head. Below `lg` the row keeps the box, claim, kind and actions;
 * `REVIEW_WIDE_CELL` hides the rest. The cut is `lg`, not `md`, because the
 * app sidebar arrives at `md` and leaves the claim too little room.
 */
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * `items-start` with every cell a 28px band (`REVIEW_CELL`): an open row's
 * claim wraps over several lines, and its kind, author, Space and actions stay
 * on the first of them instead of centring on the block.
 */
export const REVIEW_ROW_GRID =
  "grid grid-cols-[1rem_minmax(0,1fr)_6rem_3.75rem] items-start gap-x-4 lg:grid-cols-[1rem_minmax(0,1fr)_6rem_7.5rem_7.5rem_2.5rem_3.75rem]";

/** A cell only the wide layout has room for. */
export const REVIEW_WIDE_CELL = "max-lg:hidden";

/** Every cell is at least the 28px band the row's controls set, centred in it. */
export const REVIEW_CELL = "flex min-h-7 min-w-0 items-center";

/** The row's padding; the head carries the same so each label sits over its cell. */
export const REVIEW_ROW_PADDING = "py-2 pl-4 pr-3";

/**
 * The head of the queue, in the place and style of `/knowledge`'s table head:
 * sentence case, 12px, tertiary, and sticky under the floating controls
 * (`--chrome-h`, which the page measures).
 *
 * An inset shadow for the rule under it, not a `border-b`, for the reason
 * `/knowledge`'s `HeadCell` gives: it has to travel with the sticky head.
 */
export function ReviewColumnHeads({
  spaceLabel,
  selectAll,
}: {
  spaceLabel: string;
  /** The page's select-all box, when anything on the page can be selected. */
  selectAll?: ReactNode;
}): React.ReactElement {
  return (
    <div
      className={cn(
        REVIEW_ROW_GRID,
        "sticky top-[calc(var(--app-header-h)+var(--chrome-h,0px))] z-10 items-center bg-card pb-2 pl-4 pr-3 pt-2.5",
        "text-xs font-medium text-text-tertiary",
        "shadow-[inset_0_-1px_0_hsl(var(--border)/0.6)]",
      )}
    >
      <div className="flex size-4 items-center">{selectAll}</div>
      <div>Suggestion</div>
      <div>Kind</div>
      <div className={REVIEW_WIDE_CELL}>From</div>
      <div className={REVIEW_WIDE_CELL}>{spaceLabel}</div>
      <div className={cn(REVIEW_WIDE_CELL, "text-right")}>Added</div>
      <div />
    </div>
  );
}
