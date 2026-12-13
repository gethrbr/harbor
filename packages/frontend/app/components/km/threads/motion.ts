/**
 * The motion of the Threads page, in one place so the list, the memory card
 * and the page frame move alike. Springs are critically damped (bounce 0):
 * nothing here is thrown, so nothing overshoots. Under reduced motion the
 * page's MotionConfig turns every move into a plain cross-fade.
 */
import type { Transition } from "framer-motion";

/** The selected row's highlight sliding to the next row, and rows reordering. */
export const ROW_SPRING: Transition = {
  type: "spring",
  bounce: 0,
  duration: 0.32,
};

/** The memory panel sliding in and out at the right edge of a narrow window. */
export const PANEL_SPRING: Transition = {
  type: "spring",
  bounce: 0,
  duration: 0.38,
};

/** A quick fade for things that only appear or leave. */
export const FADE: Transition = { duration: 0.16, ease: [0.2, 0.8, 0.2, 1] };
