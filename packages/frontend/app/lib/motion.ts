/**
 * The app's motion vocabulary: springs, stated once.
 *
 * Each spring is a damping ratio (`1.0` settles with no bounce) and a
 * response (how fast it reaches the target). Motion's `{ bounce,
 * visualDuration }` is the same pair; a spring has no fixed duration.
 * Springs carry velocity through a re-target, so interrupting one does not
 * jump. `SPRING` is the default; `SPRING_MOMENTUM` (bounce) is opt-in for
 * things the user flicked.
 */
import type { Transition } from "framer-motion";

/**
 * The default. Critically damped - arrives and stops, no overshoot.
 *
 * Apple ships `damping 1.0 / response 0.4` for a reposition (the PiP window
 * moving to a corner). Anything that appears, moves or resizes without the
 * user having thrown it starts here.
 */
export const SPRING: Transition = {
  type: "spring",
  bounce: 0,
  visualDuration: 0.4,
};

/** Snappier twin, for small chrome (a chevron, a chip) where 0.4s reads slow. */
export const SPRING_FAST: Transition = {
  type: "spring",
  bounce: 0,
  visualDuration: 0.25,
};

/**
 * For motion that FOLLOWED a gesture - a flick, a drag release, a throw.
 *
 * Apple's rotation preset is `damping 0.8 / response 0.4`; the bounce is the
 * momentum the finger already put into the object, so using this where no
 * gesture preceded it is a lie about what the user did.
 */
export const SPRING_MOMENTUM: Transition = {
  type: "spring",
  bounce: 0.2,
  visualDuration: 0.4,
};

/**
 * Sheets, drawers and docked bars - Apple's `damping 0.8 / response 0.3`.
 *
 * A shade more bounce than `SPRING` and noticeably quicker, because a surface
 * that slides in from an edge is the one place users read a little overshoot as
 * "it arrived" rather than "it wobbled".
 */
export const SPRING_SHEET: Transition = {
  type: "spring",
  bounce: 0.18,
  visualDuration: 0.3,
};

/**
 * The reduced-motion equivalent - not "no feedback".
 *
 * Reduced motion asks for a non-vestibular equivalent, not a dead interface:
 * the opacity change that says *this arrived* stays, the travel that can
 * trigger vestibular symptoms goes. Pair it with dropping the `y`/`scale` in
 * the variant itself; a transition alone cannot remove a translation.
 */
export const FADE_REDUCED: Transition = { duration: 0.15, ease: "easeOut" };

/**
 * Pick the transition, honouring the OS setting.
 *
 * `useReducedMotion()` from framer-motion is the source of truth - pass its
 * value in rather than reading the media query again, so one component cannot
 * disagree with another about what the user asked for.
 */
export function springOrFade(
  spring: Transition,
  reduced: boolean | null,
): Transition {
  return reduced ? FADE_REDUCED : spring;
}

/**
 * The CSS half of this vocabulary - how every Radix surface arrives.
 *
 * Popovers, dropdowns and tooltips mount on Radix's `data-state`, driven by
 * `tailwindcss-animate` keyframes. Enter takes `--dur-base`, exit `--dur-fast`.
 *
 * Pair with an `origin-[…]` class, e.g.
 * `origin-[var(--radix-popover-content-transform-origin)]`, so the scale
 * anchors to the trigger. The var name differs per primitive and cannot be
 * templated: Tailwind's JIT only sees complete class names. No
 * `slide-in-from-*` alongside: the scale is the anchor.
 */
export const OVERLAY_MOTION =
  "duration-base ease-apple data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:duration-fast data-[state=closed]:ease-apple-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95";
