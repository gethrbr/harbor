import * as React from "react";

import * as SwitchPrimitives from "@radix-ui/react-switch";

import { cn } from "../../lib/utils";

const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      "peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-switch-on data-[state=unchecked]:bg-input",
      // Press feedback: the state change is instant, so pointer-down needs
      // its own acknowledgement.
      "transition-[transform,background-color] duration-press ease-apple",
      "active:scale-[0.94] disabled:active:scale-100 motion-reduce:active:scale-100",
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        // The thumb travels on the app's curve rather than Tailwind's default
        // `ease` at 150ms. `--dur-fast` and not `--dur-base`: the thumb crosses
        // 16px, and 250ms over 16px reads as the switch being reluctant.
        "pointer-events-none block h-4 w-4 rounded-full ring-0 transition-transform duration-fast ease-apple data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0",
        // The on track is Apple green in both themes (`--switch-on`), so the
        // on thumb is white in both, as Apple's is. Each colour is keyed to
        // one state so `dark:`, which Tailwind emits after `data-*`, cannot
        // override the checked thumb.
        "data-[state=checked]:bg-white data-[state=unchecked]:bg-background dark:data-[state=unchecked]:bg-white",
      )}
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
