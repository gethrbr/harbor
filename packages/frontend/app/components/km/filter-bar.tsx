/**
 * The bar under the toolbar on every Knowledge tab: the filters as chips on
 * the left, the tab's one "New ..." button on the right. Shared, so Rules,
 * Notes, Harbor rules and Skills put the same controls in the same place.
 */
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The bar itself: 44px, a hairline under it. */
export const FILTER_BAR =
  "flex h-11 flex-none items-center gap-2 border-b border-border px-8";

/** Linear's view tabs on shadcn's Button: 28px pills, 12px/500; on is the raised grey, off the quiet one. */
export const CHIP =
  "h-7 flex-none gap-1.5 whitespace-nowrap rounded-full border-0 px-2.5 text-xs font-medium shadow-none";
export const CHIP_ON =
  "bg-neutral-200 text-text-primary hover:bg-neutral-200 hover:text-text-primary";
export const CHIP_OFF =
  "bg-muted text-text-tertiary hover:bg-neutral-200/70 hover:text-text-secondary";

/** A chip's classes, on or off. */
export function chipClass(on: boolean): string {
  return cn(CHIP, on ? CHIP_ON : CHIP_OFF);
}

/**
 * A filter as the Threads list draws it (`thread-list.tsx` FilterChip): a
 * ghost 28px dropdown, tertiary words and a chevron; raised grey once
 * something is picked, so a narrowed list says why it is short.
 */
export function ghostFilterClass(on: boolean): string {
  return cn(
    "h-7 flex-none gap-1 whitespace-nowrap rounded-lg px-2 text-xs font-medium shadow-none",
    on
      ? "bg-neutral-200 text-text-primary hover:bg-neutral-200"
      : "text-text-tertiary hover:bg-accent hover:text-text-secondary",
  );
}

/**
 * A bar's action: shadcn's outline Button at `sm` (ui/button.tsx), spelled
 * out so a Button drawn with any variant, or a plain element, gets it whole.
 */
export const QUIET_BUTTON = buttonVariants({ variant: "outline", size: "sm" });
