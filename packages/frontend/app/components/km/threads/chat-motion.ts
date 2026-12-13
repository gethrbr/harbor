/**
 * The chat's motion, in Apple's two spring words: response (seconds to reach
 * the target) and damping (1 is no overshoot), as framer-motion's
 * `visualDuration` and `bounce`. Nothing in a chat overshoots: words arrive,
 * they are not thrown. Under reduced motion every move is a short crossfade.
 */
import type { Transition } from "framer-motion";

import { spring } from "@/components/km/first-open/motion";

/**
 * A message arriving in the chat: OpenBot's 280ms with a slight overshoot
 * (2026-12-13), so a reply lands with a little life instead of sliding flat.
 */
export const MESSAGE: Transition = {
  duration: 0.28,
  ease: [0.2, 0.9, 0.3, 1.15],
};
/** Your own words leaving the box: OpenBot's 240ms ease-out, no bounce. */
export const SEND: Transition = { duration: 0.24, ease: [0.23, 1, 0.32, 1] };
/** A tool line joining the work log. */
export const STEP = spring(0.26);
/** A status word giving way to the next. */
export const LABEL = spring(0.24);
/** The reduced-motion crossfade, and the live answer handing over to the transcript. */
export const CROSSFADE: Transition = { duration: 0.16, ease: "linear" };

/** How far a message rises as it arrives, in px: small, so it reads as settling. */
export const RISE = 8;

/** Harbor's mark settling onto its divider. */
export const MARK = spring(0.4);
