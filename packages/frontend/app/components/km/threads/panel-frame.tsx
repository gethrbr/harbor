/**
 * The frame every tab of the Threads side panel is built from, so Memory,
 * Changes, Scripts (and any tab after them) share one side padding, one header
 * height, one row height and one type scale:
 *
 * - 16px side padding (`PANEL_X`); text starts on that line in every tab.
 * - A tab's bar on top (`PanelBar`): 40px, its summary on the left, its
 *   actions on the right, a hairline under it.
 * - Sections (`Section`): a 32px head (name and a quiet count) that folds on a
 *   click, a hairline between sections, never a box.
 * - Rows (`ROW`): 32px or taller, 13px text, lit on hover.
 * - Empty and error states (`PanelEmpty`) and one-line notes (`PanelNote`).
 * - One scroller per tab (`PanelScroll`): no gutter, a thin thumb drawn over
 *   the content only while it scrolls, as macOS does.
 *
 * Colour is left to the content: green additions, red deletions and failures,
 * amber for what needs the person. The frame itself is grey.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { ChevronDown, X } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The panel's side padding: every tab's text starts 16px in. */
export const PANEL_X = "px-4";

/**
 * A row's look, in a column padded with `PANEL_X`: 32px, reaching 8px into the
 * padding so its hover fill has room, its text still on the 16px line.
 */
export const ROW =
  "group/row -mx-2 flex min-h-8 items-center gap-2.5 rounded-md px-2 transition-colors duration-press";
export const ROW_HOVER = "hover:bg-sidebar-accent/60";

/** A quiet 24px action in a row or a bar: text, an optional 14px icon, no fill until hover. */
export const PANEL_ACTION = cn(
  "inline-flex h-6 flex-none items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-xs text-text-secondary transition-colors duration-press hover:bg-accent hover:text-text-primary disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:flex-none",
  KM_FOCUS,
);

/** The secondary button of a bar (Push, Pull request): shadcn's outline Button at `xs`. */
export const PANEL_BUTTON = buttonVariants({ variant: "outline", size: "xs" });

/** The one primary action of a tab: shadcn's default Button at `sm`. */
export const PANEL_PRIMARY = buttonVariants({ size: "sm" });

/** A count beside a name: quiet, tabular, never a pill. */
export function Count({
  value,
  className,
}: {
  value: number;
  className?: string;
}): React.ReactElement {
  return (
    <span
      className={cn(
        "flex-none font-normal tabular-nums text-text-tertiary",
        className,
      )}
    >
      {value.toLocaleString("en-US")}
    </span>
  );
}

/**
 * A tab's bar: 40px, a hairline under it. `children` is the summary on the
 * left (it truncates); `actions` sit on the right at one height.
 */
export function PanelBar({
  children,
  actions,
  className,
}: {
  children: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex h-10 flex-none items-center gap-2 border-b border-border text-xs",
        PANEL_X,
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
      {actions && (
        <div className="flex flex-none items-center gap-1">{actions}</div>
      )}
    </div>
  );
}

/**
 * A section: its name and count, folding on a click as Linear's sidebar
 * groups do. Drawn in a column padded with `PANEL_X`; a hairline above every
 * section but the first. The chevron shows on hover or focus, and always
 * while folded.
 */
export function Section({
  title,
  count,
  hint,
  actions,
  defaultOpen = true,
  open: forced,
  children,
}: {
  title: React.ReactNode;
  count?: number;
  /** Quiet words after the name: a folder, a manager. */
  hint?: React.ReactNode;
  /** Controls at the head's right, outside the fold button. */
  actions?: React.ReactNode;
  defaultOpen?: boolean;
  /** Holds it open (a filter is typed) whatever was clicked. */
  open?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  const [picked, setOpen] = useState(defaultOpen);
  const open = forced ?? picked;
  const label = typeof title === "string" ? title : undefined;
  return (
    <section
      aria-label={label}
      className="flex flex-col border-t border-border pt-2 first:border-t-0 first:pt-0"
    >
      <h3 className="-mx-2 flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={cn(
            "group/head flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs font-medium text-text-secondary transition-colors duration-press hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          <span className="min-w-0 truncate">{title}</span>
          {count !== undefined && <Count value={count} />}
          {hint && (
            <span className="min-w-0 truncate font-normal text-text-tertiary">
              {hint}
            </span>
          )}
          <ChevronDown
            aria-hidden
            className={cn(
              "ml-auto size-3.5 flex-none text-text-tertiary opacity-0 transition-[opacity,transform] duration-press group-hover/head:opacity-100 group-focus-visible/head:opacity-100",
              !open && "-rotate-90 opacity-100",
            )}
          />
        </button>
        {actions && (
          <span className="flex flex-none items-center pr-2">{actions}</span>
        )}
      </h3>
      {open && <ul className="flex flex-col pb-2">{children}</ul>}
    </section>
  );
}

/** A plain state in place of a tab's content: what is going on, and what to do. */
export function PanelEmpty({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon?: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className={cn("flex flex-col items-start gap-1 py-6", PANEL_X)}>
      {Icon && (
        <Icon strokeWidth={1.5} className="mb-1.5 size-4 text-text-tertiary" />
      )}
      <p className="text-xs font-medium text-text-primary">{title}</p>
      {children && (
        <p className="max-w-[60ch] text-xs leading-5 text-text-tertiary">
          {children}
        </p>
      )}
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}

/**
 * One line that says something about the tab: quiet grey, or red for a failure
 * (announced, with a way to dismiss it).
 */
export function PanelNote({
  tone = "quiet",
  onDismiss,
  children,
  className,
}: {
  tone?: "quiet" | "danger";
  onDismiss?: () => void;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <p
      role={tone === "danger" ? "alert" : undefined}
      className={cn(
        "flex items-start gap-2 py-1.5 text-xs leading-5",
        tone === "danger" ? "text-status-danger" : "text-text-tertiary",
        PANEL_X,
        className,
      )}
    >
      <span className="min-w-0 flex-1">{children}</span>
      {onDismiss && (
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          className={cn("mt-1 flex-none rounded", KM_FOCUS)}
        >
          <X aria-hidden className="size-3" />
        </button>
      )}
    </p>
  );
}

/** How long the thumb stays after the last scroll, as macOS keeps its own. */
const THUMB_LINGER_MS = 900;
/** The shortest thumb, so a long list still has something to grab. */
const THUMB_MIN = 24;
/** The thumb's gap from the scroller's top and bottom edges. */
const THUMB_INSET = 2;

interface Thumb {
  top: number;
  height: number;
}

/** Where the thumb sits for a scroller, or null when nothing overflows. */
export function thumbFor(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): Thumb | null {
  if (scrollHeight <= clientHeight + 1 || clientHeight <= 0) return null;
  const track = clientHeight - THUMB_INSET * 2;
  const height = Math.max(THUMB_MIN, (track * clientHeight) / scrollHeight);
  const travel = scrollHeight - clientHeight;
  const share = Math.min(1, Math.max(0, scrollTop / travel));
  return { top: THUMB_INSET + share * (track - height), height };
}

/**
 * A tab's one scroller. The native bar is hidden (it drew a permanent gutter
 * under the app's global scrollbar rules) and a 6px thumb floats over the
 * content's right edge while it scrolls, fading out after; it can be dragged.
 * The children are laid out as a column that fills the height, so a sticky
 * footer can sit at the bottom.
 */
export function PanelScroll({
  children,
  className,
  label,
}: {
  children: React.ReactNode;
  className?: string;
  /** Names the region when the tab has no heading of its own. */
  label?: string;
}): React.ReactElement {
  const scroller = useRef<HTMLDivElement>(null);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drag = useRef<{ y: number; top: number } | null>(null);
  const [thumb, setThumb] = useState<Thumb | null>(null);
  const [shown, setShown] = useState(false);

  const measure = useCallback((): void => {
    const node = scroller.current;
    if (!node) return;
    setThumb(thumbFor(node.scrollTop, node.scrollHeight, node.clientHeight));
  }, []);

  const linger = useCallback((): void => {
    if (hide.current) clearTimeout(hide.current);
    hide.current = setTimeout(() => {
      if (!drag.current) setShown(false);
    }, THUMB_LINGER_MS);
  }, []);

  useEffect(
    () => () => {
      if (hide.current) clearTimeout(hide.current);
    },
    [],
  );

  const onScroll = (): void => {
    measure();
    setShown(true);
    linger();
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    const node = scroller.current;
    if (!node) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { y: event.clientY, top: node.scrollTop };
    setShown(true);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const node = scroller.current;
    const from = drag.current;
    if (!node || !from || !thumb) return;
    const track = node.clientHeight - THUMB_INSET * 2 - thumb.height;
    if (track <= 0) return;
    const travel = node.scrollHeight - node.clientHeight;
    node.scrollTop = from.top + ((event.clientY - from.y) * travel) / track;
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    drag.current = null;
    linger();
  };

  return (
    <div className={cn("relative flex min-h-0 flex-1 flex-col", className)}>
      <div
        ref={scroller}
        role={label ? "region" : undefined}
        aria-label={label}
        onScroll={onScroll}
        // Inline, because the app's global `* { scrollbar-width }` rule sits
        // outside the Tailwind layers and beats any class.
        style={{ scrollbarWidth: "none" }}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </div>
      {thumb && (
        <div
          aria-hidden
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerEnter={() => {
            setShown(true);
            if (hide.current) clearTimeout(hide.current);
          }}
          onPointerLeave={() => {
            if (!drag.current) linger();
          }}
          style={{
            height: thumb.height,
            transform: `translateY(${thumb.top}px)`,
          }}
          className={cn(
            "absolute right-0.5 top-0 w-1.5 rounded-full bg-text-tertiary/45 transition-[opacity,background-color] duration-300 hover:bg-text-tertiary/70",
            shown
              ? "opacity-100"
              : "pointer-events-none opacity-0 duration-500",
          )}
        />
      )}
    </div>
  );
}

/** Line widths for skeleton rows, varied so the list reads as text arriving. */
const SKELETON_WIDTHS = [
  "w-3/5",
  "w-2/5",
  "w-1/2",
  "w-2/3",
  "w-1/3",
  "w-[45%]",
];
const SKELETON_FILL = "rounded-full bg-highlight";

/**
 * What a tab draws while it reads: its bar and rows at their real heights, in
 * grey, so nothing moves when the content lands. The words are for screen
 * readers; the pulse stops when the person asks for less motion.
 */
export function PanelSkeleton({
  label,
  rows = 6,
  bar = true,
}: {
  label: string;
  rows?: number;
  bar?: boolean;
}): React.ReactElement {
  return (
    <div
      role="status"
      aria-busy
      // `.skeleton-group` (app.css): shown after 150ms, so a quick read never flashes.
      className="skeleton-group flex flex-col motion-safe:animate-pulse"
    >
      <span className="sr-only">{label}</span>
      {bar && (
        <div
          aria-hidden
          className={cn(
            "flex h-10 flex-none items-center border-b border-border",
            PANEL_X,
          )}
        >
          <span className={cn("h-2 w-24", SKELETON_FILL)} />
        </div>
      )}
      <div aria-hidden className={cn("flex flex-col pt-2", PANEL_X)}>
        {Array.from({ length: rows }, (_, index) => (
          <div key={index} className="flex h-8 items-center gap-2.5">
            <span className={cn(SKELETON_FILL, "size-3.5 flex-none rounded")} />
            <span
              className={cn(
                "h-2",
                SKELETON_FILL,
                SKELETON_WIDTHS[index % SKELETON_WIDTHS.length],
              )}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
