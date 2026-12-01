import { useId, useState } from "react";

import { format, isValid, parse } from "date-fns";
import { Calendar as CalendarIcon } from "lucide-react";

import { Button } from "./button";
import { Calendar } from "./calendar";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { cn } from "../../lib/utils";

/** The value's format: a calendar day, no time, no zone. */
const DAY_FORMAT = "yyyy-MM-dd";

/** How the trigger shows a picked day. */
const DISPLAY_FORMAT = "d MMM yyyy";

/**
 * `YYYY-MM-DD` as that day's local midnight, which is the Date DayPicker draws
 * and hands back. `new Date("YYYY-MM-DD")` would be UTC midnight instead, which
 * is the previous day west of Greenwich. `undefined` for an empty or unreadable
 * value.
 */
function dayToDate(day: string | null | undefined): Date | undefined {
  if (!day) return undefined;
  const date = parse(day, DAY_FORMAT, new Date());
  return isValid(date) ? date : undefined;
}

interface DatePickerProps {
  /** The picked day, `YYYY-MM-DD`; `null` for none. */
  value: string | null;
  /** The new day as `YYYY-MM-DD`, or `null` when cleared. */
  onChange: (value: string | null) => void;
  /** Shown, muted, while no day is picked. */
  placeholder?: string;
  /** The earliest pickable day, `YYYY-MM-DD`. Earlier days are disabled. */
  fromDate?: string;
  /**
   * The words on the popover's way back to no date. Omit it and the picker
   * has no way to clear, for a date that is required.
   */
  clearLabel?: string;
  disabled?: boolean;
  /** For a `<label htmlFor>`, the usual way this trigger gets its name. */
  id?: string;
  "aria-label"?: string;
  /** Which edge of the trigger the calendar lines up with. */
  align?: "start" | "center" | "end";
  /** Width and text size, the way a `SelectTrigger` takes them. */
  className?: string;
}

/**
 * A day field: a trigger with `SelectTrigger`'s box that opens a `Calendar`.
 *
 * A field, not a Button: it sits in columns of `SelectTrigger`s, so it takes
 * their height, edge, radius, padding, type and focus halo, and the calendar
 * mark stands where their chevron does.
 *
 * Picking a day closes the popover. The value is the bare day, so a caller
 * decides what instant it means.
 */
export function DatePicker({
  value,
  onChange,
  placeholder = "Pick a date",
  fromDate,
  clearLabel,
  disabled = false,
  id,
  "aria-label": ariaLabel,
  align = "start",
  className,
}: DatePickerProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const valueId = useId();
  const selected = dayToDate(value);
  const earliest = dayToDate(fromDate);

  const pick = (day: Date | undefined): void => {
    if (!day) return;
    onChange(format(day, DAY_FORMAT));
    setOpen(false);
  };

  const clear = (): void => {
    onChange(null);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          id={id}
          aria-label={ariaLabel}
          // A `<label htmlFor>` replaces the trigger's text as its name, so
          // without this a screen reader hears "Expires, button" and never
          // the date.
          aria-describedby={valueId}
          disabled={disabled}
          className={cn(
            "flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 py-1.5 text-sm text-text-primary disabled:cursor-not-allowed disabled:opacity-50",
            "transition-[background-color,border-color,color,box-shadow] duration-press ease-apple",
            "active:bg-neutral-100 disabled:active:bg-transparent",
            "focus-visible:outline-none focus-visible:border-foreground/40 focus-visible:ring-[3px] focus-visible:ring-ring/10",
            className,
          )}
        >
          <span
            id={valueId}
            className={cn("truncate", !selected && "text-muted-foreground")}
          >
            {selected ? format(selected, DISPLAY_FORMAT) : placeholder}
          </span>
          <CalendarIcon aria-hidden className="size-4 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align={align}>
        <Calendar
          mode="single"
          // Clicking the picked day again keeps it. Clearing is its own,
          // named act below, never a second click on the same square.
          required
          selected={selected}
          onSelect={pick}
          defaultMonth={selected}
          fromDate={earliest}
          initialFocus
        />
        {clearLabel && selected ? (
          <div className="flex justify-end border-t border-border p-2">
            <Button variant="ghost" size="sm" onClick={clear}>
              {clearLabel}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
