import * as React from "react";

import { cn } from "../../lib/utils";

const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<"textarea">
>(({ className, ...props }, ref) => {
  return (
    <textarea
      className={cn(
        // Same `bg-card` fill as `Input`, so stacked fields match.
        // Focus matches `input.tsx` exactly, so tabbing between them does not
        // change the mark. Text is 16px below `sm` because iOS zooms into
        // fields under 16px on focus.
        "flex min-h-[80px] w-full rounded-lg border border-input bg-card px-3 py-2 text-base ring-offset-background transition-[border-color,box-shadow] duration-press ease-apple placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-foreground/40 focus-visible:ring-[3px] focus-visible:ring-ring/10 focus-visible:ring-offset-0 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm max-sm:text-lg",
        className,
      )}
      ref={ref}
      {...props}
    />
  );
});
Textarea.displayName = "Textarea";

export { Textarea };
