/**
 * The one frame every page of the app is built from, so each page has the
 * same edges, the same top and the same rows (Roei, 2026-12-07: "no unified
 * UI in terms of paddings ... one big mess"). The Rules page is the model;
 * these are its measures, named once:
 *
 * - The bar names the page and says, in one line, what it holds
 *   (`places.ts`). A page draws no second title and no intro paragraph.
 * - `PageToolbar`: one 44px row for the search, the filters and the page's
 *   one action.
 * - `PageNote`: at most one quiet line of numbers under it.
 * - `PageScroll`: the scrolling body. A list runs edge to edge inside it;
 *   reading content sits in `PageColumn`.
 * - `ListHead`, `LIST_ROW`, `ListGroupHead`: the column names (34px), a row
 *   (44px, one line) and a group's head (44px).
 *
 * Everything starts 32px from the panel's left edge and ends 32px from its
 * right (`PAGE_GUTTER`). Nothing on a page sets its own side padding.
 */
import { cn } from "@/lib/utils";

/** The page's own side padding: 24px from the panel's edge to a card. */
export const PAGE_EDGE = "px-6";

/** The padding inside a card: 16px from its edge to a row's words. */
export const PAGE_GUTTER = "px-4";

/** A card: the one surface a list or a block of content sits in. */
export const PAGE_CARD = "rounded-lg border border-border bg-card";

/** One 44px row under the bar: search, filters, the page's one action. */
export function PageToolbar({
  children,
  className,
  ...rest
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn(
        "flex min-h-8 flex-none flex-wrap items-center gap-2 pt-4",
        PAGE_EDGE,
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/** One quiet line of numbers about what is listed below it. */
export function PageNote({
  children,
  className,
  ...rest
}: React.ComponentProps<"p">): React.ReactElement {
  return (
    <p
      className={cn(
        "flex-none pt-3 text-sm leading-5 text-text-secondary",
        PAGE_EDGE,
        className,
      )}
      {...rest}
    >
      {children}
    </p>
  );
}

/** The page's scrolling body: one card, 24px in, that the list fills. */
export function PageScroll({
  children,
  className,
  ...rest
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col pb-6 pt-4", PAGE_EDGE)}>
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overflow-x-hidden",
          PAGE_CARD,
          className,
        )}
        {...rest}
      >
        {children}
      </div>
    </div>
  );
}

/** Reading content (cards, a report): one column from the left gutter. */
export function PageColumn({
  children,
  className,
  ...rest
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("max-w-[880px] pb-6 pt-5", PAGE_GUTTER, className)}
      {...rest}
    >
      {children}
    </div>
  );
}

/** A list's grid: its columns come from the page (`grid-cols-[...]`). */
export const LIST_GRID = cn("grid items-center gap-4", PAGE_GUTTER);

/**
 * The column names over a list: 34px, quiet, sentence case. Plain names are
 * hidden from screen readers (each row says its own); `sortable` heads hold
 * `SortHead` buttons (`list-sort.tsx`), so they are read and reachable.
 */
export function ListHead({
  cols,
  children,
  className,
  sortable = false,
}: {
  /** The list's `grid-cols-[...]`, the same as its rows'. */
  cols: string;
  children: React.ReactNode;
  className?: string;
  sortable?: boolean;
}): React.ReactElement {
  return (
    <div
      aria-hidden={sortable ? undefined : true}
      role={sortable ? "row" : undefined}
      className={cn(
        LIST_GRID,
        cols,
        "sticky top-0 z-[2] h-8 flex-none border-b border-border bg-card text-xs text-text-tertiary",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** One list row: 44px, one line, a hairline under it. Add `LIST_GRID` and the columns. */
export const LIST_ROW =
  "relative h-10 border-b border-border/60 text-sm text-text-secondary transition-colors duration-fast hover:bg-accent/40";

/** The open row: lit, with an ink edge on its left. */
export const LIST_ROW_OPEN =
  "bg-accent/80 text-text-primary shadow-[inset_2px_0_0_hsl(var(--foreground))]";

/** A row's main words: the row's ink, one line. */
export const LIST_ROW_TITLE = "min-w-0 truncate text-sm text-text-primary";

/** A group's head inside a list: its name, its count, and its actions. */
export function ListGroupHead({
  label,
  count,
  actions,
  as: Tag = "h3",
  className,
}: {
  label: React.ReactNode;
  count?: number;
  actions?: React.ReactNode;
  as?: "h2" | "h3";
  className?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex h-9 items-center gap-2 border-b border-border/70 bg-muted/25 text-xs font-medium text-text-tertiary",
        PAGE_GUTTER,
        className,
      )}
    >
      <Tag className="min-w-0 truncate">{label}</Tag>
      {count !== undefined && (
        <span className="font-normal tabular-nums">
          {count.toLocaleString("en-US")}
        </span>
      )}
      {actions && (
        <div className="ml-auto flex flex-none items-center gap-1">
          {actions}
        </div>
      )}
    </div>
  );
}

/**
 * The row of tabs under the bar: the segments of the page's one list (every
 * rule, or what one agent gets), with the view switch on its right. One rule
 * under the row; the open tab's own 2px rule sits on it.
 */
export function PageTabRow({
  label,
  children,
  trailing,
  className,
}: {
  /** What the tabs choose between, for screen readers. */
  label: string;
  children: React.ReactNode;
  /** The view switch or a quiet control, on the right. */
  trailing?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex flex-none items-end gap-4 border-b border-border",
        PAGE_EDGE,
        className,
      )}
    >
      <nav
        aria-label={label}
        className="-ml-2.5 flex min-w-0 flex-1 items-end gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </nav>
      {trailing && (
        <div className="flex flex-none items-center gap-2 self-center">
          {trailing}
        </div>
      )}
    </div>
  );
}

/** One tab of `PageTabRow`: grey until open, then ink with a rule under it. */
export function pageTabClass(on: boolean): string {
  return cn(
    // The 2px rule sits inside the tab, on the row's own rule. It once hung
    // 1px below the tab (-mb-px), where the row's sideways scroll clipped it,
    // so no page showed which tab was open (2026-12-09).
    "inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 text-xs transition-colors duration-fast ease-apple",
    "rounded-t-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    on
      ? "border-text-primary font-medium text-text-primary"
      : "border-transparent text-text-tertiary hover:text-text-primary",
  );
}

/** A tab's count, a step quieter than its name. */
export const PAGE_TAB_COUNT = "text-xs tabular-nums text-text-tertiary";

/**
 * The page's search box: a real field (an edge and a lighter fill), 320px,
 * at the left of the toolbar.
 */
export const SEARCH_FIELD =
  "flex h-7 w-[260px] flex-none items-center gap-2 rounded-md border border-[hsl(var(--edge))] bg-card px-2 transition-colors focus-within:border-text-tertiary";
