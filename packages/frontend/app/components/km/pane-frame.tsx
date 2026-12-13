/**
 * The one frame every side pane is built from: the pane that opens beside a
 * list when a row is clicked (a rule, a skill, a blocked command, a thing to
 * fix). It is drawn as the Threads side panel is (`threads/panel-frame.tsx`,
 * decided 2026-12-12): flush to the window's right edge and its bottom, full
 * height under the page bar, one hairline on its left, no card, no corners.
 * Its head is the panel's 44px tab row, on the same line as the page's own
 * 44px tab row beside it (`PageTabRow`).
 *
 * Top to bottom a pane is:
 *
 * - `PaneHead`: one 44px row. What the thing is (its id, `PaneBadge`s) on the
 *   left, the close ✕ on the right: the Threads panel's 24px button, 12px
 *   from the edge.
 * - `PaneBody`: the part that scrolls. In it, `PaneTitle` (the thing's own
 *   words), `PaneSummary` (one line about it), `PaneFacts` / `PaneFact` (a
 *   label column and its values) and `PaneSection`s (a small bold heading
 *   over its rows).
 * - `PaneFooter`: the pane's actions, in a bar that stays at the bottom. What
 *   the pane is for on the left, removing on the right. At most one filled
 *   button in a pane; removing is a calm grey `variant="secondary"` button,
 *   never red, and asks first.
 *
 * Everything inside starts 16px from the pane's left edge and ends 16px from
 * its right (`PANE_GUTTER`, the Threads panel's `PANEL_X`). Nothing in a pane sets its own side padding, and
 * nothing in it is wider than the pane: long words and paths wrap.
 */
import { X } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { PANEL_X } from "@/components/km/threads/panel-frame";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";

/** The pane's side padding: 16px, the same for the head, the body and the footer. */
export const PANE_GUTTER = PANEL_X;

/** A footer button: 32px tall, the body's text size. Add it to a `Button`. */
export const PANE_ACTION = "h-7 gap-1.5 px-2.5 text-xs [&_svg]:size-3.5";

/**
 * Radix wraps a ScrollArea's content in a `display: table` box that grows to
 * its widest line, so long paths pushed a pane's text past its edge. Block
 * layout makes the content fit the pane's width.
 */
const FIT_WIDTH = "[&_[data-radix-scroll-area-viewport]>div]:!block";

/** The column beside the list: flush, one hairline on its left; it fills the height, and its body scrolls. */
export function PaneShell({
  label,
  className,
  children,
  ...rest
}: Omit<React.ComponentProps<"aside">, "aria-label"> & {
  /** The pane's accessible name: the words of what it shows. */
  label: string;
}): React.ReactElement {
  return (
    <aside
      aria-label={label}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden border-l border-border bg-background",
        // Opening answers the click: the pane eases in from the right, once.
        "duration-300 ease-apple animate-in fade-in-0 slide-in-from-right-4 motion-reduce:animate-none",
        className,
      )}
      {...rest}
    >
      {children}
    </aside>
  );
}

/** The pane's first row, 44px: what the thing is, then the close button. */
export function PaneHead({
  children,
  actions,
  onClose,
}: {
  /** The leading slot: an id, `PaneBadge`s, a quiet word or two. */
  children?: React.ReactNode;
  /** Small controls before the close button ("Clear"). */
  actions?: React.ReactNode;
  /** Draws the close button. Esc is the page's own key. */
  onClose?: () => void;
}): React.ReactElement {
  return (
    // The Threads panel's head: 44px, a hairline under it, the words on the
    // 16px line and the 24px ✕ 12px from the edge (`threads/side-panel.tsx`).
    <div className="flex h-11 min-w-0 flex-none items-center gap-2 border-b border-border pl-4 pr-3 text-xs text-text-tertiary">
      {children}
      {(actions !== undefined || onClose) && (
        <span className="ml-auto flex flex-none items-center gap-1">
          {actions}
          {onClose && (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close"
              onClick={onClose}
              className={cn(
                "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
                KM_FOCUS,
              )}
            >
              <X />
            </Button>
          )}
        </span>
      )}
    </div>
  );
}

/** What the thing is, as the head's pill: "Rule", "Skill", "Blocked command". */
export function PaneBadge({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <Badge
      variant="outline"
      className="flex-none rounded-full border-[hsl(var(--edge))] px-2 py-px text-xs font-normal text-text-secondary"
    >
      {children}
    </Badge>
  );
}

/** The scrolling part of a pane, between its head and its footer. */
export function PaneBody({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <ScrollArea className={cn("min-h-0 flex-1", FIT_WIDTH)}>
      <div
        className={cn(
          // The words settle a beat after the card, so a new row reads as new.
          "pb-5 pt-3 duration-300 ease-apple animate-in fade-in-0 slide-in-from-bottom-1 motion-reduce:animate-none",
          // Nothing in the body may be wider than the pane: a word or a path
          // with no break would scroll it sideways and cut off its right side.
          "min-w-0 [overflow-wrap:anywhere]",
          PANE_GUTTER,
          className,
        )}
      >
        {children}
      </div>
    </ScrollArea>
  );
}

/** The title's type, for a title that is also a button (the rule's words). */
export const PANE_TITLE =
  "break-words text-sm font-medium leading-[22px] text-text-primary";

/** The thing's own words: the pane's one title. */
export function PaneTitle({
  children,
  mono = false,
  id,
  className,
}: {
  children: React.ReactNode;
  /** A command is set in the code face. */
  mono?: boolean;
  id?: string;
  className?: string;
}): React.ReactElement {
  return (
    <h2
      id={id}
      className={cn(PANE_TITLE, mono && "break-all font-mono", className)}
    >
      {children}
    </h2>
  );
}

/** One or two quiet lines under the title, about the thing. */
export function PaneSummary({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <p
      className={cn(
        "mt-1.5 text-xs leading-relaxed text-text-secondary",
        className,
      )}
    >
      {children}
    </p>
  );
}

/** The facts table: a rule over it, then one `PaneFact` per line. */
export function PaneFacts({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <dl
      className={cn(
        "mt-3.5 grid gap-2 border-t border-border/70 pt-3.5 text-xs",
        className,
      )}
    >
      {children}
    </dl>
  );
}

/** One fact: an 80px label, then its value on one line. */
export function PaneFact({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="grid min-h-5 grid-cols-[80px_minmax(0,1fr)] items-center">
      <dt className="text-text-tertiary">{label}</dt>
      <dd className="m-0 min-w-0 truncate text-text-secondary">{children}</dd>
    </div>
  );
}

/** A part of the body: a rule, a small bold heading, then its rows. */
export function PaneSection({
  title,
  aside,
  children,
  className,
}: {
  title: string;
  /** At the heading's right end: a count, a small control. */
  aside?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <section
      aria-label={title}
      className={cn("mt-4 border-t border-border/70 pt-3", className)}
    >
      {/* The aside sits beside the heading, not inside it, so the heading
          reads as its own words. */}
      <div className="mb-1 flex h-6 items-center">
        <h3 className="text-xs font-medium text-text-tertiary">{title}</h3>
        {aside !== undefined && aside !== null && aside !== false && (
          <span className="ml-auto flex items-center">{aside}</span>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * The pane's actions, fixed at its bottom: what the pane is for on the left,
 * removing (`variant="secondary"`) on the right. Buttons take `PANE_ACTION`.
 */
export function PaneFooter({
  children,
  end,
  above,
}: {
  /** The main actions, from the left. */
  children?: React.ReactNode;
  /** The removing or lesser action, at the right end. */
  end?: React.ReactNode;
  /** A full-width row over the bar: the one thing this item needs. */
  above?: React.ReactNode;
}): React.ReactElement {
  return (
    <footer
      className={cn(
        "grid flex-none gap-2 border-t border-border bg-background py-2",
        PANE_GUTTER,
      )}
    >
      {above}
      <div className="flex min-w-0 items-center gap-1.5">
        {children}
        {end !== undefined && end !== null && (
          <span className="ml-auto flex min-w-0 items-center gap-1.5">
            {end}
          </span>
        )}
      </div>
    </footer>
  );
}
