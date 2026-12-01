/**
 * `/knowledge`'s loading state: the table's own rows, drawn empty.
 *
 * The placeholder is a second `<tbody>`, not a second table. The card, the
 * `<colgroup>`, the column headers and the drop zone do not depend on the
 * read, so they render immediately and are never replaced. Only the rows are
 * unknown, so only the rows are drawn empty.
 *
 * Every measurement below is `KnowledgeListRow`'s (cell padding, the 20px
 * title line box, `align-middle` meta cells), so a row does not change height
 * on arrival.
 */
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import { ADDED_COLUMN, SPACE_COLUMN } from "./knowledge-row";
import { USAGE_COLUMN } from "./usage-cells";

/**
 * How many rows to draw.
 *
 * Deliberately not `KNOWLEDGE_PAGE_SIZE` (50): eight rows fill a screen, and
 * drawing all 50 would be thousands of pixels of shimmer nobody has scrolled to.
 */
const SKELETON_ROWS = 8;

/**
 * Bar widths, cycled rather than randomised - identical bars down a column read
 * as a template and text does not have one width, but a placeholder that
 * reshuffles on re-render is worse than a blank box.
 *
 * One line per row (the real title truncates): long for a rule body, short for
 * a source's name. Percentages because this is the one flexible column.
 */
const TITLE_WIDTHS = ["w-[92%]", "w-[46%]", "w-[84%]", "w-[61%]"];
// From `md` up; below it the badge is its glyph alone (`w-6`).
const KIND_WIDTHS = ["md:w-14", "md:w-16", "md:w-12", "md:w-16"];
const SCOPE_WIDTHS = ["w-20", "w-16", "w-24", "w-14"];
const ADDED_WIDTHS = ["w-6", "w-5", "w-8", "w-6"];
const SERVED_WIDTHS = ["w-6", "w-8", "w-5", "w-8"];
const CITED_WIDTHS = ["w-12", "w-10", "w-4", "w-12"];
const LAST_USED_WIDTHS = ["w-6", "w-8", "w-4", "w-6"];

/** Per-row phase, so the sweep reads as one wave down the list. */
function rowDelay(index: number): React.CSSProperties {
  return { "--skeleton-delay": `${index * 0.04}s` } as React.CSSProperties;
}

/**
 * The placeholder rows, as a `<tbody>` of their own.
 *
 * A table may hold more than one `<tbody>`, which is what keeps the edit in
 * `knowledge.tsx` to a single line: this one renders while the queries are in
 * flight and the real one is simply empty (`list.rows` is `[]` until they
 * resolve).
 *
 * `aria-hidden` on the rows and an `sr-only` status line beside the table:
 * eight rows of bars announced cell by cell is noise, and the fact worth
 * announcing - that the list is loading - is one sentence.
 */
export function KnowledgeRowsSkeleton({
  rows = SKELETON_ROWS,
}: {
  rows?: number;
}) {
  return (
    <tbody aria-hidden className="skeleton-group">
      {Array.from({ length: rows }, (_, i) => (
        <tr
          key={i}
          style={rowDelay(i)}
          // `KnowledgeListRow`'s inset separators, verbatim: the hairline is on
          // the cells and dropped from the gutter cell, so it starts at the
          // content rather than running the full table width.
          className={cn(
            "[&>td]:border-b [&>td]:border-border/60 [&>td:first-child]:border-b-0",
            "[&:last-child>td]:border-b-0",
          )}
        >
          {/* The checkbox gutter, `pl-3 pr-2` round a 24px target inside a
              `w-11` column, and empty: a pulsing box would read as a control
              that does nothing yet. The real box is always drawn and arrives
              with its row. */}
          <td className="py-0 pl-3 pr-2 align-middle" />

          {/* The title, one `text-sm leading-5` line: a 20px line box, which
              is what sets the real row's 44px band. */}
          <td className="max-w-0 py-3 pr-6 align-middle">
            <div className="flex h-5 items-center">
              <Skeleton
                className={cn(
                  "h-3 rounded-full",
                  TITLE_WIDTHS[i % TITLE_WIDTHS.length],
                )}
              />
            </div>
          </td>

          {/* Kind - the badge's height, `h-5` (`kind-badge.tsx`). */}
          <td className="py-3 pr-4 align-middle">
            <Skeleton
              className={cn(
                "h-5 w-6 rounded-full",
                KIND_WIDTHS[i % KIND_WIDTHS.length],
              )}
            />
          </td>

          {/* Where it is filed. Hidden below `md` with the real cell. */}
          <td className={cn(SPACE_COLUMN, "py-3 pr-4 align-middle")}>
            <div className="flex h-5 items-center">
              <Skeleton
                className={cn(
                  "h-2.5 rounded-full",
                  SCOPE_WIDTHS[i % SCOPE_WIDTHS.length],
                )}
              />
            </div>
          </td>

          {/* Added · Served · Cited · Last used. Right-aligned like the
              values they replace, so the column's edge does not move when
              they arrive. */}
          <NumberCell
            width={ADDED_WIDTHS[i % ADDED_WIDTHS.length]}
            column={ADDED_COLUMN}
          />
          <NumberCell width={SERVED_WIDTHS[i % SERVED_WIDTHS.length]} />
          <NumberCell width={CITED_WIDTHS[i % CITED_WIDTHS.length]} />
          <NumberCell width={LAST_USED_WIDTHS[i % LAST_USED_WIDTHS.length]} />

          {/* Empty on purpose, like the checkbox gutter: the row's `⋯` is
              always drawn, but a bar here would pulse as a
              control before there is a row for it to act on. */}
          <td className="py-3 pr-2" />
        </tr>
      ))}
    </tbody>
  );
}

/**
 * `UsageCell`'s geometry, empty - `text-right align-middle text-xs`. Hidden
 * below `md` with it (`USAGE_COLUMN`, or the Added cell's `ADDED_COLUMN`).
 */
function NumberCell({
  width,
  column = USAGE_COLUMN,
}: {
  width: string;
  column?: string;
}) {
  return (
    <td className={cn(column, "py-3 pr-4 align-middle")}>
      <div className="flex h-5 items-center justify-end">
        <Skeleton className={cn("h-2.5 rounded-full", width)} />
      </div>
    </td>
  );
}

/**
 * The pager, empty.
 *
 * It reads `page.total`, so it renders nothing until the queries resolve and
 * then adds a 28px band under the table - small, but it is the last thing on
 * the page and the convention is that every block fed by a read gets a
 * placeholder. The height comes from the `h-7` page-size select, which is what
 * sets the real row's height too.
 */
export function KnowledgePaginationSkeleton() {
  return (
    <div
      aria-hidden
      className="skeleton-group flex items-center justify-between gap-3 px-1"
    >
      <Skeleton className="h-2.5 w-32 rounded-full" />
      <div className="flex items-center gap-3">
        <Skeleton className="h-2.5 w-14 rounded-full" />
        <Skeleton className="h-7 w-[72px] rounded-lg" />
      </div>
    </div>
  );
}
