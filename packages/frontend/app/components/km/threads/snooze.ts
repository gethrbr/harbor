/**
 * Snooze times for a chat: in an hour, tonight, tomorrow morning, next week.
 * Pure, so the times are tested against a fixed clock. "Next week" starts on
 * the first day of the person's week (Sunday in Israel, Monday in most of
 * Europe), as their locale says.
 */

export type SnoozeChoice = "hour" | "tonight" | "tomorrow" | "week";

export interface SnoozeOption {
  readonly choice: SnoozeChoice;
  readonly label: string;
  readonly until: Date;
}

/** The evening a "tonight" snooze ends, and the morning "tomorrow" and "next week" end. */
export const EVENING_HOUR = 19;
export const MORNING_HOUR = 9;

/** 1 Monday to 7 Sunday, as Intl's week info counts; Monday when the locale does not say. */
export function localWeekStart(locale?: string): number {
  try {
    const tag = new Intl.Locale(
      locale ??
        (typeof navigator === "undefined" ? "en-US" : navigator.language),
    ) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = tag.getWeekInfo?.() ?? tag.weekInfo;
    return info?.firstDay ?? 1;
  } catch {
    return 1;
  }
}

const at = (day: Date, hour: number): Date => {
  const next = new Date(day);
  next.setHours(hour, 0, 0, 0);
  return next;
};

const addDays = (day: Date, days: number): Date => {
  const next = new Date(day);
  next.setDate(next.getDate() + days);
  return next;
};

/**
 * The choices from `now`. "Tonight" is left out from an hour before the
 * evening on, when it would be no later than "In an hour".
 */
export function snoozeOptions(
  now: Date,
  weekStart: number = localWeekStart(),
): SnoozeOption[] {
  const options: SnoozeOption[] = [
    {
      choice: "hour",
      label: "In an hour",
      until: new Date(now.getTime() + 60 * 60 * 1000),
    },
  ];
  if (now.getHours() < EVENING_HOUR - 1) {
    options.push({
      choice: "tonight",
      label: "Tonight",
      until: at(now, EVENING_HOUR),
    });
  }
  options.push({
    choice: "tomorrow",
    label: "Tomorrow morning",
    until: at(addDays(now, 1), MORNING_HOUR),
  });
  // JS days: 0 Sunday to 6 Saturday; Intl's: 1 Monday to 7 Sunday.
  const first = weekStart % 7;
  const ahead = (first - now.getDay() + 7) % 7 || 7;
  options.push({
    choice: "week",
    label: "Next week",
    until: at(addDays(now, ahead), MORNING_HOUR),
  });
  return options;
}

/** "18:00", "Tue 09:00", or "12 Jan 09:00", for the menu and the toast. */
export function untilLabel(until: Date, now: Date, locale?: string): string {
  const time = until.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const sameDay = until.toDateString() === now.toDateString();
  if (sameDay) return time;
  const days = (until.getTime() - now.getTime()) / (24 * 60 * 60 * 1000);
  const day =
    days < 7
      ? until.toLocaleDateString(locale, { weekday: "short" })
      : until.toLocaleDateString(locale, { day: "numeric", month: "short" });
  return `${day} ${time}`;
}
