/**
 * Swipe a bottom sheet away, the way it came in.
 *
 * Adds pull-down-to-close to `components/ui/sheet.tsx` bottom sheets.
 *
 * The sheet tracks the finger 1:1, with the transform written straight onto
 * the element (no re-render per frame). Let go past a third of its height, or
 * with a downward flick, and it closes from where it was left; otherwise it
 * springs back. The handle needs `touch-none`, or the browser claims the drag
 * as a scroll and sends `pointercancel`.
 */
import { useMemo, useRef } from "react";

/** How far a finger travels before a press counts as a swipe, in CSS px. */
const SWIPE_SLOP = 8;
/** Let go past this share of the sheet's height and it closes. */
const DISMISS_SHARE = 0.3;
/** A downward flick at least this fast (px per ms) closes from any distance. */
const DISMISS_VELOCITY = 0.5;
/** A finger that rested this long (ms) before letting go was not flicking. */
const FLICK_WINDOW = 100;

export interface SwipeHandleProps {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: React.PointerEvent<HTMLElement>) => void;
}

export interface SwipeToDismiss<T extends HTMLElement> {
  /** The surface that travels with the finger: the sheet itself. */
  sheetRef: React.RefObject<T | null>;
  /** Spread on the strip a finger grabs (the grabber and the header). */
  handleProps: SwipeHandleProps;
}

interface Swipe {
  pointerId: number;
  startX: number;
  startY: number;
  /** False until the press has moved past the slop, downward. */
  tracking: boolean;
  lastY: number;
  lastT: number;
  /** Downward speed at the last move, px per ms. */
  velocity: number;
}

export function useSwipeToDismiss<T extends HTMLElement>(
  onDismiss: () => void,
): SwipeToDismiss<T> {
  const sheetRef = useRef<T>(null);
  const swipeRef = useRef<Swipe | null>(null);
  // Read at release, so the handlers below never go stale and never re-bind.
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const handleProps = useMemo((): SwipeHandleProps => {
    const finish = (
      event: React.PointerEvent<HTMLElement>,
      released: boolean,
    ): void => {
      const swipe = swipeRef.current;
      if (!swipe || swipe.pointerId !== event.pointerId) return;
      swipeRef.current = null;
      if (!swipe.tracking) return;

      const sheet = sheetRef.current;
      if (!sheet) return;
      const offset = Math.max(0, event.clientY - swipe.startY);
      const velocity =
        event.timeStamp - swipe.lastT > FLICK_WINDOW ? 0 : swipe.velocity;
      const height = sheet.getBoundingClientRect().height;
      if (
        released &&
        (offset > height * DISMISS_SHARE || velocity > DISMISS_VELOCITY)
      ) {
        onDismissRef.current();
        return;
      }
      // jsdom has no `matchMedia`; a browser always does.
      const reduce =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      sheet.style.transition = reduce
        ? "none"
        : "transform 320ms var(--ease-apple)";
      sheet.style.transform = "";
    };

    return {
      onPointerDown: (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        swipeRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          tracking: false,
          lastY: event.clientY,
          lastT: event.timeStamp,
          velocity: 0,
        };
      },
      onPointerMove: (event) => {
        const swipe = swipeRef.current;
        if (!swipe || swipe.pointerId !== event.pointerId) return;
        const dy = event.clientY - swipe.startY;
        if (!swipe.tracking) {
          const dx = event.clientX - swipe.startX;
          if (Math.hypot(dx, dy) < SWIPE_SLOP) return;
          // Up or sideways is not a dismissal; let the press be a press.
          if (dy <= Math.abs(dx)) {
            swipeRef.current = null;
            return;
          }
          swipe.tracking = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          if (sheetRef.current) sheetRef.current.style.transition = "none";
        }
        const dt = event.timeStamp - swipe.lastT;
        if (dt > 0) swipe.velocity = (event.clientY - swipe.lastY) / dt;
        swipe.lastY = event.clientY;
        swipe.lastT = event.timeStamp;
        if (sheetRef.current) {
          sheetRef.current.style.transform = `translateY(${Math.max(0, dy)}px)`;
        }
      },
      onPointerUp: (event) => finish(event, true),
      onPointerCancel: (event) => finish(event, false),
    };
  }, []);

  return { sheetRef, handleProps };
}
