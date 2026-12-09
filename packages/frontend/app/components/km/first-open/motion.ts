/**
 * First look's motion, in Apple's two spring words: `response` (seconds to
 * reach the target) and damping (1 is no overshoot). framer-motion's
 * `visualDuration` and `bounce` are the same pair (bounce = 1 - damping).
 *
 * Everything is critically damped but the tick, which has a tiny overshoot.
 * Nothing loops after a step settles. Under reduced motion every move is a
 * 160 ms crossfade.
 */
import type { Transition, Variants } from "framer-motion";

/** A spring by Apple's response and damping ratio. */
export function spring(response: number, damping = 1): Transition {
  return {
    type: "spring",
    visualDuration: response,
    bounce: Math.max(0, 1 - damping),
  };
}

/** The reduced-motion crossfade. */
export const FADE: Transition = { duration: 0.16, ease: "linear" };

export const ENTER = spring(0.32);
export const HEIGHT = spring(0.34);
/** The Harbor mark's flight into the title bar. */
export const FLIGHT = spring(0.5);
/** A progress segment filling. */
export const FILL = spring(0.45, 0.9);
/** A green tick arriving: the one overshoot. */
export const POP = spring(0.26, 0.78);
/** The outgoing step leaves faster than the next arrives, so it never reads as a slideshow. */
export const LEAVE: Transition = { duration: 0.18, ease: [0.4, 0, 1, 1] };
/** Count-ups: ease out over about 900 ms. */
export const COUNT_EASE = [0.16, 1, 0.3, 1] as const;

/** The step's travel, in px: small, so it reads as one surface changing. */
const TRAVEL_IN = 10;
const TRAVEL_OUT = 8;

/**
 * A step entering and leaving. `custom` is the direction: 1 forward, -1 back.
 * Its blocks rise 4 px, 45 ms apart, once it starts to arrive.
 */
export function stepVariants(reduced: boolean): Variants {
  if (reduced) {
    return {
      hidden: { opacity: 0 },
      show: { opacity: 1, transition: FADE },
    };
  }
  return {
    hidden: (dir: number) => ({ opacity: 0, x: TRAVEL_IN * dir, scale: 0.985 }),
    show: {
      opacity: 1,
      x: 0,
      scale: 1,
      transition: {
        ...ENTER,
        delay: 0.04,
        delayChildren: 0.08,
        staggerChildren: 0.045,
      },
    },
    exit: (dir: number) => ({
      opacity: 0,
      x: -TRAVEL_OUT * dir,
      scale: 0.985,
      transition: LEAVE,
    }),
  };
}

/** A block inside a step: it rises with the step's stagger. */
export function riseVariants(reduced: boolean): Variants {
  if (reduced) return { hidden: { opacity: 1 }, show: { opacity: 1 } };
  return {
    hidden: { opacity: 0, y: 4 },
    show: { opacity: 1, y: 0, transition: ENTER },
  };
}

/** A list whose rows rise one by one (report lines). */
export function listVariants(reduced: boolean, stagger = 0.06): Variants {
  if (reduced) return { hidden: {}, show: {} };
  return {
    hidden: {},
    show: { transition: { delayChildren: 0.06, staggerChildren: stagger } },
  };
}
