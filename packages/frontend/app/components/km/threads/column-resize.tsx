/**
 * Threads' side columns can be dragged wider or narrower, within limits: the
 * thread list on the left, the Memory / Changes / Scripts panel on the right.
 * A width the person set is kept (per column, and per tab on the right);
 * double-clicking the edge puts the column back to its own width.
 */
import { useCallback, useRef, useState } from "react";

import { cn } from "@/lib/utils";

const STORE = "harbor.threads.widths";

type Widths = Record<string, number>;

function readWidths(): Widths {
  try {
    const raw = window.localStorage.getItem(STORE);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object") return {};
    const out: Widths = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeWidth(key: string, width: number | null): void {
  try {
    const all = readWidths();
    if (width === null) delete all[key];
    else all[key] = width;
    window.localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    // Not kept: the column still has the width for this visit.
  }
}

export interface ColumnLimits {
  min: number;
  max: number;
}

export const clampWidth = (width: number, { min, max }: ColumnLimits): number =>
  Math.round(Math.min(max, Math.max(min, width)));

export interface ColumnWidth {
  /** The width to draw: the person's, or the column's own. */
  width: number;
  /** True while the edge is being dragged: draw without easing. */
  dragging: boolean;
  setWidth: (width: number) => void;
  setDragging: (dragging: boolean) => void;
  /** Back to the column's own width, and forget the person's. */
  reset: () => void;
}

/**
 * One column's width. `key` names it in storage (`list`, `side:changes`);
 * `fallback` is its own width when the person never set one.
 */
export function useColumnWidth(
  key: string,
  fallback: number,
  limits: ColumnLimits,
): ColumnWidth {
  const [kept, setKept] = useState<Widths>(() =>
    typeof window === "undefined" ? {} : readWidths(),
  );
  const [dragging, setDragging] = useState(false);
  const { min, max } = limits;
  const own = kept[key];
  const width = clampWidth(own ?? fallback, { min, max });
  const setWidth = useCallback(
    (next: number) => {
      const clamped = clampWidth(next, { min, max });
      setKept((all) => ({ ...all, [key]: clamped }));
      writeWidth(key, clamped);
    },
    [key, min, max],
  );
  const reset = useCallback(() => {
    setKept((all) => {
      const next = { ...all };
      delete next[key];
      return next;
    });
    writeWidth(key, null);
  }, [key]);
  return { width, dragging, setWidth, setDragging, reset };
}

/** How far one arrow key moves the edge, and Shift+arrow. */
const STEP = 16;
const BIG_STEP = 64;

/**
 * The draggable edge of a column. `edge` says which side of the column it
 * sits on: dragging a right edge rightwards widens, a left edge leftwards.
 * It is a real separator: focusable, arrow keys move it, Enter resets it.
 */
export function ResizeHandle({
  edge,
  column,
  limits,
  label,
  className,
}: {
  edge: "left" | "right";
  column: ColumnWidth;
  limits: ColumnLimits;
  label: string;
  className?: string;
}): React.ReactElement {
  const start = useRef<{ x: number; width: number } | null>(null);
  const sign = edge === "right" ? 1 : -1;

  const onPointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
  ): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { x: event.clientX, width: column.width };
    column.setDragging(true);
  };
  const onPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
  ): void => {
    const from = start.current;
    if (!from) return;
    column.setWidth(from.width + sign * (event.clientX - from.x));
  };
  const end = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (!start.current) return;
    start.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    column.setDragging(false);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    const step = event.shiftKey ? BIG_STEP : STEP;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const toRight = event.key === "ArrowRight" ? 1 : -1;
      column.setWidth(column.width + toRight * sign * step);
    } else if (event.key === "Enter") {
      event.preventDefault();
      column.reset();
    }
  };

  return (
    // A button, so it is focusable and named: arrows move it, Enter resets.
    <button
      type="button"
      aria-label={`${label}, ${column.width} pixels wide (${limits.min} to ${limits.max}). Arrow keys resize, Enter resets.`}
      title="Drag to resize. Double-click to reset."
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={column.reset}
      onKeyDown={onKeyDown}
      className={cn(
        // A 9px grab area centred on the column's 1px border; the line lights
        // on hover, while dragging and on keyboard focus.
        "group/edge absolute bottom-0 top-0 z-20 w-[9px] cursor-col-resize touch-none bg-transparent p-0 outline-none",
        edge === "right" ? "-right-[5px]" : "-left-[5px]",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute bottom-0 left-1/2 top-0 w-px -translate-x-1/2 bg-transparent transition-colors duration-press group-hover/edge:bg-text-tertiary/60 group-focus-visible/edge:bg-ring",
          column.dragging && "bg-text-tertiary/80",
        )}
      />
    </button>
  );
}
