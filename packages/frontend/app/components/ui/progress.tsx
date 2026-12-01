import * as React from "react";

import * as ProgressPrimitive from "@radix-ui/react-progress";

import { cn } from "../../lib/utils";

interface ProgressProps extends React.ComponentPropsWithoutRef<
  typeof ProgressPrimitive.Root
> {
  /**
   * The filled bar, which is a different colour from the track and cannot be
   * reached through `className` - the Radix indicator is a child element.
   *
   * Added for `/start`, where the fill means completed, not *primary
   * action*. Cobalt is this app's "you may act here"; a setup checklist's bar
   * is a receipt, and `status-success` is the token that says so. Defaults to
   * `bg-primary`, so every existing bar is untouched.
   */
  indicatorClassName?: string;
}

const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  ProgressProps
>(({ className, indicatorClassName, value, ...props }, ref) => (
  <ProgressPrimitive.Root
    ref={ref}
    // Handed to Radix as well as drawn: without it the root has no
    // `aria-valuenow` and every bar was announced as indeterminate.
    value={value}
    className={cn(
      "relative h-4 w-full overflow-hidden rounded-full bg-secondary",
      className,
    )}
    {...props}
  >
    <ProgressPrimitive.Indicator
      className={cn(
        "h-full w-full flex-1 bg-primary transition-all",
        indicatorClassName,
      )}
      style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
    />
  </ProgressPrimitive.Root>
));
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };
export type { ProgressProps };
