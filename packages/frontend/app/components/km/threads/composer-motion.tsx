/**
 * The motion of the chat box and its pickers, in Apple's two spring words
 * (`spring(response, damping)` from First look). Everything a click opens is
 * critically damped: a popover arrives from the control that opened it and
 * never bounces. Under reduced motion every move is a short crossfade.
 *
 * The popover is Radix's, kept mounted through its exit so framer-motion can
 * play it out, and it scales from the edge Radix placed it against.
 */
import { useId } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import {
  AnimatePresence,
  LayoutGroup,
  motion,
  type Transition,
  useReducedMotion,
} from "framer-motion";

import { FADE, spring } from "@/components/km/first-open/motion";
import { cn } from "@/lib/utils";

export { FADE, spring };

/** A popover arriving: quick, no overshoot. */
export const MATERIALIZE = spring(0.26);
/** A popover leaving is faster than it came, so it never lingers. */
export const DISMISS: Transition = { duration: 0.12, ease: [0.4, 0, 1, 1] };
/** A selection mark sliding to its new place (the rail, the mode thumb). */
export const SLIDE = spring(0.3);
/** An icon or a line of words swapping in place. */
export const SWAP = spring(0.22);
/** The box growing a line. */
export const GROW = spring(0.2);
/** How far a pressed control sinks: Apple's 0.97 on wide controls. */
export const PRESS = 0.97;

/** True when the person asked for less motion. */
export function useCalm(): boolean {
  return useReducedMotion() ?? false;
}

/** How far a popover starts from where it rests, toward its trigger. */
const RISE = 6;

type Side = "top" | "bottom" | "left" | "right";

function startOffset(side: Side): { x: number; y: number } {
  // Above or below, Radix may flip the panel to the other side when there is
  // no room, so it does not slide: it only scales out of the trigger's edge
  // (the transform origin follows the side Radix picked).
  if (side === "top" || side === "bottom") return { x: 0, y: 0 };
  if (side === "left") return { x: RISE, y: 0 };
  return { x: -RISE, y: 0 };
}

/**
 * A popover's panel that materializes out of its trigger: it scales up from
 * the trigger's edge (`transform-origin` is where Radix placed it) and fades
 * in, then leaves the same way, faster. The `Popover` around it must be
 * controlled, so the panel knows to play its exit.
 */
export function PopoverSurface({
  open,
  side = "top",
  align = "start",
  sideOffset = 8,
  className,
  children,
  ...props
}: {
  open: boolean;
  side?: Side;
  align?: "start" | "center" | "end";
  sideOffset?: number;
  className?: string;
  children: React.ReactNode;
} & Omit<
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>,
  "side" | "align" | "sideOffset" | "asChild" | "forceMount" | "children"
>): React.ReactElement {
  const calm = useCalm();
  const from = startOffset(side);
  return (
    <AnimatePresence>
      {open && (
        <PopoverPrimitive.Portal forceMount>
          <PopoverPrimitive.Content
            forceMount
            asChild
            side={side}
            align={align}
            sideOffset={sideOffset}
            collisionPadding={12}
            {...props}
          >
            <motion.div
              initial={
                calm ? { opacity: 0 } : { opacity: 0, scale: 0.94, ...from }
              }
              animate={
                calm
                  ? { opacity: 1, transition: FADE }
                  : {
                      opacity: 1,
                      scale: 1,
                      x: 0,
                      y: 0,
                      transition: MATERIALIZE,
                    }
              }
              exit={
                calm
                  ? { opacity: 0, transition: FADE }
                  : {
                      opacity: 0,
                      scale: 0.97,
                      x: from.x / 2,
                      y: from.y / 2,
                      transition: DISMISS,
                    }
              }
              style={{
                transformOrigin:
                  "var(--radix-popover-content-transform-origin)",
              }}
              className={cn(
                "z-50 rounded-3xl border border-edge bg-popover text-popover-foreground shadow-float outline-none will-change-transform",
                className,
              )}
            >
              {children}
            </motion.div>
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      )}
    </AnimatePresence>
  );
}

/**
 * Gives the `layoutId` marks inside it (a rail's indicator, a segmented
 * control's thumb) their own scope, so two pickers on one page never trade
 * marks.
 */
export function MarkScope({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return <LayoutGroup id={useId()}>{children}</LayoutGroup>;
}
