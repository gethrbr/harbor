import * as React from "react";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { DayPicker } from "react-day-picker";

import { buttonVariants } from "./button";
import { cn } from "../../lib/utils";

/**
 * shadcn's Calendar for react-day-picker v8, in the house tokens.
 *
 * The picked day is Ink (`primary`), not Ember. Ember is the one
 * primary Button per view (`button.tsx`); a filled orange square in a grid of
 * thirty-odd days would be a second call to action inside a popover.
 *
 * A day is a cell in a grid, so it is not a `Button`: no 3% press scale (one
 * cell shrinking among its neighbours reads as a glitch, the same reason menu
 * rows answer with colour), no pill radius, no display face on the numbers.
 * It hovers on `accent` and presses one step further on `neutral-200`, the
 * rule `MENU_ITEM_PRESS` follows for rows in a floating surface. The month
 * arrows ARE tools, so they are the ghost icon Button, untouched.
 *
 * Today is a quiet dot under the number. A filled or ringed today competes
 * with the picked day, and the picked day is the answer.
 *
 * Styled for `single` and `multiple`. A `range` would draw every day in it as
 * a picked day; give it its own band classes before using one.
 */
export type CalendarProps = React.ComponentProps<typeof DayPicker>;

function IconLeft(): React.JSX.Element {
  return <ChevronLeft aria-hidden />;
}

function IconRight(): React.JSX.Element {
  return <ChevronRight aria-hidden />;
}

function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  ...props
}: CalendarProps): React.JSX.Element {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      className={cn("p-3", className)}
      classNames={{
        months: "flex flex-col gap-4 sm:flex-row",
        month: "space-y-3",
        caption: "relative flex h-7 items-center justify-center",
        caption_label: "text-sm font-medium text-text-primary",
        nav: "flex items-center",
        nav_button: cn(
          buttonVariants({ variant: "ghost", size: "icon" }),
          "size-7",
        ),
        nav_button_previous: "absolute left-0",
        nav_button_next: "absolute right-0",
        table: "w-full border-collapse",
        head_row: "flex",
        head_cell: "w-8 text-2xs font-normal text-text-tertiary",
        row: "mt-1 flex w-full",
        cell: "relative size-8 p-0 text-center focus-within:z-20",
        // DayPicker JOINS `day` with the modifier classes below; nothing
        // runs them through tailwind-merge. Two utilities on one property at
        // one specificity (`hover:bg-accent` beside `hover:bg-primary`) are
        // settled by the order Tailwind happens to emit them, not by the order
        // written here. So `day` sets no colour or weight a modifier also
        // sets (it inherits the popover's), and the picked day's classes
        // carry `aria-selected:` (DayPicker sets it on exactly that day),
        // which outranks the plain hover and press.
        day: cn(
          "relative inline-flex size-8 items-center justify-center rounded-md text-sm tabular-nums",
          "transition-colors duration-press ease-apple hover:bg-accent active:bg-neutral-200",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
        ),
        day_selected:
          "aria-selected:bg-primary aria-selected:text-primary-foreground aria-selected:hover:bg-primary aria-selected:active:bg-primary",
        day_today:
          "font-semibold after:pointer-events-none after:absolute after:bottom-1 after:left-1/2 after:size-[3px] after:-translate-x-1/2 after:rounded-full after:bg-current",
        day_outside: "text-text-tertiary opacity-50",
        day_disabled: "pointer-events-none text-text-tertiary opacity-40",
        day_hidden: "invisible",
        ...classNames,
      }}
      components={{ IconLeft, IconRight }}
      {...props}
    />
  );
}
Calendar.displayName = "Calendar";

export { Calendar };
