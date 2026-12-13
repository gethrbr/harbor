import * as React from "react";

import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

/**
 * shadcn's Base UI button (ui.shadcn.com/docs/components/base/button), in the
 * base-nova style the docs page renders: shadcn-ui/ui,
 * apps/v4/registry/bases/base/ui/button.tsx plus the `.cn-button*` rules in
 * apps/v4/registry/styles/style-nova.css, read 2026-12-13. Tailwind v4
 * variants are spelled as v3 arbitrary variants, and the colours are ours:
 * - every variant carries a 1px border (transparent unless outline), so they
 *   line up to the pixel side by side;
 * - focus is shadcn's 3px ring at half strength plus a `--ring` border;
 * - a press nudges the button down 1px, except a trigger that opens a menu;
 * - a 10px radius at the default sizes, 8px (our `lg`) at the small ones;
 * - an svg without its own `size-*` is 16px (14px at `sm`, 12px at `xs`).
 */
const buttonVariants = cva(
  [
    "group/button inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap rounded-[10px] border border-transparent bg-clip-padding text-sm font-medium outline-none transition-all",
    "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
    "aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-[3px] aria-[invalid=true]:ring-destructive/20 dark:aria-[invalid=true]:border-destructive/50 dark:aria-[invalid=true]:ring-destructive/40",
    "[&:active:not([aria-haspopup])]:translate-y-px",
    "disabled:pointer-events-none disabled:opacity-50",
    "[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  ].join(" "),
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border bg-card hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50 dark:aria-expanded:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklab,hsl(var(--secondary)),hsl(var(--foreground))_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-button-ghost-hover hover:text-foreground aria-expanded:bg-button-ghost-hover aria-expanded:text-foreground",
        // A soft red tint with red text, never a solid red block.
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-8 gap-1.5 px-2.5 [&:has(>[data-icon=inline-end])]:pr-2 [&:has(>[data-icon=inline-start])]:pl-2",
        xs: "h-6 gap-1 rounded-lg px-2 text-xs [&:has(>[data-icon=inline-end])]:pr-1.5 [&:has(>[data-icon=inline-start])]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-lg px-2.5 text-[0.8rem] [&:has(>[data-icon=inline-end])]:pr-1.5 [&:has(>[data-icon=inline-start])]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 [&:has(>[data-icon=inline-end])]:pr-2 [&:has(>[data-icon=inline-start])]:pl-2",
        icon: "size-8",
        "icon-xs": "size-6 rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-7 rounded-lg",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        data-slot="button"
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
