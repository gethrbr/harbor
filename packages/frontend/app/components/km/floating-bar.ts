import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Where a dragged floating bar sits, as an offset from its home: centred,
 * 16px over the bottom of its pane. Home is { x: 0, y: 0 }; up is negative y.
 */
export interface BarOffset {
  x: number;
  y: number;
}

export interface BarRoom {
  /** The pane the bar floats in. */
  paneWidth: number;
  paneHeight: number;
  /** The bar itself. */
  barWidth: number;
  barHeight: number;
}

export const BAR_HOME: BarOffset = { x: 0, y: 0 };

/** The bar's home is this far over the pane's bottom edge. */
export const BAR_BOTTOM_PX = 16;
/** The least gap the bar keeps from any other edge of the pane. */
export const BAR_EDGE_PX = 8;

/**
 * Keeps a dragged bar inside its pane: never past a side, the top, or lower
 * than its home. A pane narrower than the bar pins it to the middle.
 */
export function clampBarOffset(offset: BarOffset, room: BarRoom): BarOffset {
  const side = Math.max(0, (room.paneWidth - room.barWidth) / 2 - BAR_EDGE_PX);
  const up = Math.max(
    0,
    room.paneHeight - room.barHeight - BAR_BOTTOM_PX - BAR_EDGE_PX,
  );
  return {
    x: Math.round(Math.min(side, Math.max(-side, offset.x))),
    y: Math.round(Math.min(0, Math.max(-up, offset.y))),
  };
}

const STORAGE_PREFIX = "harbor.pick-bar.";

/** The offset saved for one page, or home when none is saved or it is bad. */
export function readBarOffset(page: string): BarOffset {
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + page);
    if (!raw) return BAR_HOME;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "x" in parsed &&
      "y" in parsed &&
      typeof parsed.x === "number" &&
      typeof parsed.y === "number" &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y)
    ) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
    // Storage off (a private window) or a hand-edited value: start at home.
  }
  return BAR_HOME;
}

/** Saves the offset for one page; home clears it. */
export function writeBarOffset(page: string, offset: BarOffset): void {
  try {
    if (offset.x === 0 && offset.y === 0) {
      window.localStorage.removeItem(STORAGE_PREFIX + page);
    } else {
      window.localStorage.setItem(
        STORAGE_PREFIX + page,
        JSON.stringify(offset),
      );
    }
  } catch {
    // Storage off: the bar still moves, it just won't be remembered.
  }
}

interface DragStart {
  pointer: number;
  fromX: number;
  fromY: number;
  offset: BarOffset;
}

/** What `useDraggableBar` hands the bar and its grip. */
export interface DraggableBar {
  offset: BarOffset;
  dragging: boolean;
  /** On the bar: measured to keep it inside its pane. */
  barRef: React.RefCallback<HTMLElement>;
  /** On the grip only, so the bar's buttons still click. */
  grip: {
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
    onPointerMove: (event: React.PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: React.PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: React.PointerEvent<HTMLElement>) => void;
    onDoubleClick: () => void;
  };
}

/**
 * A floating bar moved by its grip anywhere in its pane (the bar's offset
 * parent), kept inside it, remembered per page, and sent home by a double
 * click. Pointer events with capture, so a fast drag never drops the bar.
 */
export function useDraggableBar(page: string): DraggableBar {
  // Where the person put it. What shows is this kept inside the pane as it
  // is now, so a pane that is briefly narrow (a side pane sliding open, the
  // bar still labelled) never loses the spot.
  const [wanted, setWanted] = useState<BarOffset>(() => readBarOffset(page));
  const [room, setRoom] = useState<BarRoom | null>(null);
  const [dragging, setDragging] = useState(false);
  const bar = useRef<HTMLElement | null>(null);
  const start = useRef<DragStart | null>(null);
  const offset = room ? clampBarOffset(wanted, room) : wanted;
  const shown = useRef(offset);
  shown.current = offset;

  useEffect(() => {
    setWanted(readBarOffset(page));
  }, [page]);

  const measure = useCallback((): BarRoom | null => {
    const node = bar.current;
    const pane = node?.offsetParent;
    if (!node || !(pane instanceof HTMLElement)) return null;
    return {
      paneWidth: pane.clientWidth,
      paneHeight: pane.clientHeight,
      barWidth: node.offsetWidth,
      barHeight: node.offsetHeight,
    };
  }, []);

  const observer = useRef<ResizeObserver | null>(null);
  const barRef = useCallback(
    (node: HTMLElement | null) => {
      observer.current?.disconnect();
      observer.current = null;
      bar.current = node;
      if (!node) return;
      const fit = (): void => setRoom(measure());
      fit();
      const pane = node.offsetParent;
      if (typeof ResizeObserver === "undefined" || !pane) return;
      const watch = new ResizeObserver(fit);
      watch.observe(pane);
      watch.observe(node);
      observer.current = watch;
    },
    [measure],
  );

  const end = (event: React.PointerEvent<HTMLElement>): void => {
    const was = start.current;
    if (!was || was.pointer !== event.pointerId) return;
    start.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // Remember the spot as it shows, inside the pane.
    setWanted(shown.current);
    writeBarOffset(page, shown.current);
  };

  return {
    offset,
    dragging,
    barRef,
    grip: {
      onPointerDown: (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        start.current = {
          pointer: event.pointerId,
          fromX: event.clientX,
          fromY: event.clientY,
          offset,
        };
        setDragging(true);
      },
      onPointerMove: (event) => {
        const was = start.current;
        if (!was || was.pointer !== event.pointerId) return;
        const next = {
          x: was.offset.x + event.clientX - was.fromX,
          y: was.offset.y + event.clientY - was.fromY,
        };
        const size = measure();
        setWanted(size ? clampBarOffset(next, size) : next);
      },
      onPointerUp: end,
      onPointerCancel: end,
      onDoubleClick: () => {
        setWanted(BAR_HOME);
        writeBarOffset(page, BAR_HOME);
      },
    },
  };
}
