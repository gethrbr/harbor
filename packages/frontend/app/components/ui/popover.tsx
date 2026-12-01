import * as React from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";

import { OVERLAY_MOTION } from "../../lib/motion";
import { cn } from "../../lib/utils";

const Popover = PopoverPrimitive.Root;

const PopoverTrigger = PopoverPrimitive.Trigger;

const PopoverAnchor = PopoverPrimitive.Anchor;

// Dismiss from INSIDE the panel, for a control that also does something else
// on the way out: a link that navigates, a button that opens a dialog over
// this page. Left open, such a panel is still there behind the thing it
// opened, and the reader dismisses it a second time for one action.
const PopoverClose = PopoverPrimitive.Close;

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = "center", sideOffset = 4, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        // One unprefixed `max-w`, so a caller's `max-w-*` replaces it. A
        // `md:max-w-none` here once survived the merge beside MetricInfo's
        // `max-w-[280px]` and laid a definition out as one line across the
        // whole screen on a wide viewport.
        "z-50 w-72 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover p-4 text-popover-foreground shadow-float outline-none",
        // It grows out of the control you clicked, not out of its own centre.
        // See `OVERLAY_MOTION` for why the var name is written out literally.
        "origin-[var(--radix-popover-content-transform-origin)]",
        OVERLAY_MOTION,
        className,
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor, PopoverClose };
