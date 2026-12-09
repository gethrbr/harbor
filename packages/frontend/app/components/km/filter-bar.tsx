/**
 * The bar under the toolbar on every Knowledge tab: the filters as chips on
 * the left, the tab's one "New ..." button on the right. Shared, so Rules,
 * Notes, Harbor rules and Skills put the same controls in the same place.
 */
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

/** A quiet 28px button: 0.5px edge, 8px corners, 12px/500 (Linear's secondary). */
export const QUIET_BUTTON =
  "h-7 gap-1 rounded-lg bg-transparent px-2.5 text-xs shadow-[inset_0_0_0_0.5px_hsl(var(--button-edge))]";
