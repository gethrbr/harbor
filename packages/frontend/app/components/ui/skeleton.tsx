import * as React from "react";

import { cn } from "../../lib/utils";

/**
 * A placeholder for something that has not arrived.
 *
 * `.skeleton` (app.css) sweeps a highlight across the box and leaves the
 * element's own opacity free for the entrance of the real content.
 *
 * The fill is `bg-neutral-150`, not `bg-muted`: muted is the hover fill and
 * is invisible on a white card. It stays a class so `tailwind-merge` lets a
 * caller swap the fill.
 */
function Skeleton({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("skeleton rounded-lg bg-neutral-150", className)}
      {...props}
    />
  );
}

export { Skeleton };
