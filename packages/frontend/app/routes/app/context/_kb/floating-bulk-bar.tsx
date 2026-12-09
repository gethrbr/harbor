import { forwardRef, type ReactNode } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { X, type LucideIcon } from "lucide-react";

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { SPRING_SHEET, springOrFade } from "@/lib/motion";
import { cn } from "@/lib/utils";

// Shared chrome for the context-library bulk-action bar: a pill docked
// bottom-center, with an [X] + count leader, so bulk selection looks the same
// everywhere. The library pages drop their own actions into `children`.
//
// Surface and hovers use the shared `bulk-bar` token (app.css), the same class
// in both themes.

// `active:scale-90` is the press, on pointer-down rather than on the click, so
// the bar responds before the mutation resolves.
const iconBtn =
  "flex items-center justify-center h-10 w-10 rounded-lg text-bulk-bar-foreground/60 hover:text-bulk-bar-foreground hover:bg-bulk-bar-hover focus-visible:text-bulk-bar-foreground focus-visible:bg-bulk-bar-hover transition-[color,background-color,transform] duration-fast active:scale-90 motion-reduce:active:scale-100 outline-none";

/**
 * Keyboard focus on the bar: the Button's ring, 2px on a 2px offset, drawn in
 * the bar's own label colour. An Ink ring would vanish into the Ink bar, and
 * the label colour is the one that always clears it.
 */
const BULK_BAR_FOCUS_RING =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bulk-bar-foreground";

interface FloatingBulkBarProps {
  visible: boolean;
  count: number;
  onClear: () => void;
  // "Clear selection" - also the clear button's aria-label + tooltip.
  clearLabel: string;
  // The word after the count, e.g. "selected".
  selectedLabel: string;
  /**
   * What the selection holds, when that is not the count: one ticked row can
   * be a stack of "2 similar", and the buttons act on both, so the bar reads
   * "1 selected · 2 suggestions".
   */
  detail?: string;
  children?: ReactNode;
  // Merged onto the fixed dock, for a page whose own bottom-left controls the
  // centred bar would cover (/distribution lifts it over its zoom rail).
  className?: string;
}

export function FloatingBulkBar({
  visible,
  count,
  onClear,
  clearLabel,
  selectedLabel,
  detail,
  children,
  className,
}: FloatingBulkBarProps) {
  const reducedMotion = useReducedMotion();

  return (
    <TooltipProvider delayDuration={250}>
      <AnimatePresence>
        {visible && (
          <motion.div
            /**
             * A spring, and a symmetric one: the bar leaves along the path it
             * arrived on, and a spring can be interrupted (re-tick a row mid
             * dismiss) by animating from where the bar actually is.
             * `SPRING_SHEET` is the sheet/drawer preset; a little overshoot
             * reads as a surface landing from an edge.
             */
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 16 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 16 }}
            transition={springOrFade(SPRING_SHEET, reducedMotion)}
            // The shell reserves room for the bar while it is up, so Tab never
            // parks a row behind it (`scroll-padding`, `routes/app/layout.tsx`).
            data-bulk-bar=""
            className={cn(
              "fixed bottom-20 md:bottom-6 left-0 right-0 flex justify-center z-50 px-4 pointer-events-none",
              className,
            )}
          >
            <div
              className={cn(
                "pointer-events-auto flex items-center h-14 rounded-2xl px-1.5",
                // Everything on the bar reads `bulk-bar-foreground`. No border:
                // the Ink bar separates from Paper by contrast. `shadow-float`
                // is the one overlay elevation.
                "bg-bulk-bar text-bulk-bar-foreground shadow-float",
              )}
            >
              {/* Selection: [X] count selected */}
              <div className="flex items-center pr-2">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={clearLabel}
                      onClick={onClear}
                      className={cn(iconBtn, BULK_BAR_FOCUS_RING)}
                    >
                      <X className="size-4" strokeWidth={2.25} />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={8} className="text-xs">
                    {clearLabel}
                  </TooltipContent>
                </Tooltip>
                <div className="flex items-baseline gap-1.5 ml-2 select-none">
                  <span className="text-base font-semibold tabular-nums text-bulk-bar-foreground leading-none">
                    {count}
                  </span>
                  <span className="text-sm text-bulk-bar-foreground/60 leading-none hidden sm:block">
                    {selectedLabel}
                    {detail ? ` · ${detail}` : null}
                  </span>
                </div>
              </div>

              {children && (
                <>
                  <div
                    aria-hidden
                    className="h-7 w-px shrink-0 mx-1.5 bg-bulk-bar-foreground/15"
                  />
                  <div className="flex items-center px-0.5">{children}</div>
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </TooltipProvider>
  );
}

// Labeled action button for the bulk bar. When `disabled` it uses aria-disabled
// and a no-op click so the `tooltip` still explains why. `destructive` is kept
// for callers but draws nothing red (no red controls, 2026-12-07). It forwards its ref and extra DOM props so it can
// be a Radix `asChild` trigger; `{...rest}` is spread before `onClick`.
export const BulkBarButton = forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    icon: LucideIcon;
    label: string;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    disabled?: boolean;
    destructive?: boolean;
    tooltip?: string;
  }
>(function BulkBarButton(
  {
    icon: Icon,
    label,
    onClick,
    disabled,
    destructive: _destructive,
    tooltip,
    ...rest
  },
  ref,
) {
  const button = (
    <button
      {...rest}
      ref={ref}
      type="button"
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      className={cn(
        "flex items-center gap-1.5 h-10 px-3 rounded-lg text-sm font-medium",
        "transition-[color,background-color,transform] duration-fast outline-none",
        BULK_BAR_FOCUS_RING,
        // The press. Suppressed while disabled - a control that shrinks under
        // the finger and then does nothing is worse feedback than none, because
        // it claims the click landed.
        !disabled && "active:scale-[0.96] motion-reduce:active:scale-100",
        // A destructive verb keeps the bar's label colour and carries its
        // danger in the glyph: red text on the Ink bar lands near 4:1 and fails
        // AA at 13px. `disabled` still reads distinctly through `opacity-40`.
        "text-bulk-bar-foreground hover:bg-bulk-bar-hover focus-visible:bg-bulk-bar-hover",
        disabled && "opacity-40 cursor-not-allowed",
      )}
    >
      <Icon className="size-4" strokeWidth={2} />
      {label}
    </button>
  );

  if (!tooltip) return button;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={8} className="text-xs">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
});
