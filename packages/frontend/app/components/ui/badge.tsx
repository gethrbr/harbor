import * as React from "react";

import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../lib/utils";

/**
 * The palette is tokens, not Tailwind's stock hues: `bg-<token>/10` under
 * `text-<token>`. One hue per meaning, defined once per theme in app.css, so
 * the tint and the label agree and no `dark:` variant is needed.
 */
const badgeVariants = cva(
  "inline-flex items-center rounded-lg border px-1.5 py-0.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary/10 text-primary",
        secondary: "border-transparent bg-neutral-100 text-text-primary",
        destructive:
          "border-transparent bg-status-danger/10 text-status-danger",
        success: "border-transparent bg-status-success/10 text-status-success",
        warning: "border-transparent bg-status-warning/10 text-status-warning",
        outline: "border border-neutral-300 text-text-secondary",
        // `glow` keeps its gradient - it is the brand mark's badge, not a
        // semantic state, and `--primary-action` is already a token. Its old
        // `dark:text-white` is gone though: `--text-primary` resolves to
        // #EDEFF0 in dark, so the override was restating what the token said.
        glow: "relative text-text-primary isolate z-0 before:absolute before:inset-0 before:rounded-lg before:p-[0.5px] before:bg-primary-action before:-z-20 after:absolute after:inset-[1px] after:bg-background after:rounded-[5px] after:-z-10 border-transparent",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends
    React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

const Badge = React.forwardRef<HTMLDivElement, BadgeProps>(
  ({ className, variant, ...props }, ref) => {
    return (
      <div
        ref={ref}
        className={cn(badgeVariants({ variant }), className)}
        {...props}
      />
    );
  },
);
Badge.displayName = "Badge";

export { Badge, badgeVariants };
