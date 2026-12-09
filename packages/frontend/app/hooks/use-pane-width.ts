/**
 * The width of a detail pane beside a list, which the person drags with the
 * handle on its left edge (`PaneResizeHandle`). Every pane in the app shares
 * one remembered width, so a pane opens as wide as the person last made one;
 * until they drag, every pane opens at `PANE_WIDTH`.
 */
import { useCallback, useEffect, useRef, useState } from "react";

/** The one width every side pane opens at until the person drags it. */
export const PANE_WIDTH = 400;
/** The one key every pane's width is remembered under, on this Mac. */
export const PANE_WIDTH_KEY = "harbor.pane-width";
/** The narrowest a pane gets. */
export const PANE_MIN = 320;
/** The widest a pane gets, as a share of the list and pane together. */
export const PANE_MAX_SHARE = 0.6;
/**
 * The narrowest the list beside an open pane gets. At the app's 900px minimum
 * window a 400px pane left the list too narrow to show a rule's words at all.
 */
export const LIST_MIN = 400;
/** How far one arrow key press moves the handle. */
export const PANE_KEY_STEP = 16;

/**
 * A width kept between the minimum and 60% of the content area, leaving the
 * list at least `LIST_MIN`. An unknown content width (not measured yet) caps
 * nothing but the minimum.
 */
export function clampPaneWidth(width: number, contentWidth: number): number {
  const max =
    contentWidth > 0
      ? Math.max(
          PANE_MIN,
          Math.min(
            Math.floor(contentWidth * PANE_MAX_SHARE),
            Math.floor(contentWidth - LIST_MIN),
          ),
        )
      : Number.POSITIVE_INFINITY;
  return Math.round(Math.min(max, Math.max(PANE_MIN, width)));
}

/** The remembered width, or null when the person never dragged one. */
export function readPaneWidth(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const saved = Number(window.localStorage.getItem(PANE_WIDTH_KEY));
    return Number.isFinite(saved) && saved > 0 ? saved : null;
  } catch {
    // Storage can be off: the pane opens at its default.
    return null;
  }
}

/** Remembers a width, or forgets it (null) so each pane uses its default. */
export function writePaneWidth(width: number | null): void {
  try {
    if (width === null) window.localStorage.removeItem(PANE_WIDTH_KEY);
    else window.localStorage.setItem(PANE_WIDTH_KEY, String(width));
  } catch {
    // Not remembered across launches; the pane still resizes now.
  }
}

export interface PaneWidth {
  /** The pane's width now, in pixels, clamped to the content area. */
  width: number;
  /** The narrowest and widest it can be right now. */
  min: number;
  max: number;
  /** Goes on the grid that holds the list and the pane, to measure it. */
  containerRef: React.RefCallback<HTMLElement>;
  /** The grid's columns: the list, then the pane when it is open. */
  columns: (open: boolean) => React.CSSProperties;
  /** Sets a new width (clamped) and remembers it. */
  resize: (width: number) => void;
  /** Back to this pane's default, forgetting the remembered width. */
  reset: () => void;
}

export function usePaneWidth(defaultWidth: number = PANE_WIDTH): PaneWidth {
  const [saved, setSaved] = useState<number | null>(readPaneWidth);
  const [contentWidth, setContentWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);

  const containerRef = useCallback((node: HTMLElement | null): void => {
    observer.current?.disconnect();
    observer.current = null;
    if (!node) return;
    setContentWidth(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(([entry]) => {
      if (entry) setContentWidth(entry.contentRect.width);
    });
    observer.current.observe(node);
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);

  const width = clampPaneWidth(saved ?? defaultWidth, contentWidth);
  const max = clampPaneWidth(Number.POSITIVE_INFINITY, contentWidth);

  const resize = useCallback(
    (next: number): void => {
      const clamped = clampPaneWidth(next, contentWidth);
      setSaved(clamped);
      writePaneWidth(clamped);
    },
    [contentWidth],
  );
  const reset = useCallback((): void => {
    setSaved(null);
    writePaneWidth(null);
  }, []);
  const columns = useCallback(
    (open: boolean): React.CSSProperties => ({
      gridTemplateColumns: open ? `minmax(0,1fr) ${width}px` : "minmax(0,1fr)",
    }),
    [width],
  );

  return {
    width,
    min: PANE_MIN,
    max: Number.isFinite(max) ? max : width,
    containerRef,
    columns,
    resize,
    reset,
  };
}
