"use client";

import * as React from "react";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { cn } from "@/lib/utils";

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
        "z-50 overflow-hidden rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[--radix-tooltip-content-transform-origin]",
        // Night: OpenBot's tooltip (2026-12-13), frosted frame grey with a
        // ring of white at 11%, white semibold words, 6px corners, and a
        // 2px rise in 120ms.
        "dark:rounded-[6px] dark:bg-[#141414]/65 dark:px-2 dark:py-1.5 dark:font-semibold dark:leading-[18px] dark:text-white dark:shadow-[0_0_0_1px_rgba(255,255,255,.11),0_12px_32px_rgba(0,0,0,.1)] dark:backdrop-blur-[32px] dark:duration-fast dark:data-[side=bottom]:slide-in-from-top-0.5 dark:data-[side=left]:slide-in-from-right-0.5 dark:data-[side=right]:slide-in-from-left-0.5 dark:data-[side=top]:slide-in-from-bottom-0.5",
        className,
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
