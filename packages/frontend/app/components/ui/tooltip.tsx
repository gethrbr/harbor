import * as React from "react";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { cn } from "../../lib/utils";

const TooltipProvider = TooltipPrimitive.Provider;

const Tooltip = TooltipPrimitive.Root;

const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        "z-50 overflow-hidden rounded-lg border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-float",
        // Grows from the thing it is describing.
        "origin-[var(--radix-tooltip-content-transform-origin)]",
        // Not `OVERLAY_MOTION`, and the reason is a real Radix trap:
        // Tooltip's `data-state` is `delayed-open | instant-open | closed`,
        // never `open`. Every `data-[state=open]:…` utility in that shared
        // string would silently match nothing and the tooltip would appear with
        // no animation at all - which is why the stock shadcn recipe uses a
        // BARE `animate-in` here and a scoped `data-[state=closed]:` for the
        // exit. Kept that shape; only the timing and the origin are new.
        //
        // `duration-fast` both ways: a tooltip is the smallest chrome there is,
        // and `--dur-base` on something this size reads as the UI hesitating.
        "duration-fast ease-apple animate-in fade-in-0 zoom-in-95",
        "data-[state=closed]:animate-out data-[state=closed]:ease-apple-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
        className,
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
