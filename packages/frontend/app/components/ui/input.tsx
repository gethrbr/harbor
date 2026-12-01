import * as React from "react";

import { cn } from "../../lib/utils";

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          // 32px, so a field and the 32px Button beside it share one height.
          // The edge is `--input`; focus darkens it and adds a soft 3px halo.
          // 16px (`text-lg`) below `sm`: iOS zooms the page into any field
          // under 16px on focus. It is its own variant, so a caller's
          // `text-sm` does not undo it on a phone.
          "flex h-8 w-full rounded-lg border border-input px-3 py-1.5 bg-card text-base ring-offset-background transition-[border-color,box-shadow] duration-press ease-apple file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-foreground/40 focus-visible:ring-[3px] focus-visible:ring-ring/10 focus-visible:ring-offset-0 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm max-sm:text-lg",
          className,
        )}
        ref={ref}
        {...props}
      />
    );
  },
);
Input.displayName = "Input";

export { Input };
