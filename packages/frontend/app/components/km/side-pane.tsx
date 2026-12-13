/**
 * The one way a side pane opens, on every page: a row is clicked and its pane
 * eases in, in a column beside the list (never over it), at `PANE_WIDTH` or
 * the width the person last dragged a pane to. The list narrows; nothing is
 * dimmed or covered. Esc or the ✕ closes it.
 *
 * - `SidePaneLayout` holds the list and, while a pane is open, its column and
 *   the resize handle on the column's edge.
 * - `SidePane` is one pane: the shared head (`PaneHead`: what it is as a
 *   pill, its state, the ✕) and what the page puts under it (`PaneBody`,
 *   `PaneFooter` from `pane-frame.tsx`). Opening another closes the one
 *   that was open.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { createPortal } from "react-dom";

import { PaneBadge, PaneHead, PaneShell } from "@/components/km/pane-frame";
import { PaneResizeHandle } from "@/components/shared/pane-resize-handle";
import { usePaneWidth } from "@/hooks/use-pane-width";
import { cn } from "@/lib/utils";

interface PaneHost {
  /** Where an open pane is drawn: the column beside the list. */
  readonly slot: HTMLElement | null;
  /**
   * Takes the column for one pane, closing the one that had it. `last` is the
   * pane's own element, kept after it is gone, so it can leave on screen.
   */
  readonly claim: (
    close: () => void,
    last: React.RefObject<HTMLElement | null>,
  ) => () => void;
}

const PaneHostContext = createContext<PaneHost | null>(null);

/** How long a pane takes to come in or go out, in ms (the 300ms `PaneShell` enters on). */
const PANE_MOTION_MS = 300;

/** Where the column stands: no pane, one coming in or shown, one going out. */
type Phase = "closed" | "open" | "closing";

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * The list and, once a row is open, its pane beside it, with the handle on
 * the pane's edge that resizes it. Any `SidePane` under it is drawn in the
 * pane's column, one at a time. `data-pane` is set while one is open, so a
 * list can drop a column (`group-data-[pane]/pane:hidden`).
 *
 * Opening and closing are one motion run both ways: the column grows from
 * nothing to the pane's width (the list narrows) as the pane slides in, and
 * on close the pane slides back out on the exit curve as the column shrinks
 * away. The pane keeps its width throughout, so its words never re-wrap.
 *
 * A page puts everything under its bar in here (its `PageTabRow`, toolbar and
 * note as well as the list), so the pane's column starts right under the page
 * bar and its 44px head sits on the line of the tab row beside it. The last
 * part (the list) fills the height.
 *
 * One under another is one layout: an inner `SidePaneLayout` (a tab's list
 * inside a page that already holds the tab row in its own) draws its parts in
 * the outer one's list column, and its panes in the outer one's pane column.
 */
export function SidePaneLayout(props: {
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const outer = useContext(PaneHostContext);
  if (outer) return <>{props.children}</>;
  return <PaneColumns {...props} />;
}

/** `SidePaneLayout` itself: the list's column, the pane's column and the handle. */
function PaneColumns({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const pane = usePaneWidth();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [phase, setPhase] = useState<Phase>("closed");
  // The column's width is eased only while it opens or closes, never while
  // the handle is dragged.
  const [moving, setMoving] = useState(false);
  // The column is drawn at its width one frame after the pane mounts, so the
  // width change is a transition and not a jump.
  const [wide, setWide] = useState(false);
  const holder = useRef<(() => void) | null>(null);
  // The phase as of the last render, read where a state updater must stay pure.
  const phaseNow = useRef<Phase>("closed");
  phaseNow.current = phase;
  const ghost = useRef<{ node: HTMLElement; timer: number } | null>(null);
  const settle = useRef<number | null>(null);

  const ease = useCallback((): void => {
    if (reducedMotion()) return;
    setMoving(true);
    if (settle.current !== null) window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => setMoving(false), PANE_MOTION_MS);
  }, []);

  const dropGhost = useCallback((): void => {
    if (!ghost.current) return;
    window.clearTimeout(ghost.current.timer);
    ghost.current.node.remove();
    ghost.current = null;
  }, []);

  // Leaving the page drops a closing pane's copy and its timer: a timer left
  // behind would set state after the tree is gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropGhost();
    };
  }, [dropGhost]);

  const claim = useCallback(
    (
      close: () => void,
      last: React.RefObject<HTMLElement | null>,
    ): (() => void) => {
      const previous = holder.current;
      holder.current = close;
      dropGhost();
      if (phaseNow.current === "closed") ease();
      phaseNow.current = "open";
      setPhase("open");
      if (previous && previous !== close) previous();
      return () => {
        if (holder.current !== close) return;
        holder.current = null;
        const leaving = last.current;
        // Wait out this commit: a pane opened in the same click (another
        // row) takes the column, and nothing needs to leave.
        queueMicrotask(() => {
          if (!mounted.current || holder.current !== null) return;
          if (!leaving || !slot || reducedMotion()) {
            setPhase("closed");
            setWide(false);
            return;
          }
          // The pane is gone from React; a still copy of it plays the exit.
          const copy = leaving.cloneNode(true) as HTMLElement;
          copy.setAttribute("aria-hidden", "true");
          copy.setAttribute("inert", "");
          // The copy carries the pane's way in (`animate-in` on the shell and
          // its body); left on, it would play the entrance again and blink.
          for (const node of [copy, ...copy.querySelectorAll(".animate-in")]) {
            node.classList.remove("animate-in");
          }
          slot.appendChild(copy);
          playExit(copy);
          const timer = window.setTimeout(() => {
            copy.remove();
            ghost.current = null;
            setPhase((now) => (now === "closing" ? "closed" : now));
          }, PANE_MOTION_MS);
          ghost.current = { node: copy, timer };
          ease();
          setWide(false);
          setPhase("closing");
        });
      };
    },
    [dropGhost, ease, slot],
  );

  useEffect(() => {
    if (phase !== "open" || wide) return;
    const frame = window.requestAnimationFrame(() => setWide(true));
    return () => window.cancelAnimationFrame(frame);
  }, [phase, wide]);

  useEffect(
    () => () => {
      dropGhost();
      if (settle.current !== null) window.clearTimeout(settle.current);
    },
    [dropGhost],
  );

  const host = useMemo<PaneHost>(() => ({ slot, claim }), [slot, claim]);
  const shown = phase !== "closed";
  const columnWidth =
    phase === "open" && (wide || reducedMotion()) ? pane.width : 0;

  return (
    <PaneHostContext.Provider value={host}>
      <div
        ref={pane.containerRef}
        data-pane={shown ? "" : undefined}
        className={cn(
          "group/pane relative grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)]",
          moving &&
            "transition-[grid-template-columns] duration-300 ease-apple motion-reduce:transition-none",
          moving && phase === "closing" && "ease-apple-in",
          className,
        )}
        style={{
          gridTemplateColumns: shown
            ? `minmax(0,1fr) ${columnWidth}px`
            : "minmax(0,1fr)",
          ["--pane-w" as string]: `${pane.width}px`,
        }}
      >
        {/* The list's side: one column, so a page can put its tabs, toolbar
            and note in here too and the pane stands beside all of them, full
            height under the page bar, as the Threads side panel does. The
            last part (the list) fills what is left. */}
        <div className="flex min-h-0 min-w-0 flex-col [&>*:last-child]:min-h-0 [&>*:last-child]:flex-1">
          {children}
        </div>
        <div
          ref={setSlot}
          className={
            shown
              ? "flex min-h-0 min-w-0 justify-end overflow-hidden"
              : "hidden"
          }
        />
        {phase === "open" && !moving && <PaneResizeHandle pane={pane} />}
      </div>
    </PaneHostContext.Provider>
  );
}

/**
 * The pane's own box in the column: as wide as the pane, never squeezed by
 * the column easing open or shut, its shell filling the height.
 */
const PANE_BOX =
  "flex min-h-0 w-[var(--pane-w)] flex-none flex-col [&>*]:flex-1";

/**
 * The leaving copy's motion: the way in (`PaneShell`: a fade and 16px from
 * the right) run back, on the exit curve, holding its last frame.
 */
function playExit(node: HTMLElement): void {
  if (typeof node.animate !== "function") return;
  const curve = getComputedStyle(document.documentElement)
    .getPropertyValue("--ease-apple-in")
    .trim();
  node.animate(
    [
      { opacity: 1, transform: "translateX(0)" },
      { opacity: 0, transform: "translateX(1rem)" },
    ],
    { duration: PANE_MOTION_MS, easing: curve || "ease-in", fill: "forwards" },
  );
}

/** Keys that belong to a field, a menu or a dialog, not to the pane. */
const KEEPS_ESCAPE =
  "input, textarea, select, [contenteditable=true], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]";

/**
 * The column itself, for a pane that draws its own `PaneShell` and head (the
 * To fix decision card): it takes the one column beside the list, closing the
 * pane that had it, and Esc closes it. `SidePane` is this plus the shared head.
 */
export function SidePaneSlot({
  onClose,
  escape = true,
  children,
}: {
  onClose: () => void;
  /** False while a dialog of its own is open, so Esc closes that first. */
  escape?: boolean;
  /** A `PaneShell` and what is in it. */
  children: React.ReactNode;
}): React.ReactElement | null {
  const host = useContext(PaneHostContext);
  const claim = host?.claim;
  // The pane's element, kept after React lets go of it, for its exit.
  const last = useRef<HTMLElement | null>(null);
  const keep = useCallback((node: HTMLDivElement | null): void => {
    if (node) last.current = node;
  }, []);
  // Pages pass a new `onClose` on every render. The column is held by one
  // `close` for the pane's whole life, which calls the newest `onClose`, so a
  // page that re-renders (a scan landing, a refetch) never makes the pane give
  // the column back and take it again.
  const onCloseNow = useRef(onClose);
  useLayoutEffect(() => {
    onCloseNow.current = onClose;
  });
  const close = useCallback((): void => onCloseNow.current(), []);
  // One pane beside the list at a time: this one takes the column. A layout
  // effect, so giving it back happens before the browser paints the empty
  // column for a frame.
  useLayoutEffect(() => claim?.(close, last), [claim, close]);

  useEffect(() => {
    if (!escape) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof Element && target.closest(KEEPS_ESCAPE)) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [escape, close]);

  // Under a `SidePaneLayout` it is drawn in the column beside the list; on
  // its own (a test) it is drawn where it stands.
  if (!host) return <>{children}</>;
  if (!host.slot) return null;
  return createPortal(
    <div ref={keep} className={PANE_BOX}>
      {children}
    </div>,
    host.slot,
  );
}

export function SidePane({
  label,
  kind,
  status,
  mark,
  actions,
  onClose,
  escape = true,
  children,
}: {
  /** The pane's accessible name: the words of what it shows. */
  label: string;
  /** What it is, as the head's pill: "Rule", "Handoff", "New skill". */
  kind: string;
  /** Its state, beside the pill: "On, in Block", "Picked up". */
  status?: React.ReactNode;
  /** A small mark before the pill: an agent's logo, a tool's mark. */
  mark?: React.ReactNode;
  /** Small controls before the ✕. */
  actions?: React.ReactNode;
  onClose: () => void;
  /** False while a dialog of its own is open, so Esc closes that first. */
  escape?: boolean;
  children: React.ReactNode;
}): React.ReactElement | null {
  return (
    <SidePaneSlot onClose={onClose} escape={escape}>
      <PaneShell label={label}>
        <PaneHead onClose={onClose} actions={actions}>
          {mark}
          <PaneBadge>{kind}</PaneBadge>
          {status !== undefined && (
            <span className="min-w-0 truncate">{status}</span>
          )}
        </PaneHead>
        {children}
      </PaneShell>
    </SidePaneSlot>
  );
}
