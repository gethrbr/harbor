import * as React from "react";

import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./tooltip";
import { cn } from "../../lib/utils";

/**
 * Every button is one of five kinds, picked by what it is for:
 * `primary` (the one thing a view is for), `secondary` (a real action beside
 * it, Cancel, or equal choices), `ghost` (repeated tools, never a page's main
 * action), `destructive` (the red fill, only on the last click of something
 * irreversible; its trigger is `destructive-ghost`) and `link` (goes somewhere,
 * never does something). A decision pair (Approve and Dismiss) is
 * `success-ghost` and `destructive-ghost`. Sizes: `default` (32px), `sm` (28px);
 * icon-only buttons need an `aria-label`. Don't restyle through `className`.
 * The press scale stands down under reduced motion, when disabled and on an
 * open Radix trigger.
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-display font-medium tracking-[-0.005em] outline-none transition-[transform,background-color,color,box-shadow,opacity] duration-press ease-apple active:scale-[0.97] data-[state=open]:active:scale-100 disabled:active:scale-100 aria-disabled:active:scale-100 motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-busy:cursor-wait [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary:
          "bg-action text-action-foreground hover:bg-action-hover active:bg-action-pressed aria-disabled:hover:bg-action",
        secondary:
          "bg-card text-text-primary shadow-[inset_0_0_0_1px_hsl(var(--button-edge))] hover:bg-button-secondary-hover active:bg-button-secondary-pressed data-[state=open]:bg-button-secondary-hover aria-disabled:hover:bg-card",
        ghost:
          "text-text-secondary hover:bg-button-ghost-hover hover:text-text-primary active:bg-button-ghost-pressed data-[state=open]:bg-button-ghost-hover data-[state=open]:text-text-primary aria-disabled:hover:bg-transparent aria-disabled:hover:text-text-secondary",
        destructive:
          "bg-destructive-solid text-destructive-foreground hover:bg-destructive-solid-hover aria-disabled:hover:bg-destructive-solid",
        "destructive-ghost":
          "text-destructive hover:bg-destructive/[0.08] active:bg-destructive/[0.12] aria-disabled:hover:bg-transparent",
        "success-ghost":
          "text-status-success hover:bg-status-success/[0.08] active:bg-status-success/[0.12] aria-disabled:hover:bg-transparent",
        // Running text, so it dims on press instead of shrinking: a word that
        // shrinks 3% reads as a glitch.
        link: "font-sans text-text-primary underline decoration-button-edge underline-offset-[3px] hover:decoration-current active:scale-100 active:opacity-70",
      },
      size: {
        default: "h-8 px-3.5 text-[13.5px]",
        sm: "h-7 px-2.5 text-[13px]",
        icon: "size-8 text-[13.5px]",
        "icon-sm": "size-7 text-[13px]",
      },
    },
    compoundVariants: [
      { variant: "link", className: "h-auto rounded-sm px-0" },
    ],
    // Secondary by default; primary is opted into, once per view.
    defaultVariants: {
      variant: "secondary",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /**
   * Working: a spinner before the label and clicks swallowed, so nothing is
   * sent twice. The colour stays (a working button is not a disabled one).
   * Pass the present-tense label yourself ("Creating", not "Create key").
   */
  loading?: boolean;
  /**
   * Why the button can't be pressed, shown on hover and focus. Only read when
   * `disabled` is set. A natively disabled button gets no pointer events, so
   * a `title` on it never shows; this keeps the button focusable
   * (`aria-disabled`) and swallows the click instead.
   *
   * It wraps the button in a tooltip, so it doesn't combine with an outer
   * `asChild` trigger (a menu or popover opening from this same button).
   */
  disabledReason?: string;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant,
      size,
      asChild = false,
      loading = false,
      disabledReason,
      disabled,
      onClick,
      children,
      ...props
    },
    ref,
  ) => {
    const explained = Boolean(disabled && disabledReason);
    const inert = loading || explained;
    const Comp = asChild ? Slot : "button";

    const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
      if (inert) {
        // Also stops a submit button from submitting its form.
        event.preventDefault();
        return;
      }
      onClick?.(event);
    };

    const button = (
      <Comp
        {...props}
        ref={ref}
        className={cn(buttonVariants({ variant, size, className }))}
        disabled={explained ? undefined : disabled}
        aria-disabled={explained || undefined}
        aria-busy={loading || undefined}
        onClick={handleClick}
      >
        {loading && !asChild ? (
          <>
            <Loader2 aria-hidden className="animate-spin" />
            {children}
          </>
        ) : (
          children
        )}
      </Comp>
    );

    if (!explained) return button;

    return (
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent>{disabledReason}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  },
);
Button.displayName = "Button";

type ButtonVariant = NonNullable<ButtonProps["variant"]>;

export { Button, buttonVariants, type ButtonVariant };
