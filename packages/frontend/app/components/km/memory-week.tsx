/**
 * The last 7 days on Home, one small line per count: chats Harbor was in,
 * rules delivered, mistakes stopped, corrections learned, and tokens used.
 *
 * Small multiples, not one chart: the counts run from a handful to millions
 * of tokens, and two scales on one chart mislead. Each line has its own
 * scale from zero and says its week's total beside it. One accent
 * (`--chart-accent`), a 2px line, no fill; hovering or arrowing through a day
 * moves one crosshair across every line and shows that day's numbers in
 * words, and a table says the same for screen readers.
 *
 * Counts come from the backend (`memory-week.service.ts`); tokens from the
 * agents' own chats on this computer (`week-tokens.ts`).
 */
import { useId, useMemo, useState } from "react";

import { MetricInfo } from "@/components/shared/metric-info";
import { type MemoryWeekDay, useMemoryWeek } from "@/lib/api/memory-week";
import { cn } from "@/lib/utils";

import { KM_FOCUS } from "./parts";
import { cannotCountTokens, useWeekTokens } from "./week-tokens";

const ACCENT = "hsl(var(--chart-accent))";

const COMPACT = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export interface WeekSeries {
  readonly key: string;
  readonly label: string;
  /** What the count is, for its info button. */
  readonly info: string;
  /** One value per day, oldest first; null while unknown. */
  readonly values: readonly number[] | null;
  /** Said in place of the line while values are null. */
  readonly pending?: string;
  readonly compact?: boolean;
}

function format(value: number, compact = false): string {
  return compact ? COMPACT.format(value) : value.toLocaleString("en-US");
}

/** "Mon 8" on this computer's calendar, from `YYYY-MM-DD`. */
export function dayName(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const at = new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1);
  return `${at.toLocaleDateString("en-US", { weekday: "short" })} ${at.getDate()}`;
}

/** The five lines from the backend's days and the tokens by day. Pure, for its test. */
export function weekSeries(
  days: readonly MemoryWeekDay[],
  tokens: Record<string, number> | null,
  tokensPending: string | null,
): WeekSeries[] {
  const pick = (read: (day: MemoryWeekDay) => number): number[] =>
    days.map(read);
  return [
    {
      key: "chats",
      label: "Chats",
      info: "Agent chats Harbor sent rules into each day. A chat Harbor sent nothing is not counted.",
      values: pick((day) => day.chats),
    },
    {
      key: "rules",
      label: "Rules delivered",
      info: "Rules put into an agent's context, one for each rule each time it was sent. A rule sent is not proof the agent followed it.",
      values: pick((day) => day.rulesDelivered),
    },
    {
      key: "stops",
      label: "Mistakes stopped",
      info: "Calls Harbor's guard refused or held for your OK. Calls you let through with allow-once are not counted.",
      values: pick((day) => day.mistakesStopped),
    },
    {
      key: "learned",
      label: "Corrections learned",
      info: "What Harbor wrote down from your sessions: captures you did not undo, and preferences you saved.",
      values: pick((day) => day.correctionsLearned),
    },
    {
      key: "tokens",
      label: "Tokens used",
      info: "Every token the agents' models read or wrote in the chats Harbor lists on this computer, cache reads included, by the day each prompt was sent.",
      values: tokens ? days.map((day) => tokens[day.date] ?? 0) : null,
      pending: tokensPending ?? undefined,
      compact: true,
    },
  ];
}

const WIDTH = 168;
const HEIGHT = 28;
const PAD = 4;

function xAt(index: number, count: number): number {
  return count <= 1
    ? WIDTH / 2
    : PAD + (index / (count - 1)) * (WIDTH - 2 * PAD);
}

function Line({
  values,
  focus,
}: {
  values: readonly number[];
  focus: number | null;
}): React.ReactElement {
  const top = Math.max(...values, 0);
  const y = (value: number): number =>
    top === 0
      ? HEIGHT - PAD
      : HEIGHT - PAD - (value / top) * (HEIGHT - 2 * PAD);
  const path = values
    .map(
      (value, index) =>
        `${index === 0 ? "M" : "L"}${xAt(index, values.length).toFixed(1)},${y(value).toFixed(1)}`,
    )
    .join(" ");
  const point = focus ?? values.length - 1;
  // The line stretches to the row's whole width, so each day sits over its
  // label below; the dot is drawn outside the stretch so it stays round.
  return (
    <div className="relative h-7 w-full">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        className="absolute inset-0 h-full w-full overflow-visible"
        aria-hidden
      >
        <line
          x1={PAD}
          x2={WIDTH - PAD}
          y1={HEIGHT - PAD}
          y2={HEIGHT - PAD}
          className="stroke-border"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        {focus !== null && (
          <line
            x1={xAt(focus, values.length)}
            x2={xAt(focus, values.length)}
            y1={0}
            y2={HEIGHT}
            className="stroke-text-tertiary/50"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        )}
        <path
          d={path}
          fill="none"
          stroke={ACCENT}
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <span
        aria-hidden
        className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card"
        style={{
          left: `${(xAt(point, values.length) / WIDTH) * 100}%`,
          top: `${(y(values[point] ?? 0) / HEIGHT) * 100}%`,
          background: ACCENT,
        }}
      />
    </div>
  );
}

/** The chart, from its lines and days. Exported for its test. */
export function MemoryWeekChart({
  dates,
  series,
  truncated = false,
}: {
  dates: readonly string[];
  series: readonly WeekSeries[];
  truncated?: boolean;
}): React.ReactElement {
  const [focus, setFocus] = useState<number | null>(null);
  const tableId = useId();
  const last = dates.length - 1;
  const move = (event: React.KeyboardEvent): void => {
    const at = focus ?? last;
    if (event.key === "ArrowLeft") setFocus(Math.max(0, at - 1));
    else if (event.key === "ArrowRight") setFocus(Math.min(last, at + 1));
    else if (event.key === "Escape") setFocus(null);
    else return;
    event.preventDefault();
  };
  const shownDay = focus === null ? "Last 7 days" : dayName(dates[focus] ?? "");

  return (
    <section aria-label="Your last 7 days" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold leading-5 text-text-primary">
          Your last 7 days
        </h2>
        <span
          aria-live="polite"
          className="text-xs tabular-nums text-text-tertiary"
        >
          {shownDay}
        </span>
      </div>
      <div
        aria-describedby={tableId}
        className="flex flex-col divide-y divide-border rounded-2xl border border-border bg-card px-4"
      >
        {series.map((line) => {
          const total =
            line.values?.reduce((sum, value) => sum + value, 0) ?? 0;
          const shown =
            line.values === null
              ? null
              : focus === null
                ? total
                : (line.values[focus] ?? 0);
          return (
            <div
              key={line.key}
              className="grid grid-cols-[minmax(0,10rem)_5rem_minmax(0,1fr)] items-center gap-3 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-1 text-xs text-text-secondary">
                <span className="truncate">{line.label}</span>
                <MetricInfo
                  tooltip={line.info}
                  label={`What ${line.label} counts`}
                />
              </div>
              <span className="text-right text-sm font-medium tabular-nums text-text-primary">
                {shown === null ? "" : format(shown, line.compact)}
              </span>
              {line.values === null ? (
                <span className="truncate text-xs text-text-tertiary">
                  {line.pending ?? ""}
                </span>
              ) : (
                <div className="relative">
                  <Line values={line.values} focus={focus} />
                  {/* One hit column per day, wider than the line, so a hover
                      lands on a day anywhere across it. */}
                  <div className="absolute inset-0 flex">
                    {dates.map((date, index) => (
                      <span
                        key={date}
                        aria-hidden
                        className="h-full flex-1"
                        onMouseEnter={() => setFocus(index)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
        <div className="grid grid-cols-[minmax(0,10rem)_5rem_minmax(0,1fr)] gap-3 py-2">
          <span />
          <span />
          <div className="relative h-5 text-2xs tabular-nums text-text-tertiary">
            {dates.map((date, index) => (
              <button
                key={date}
                type="button"
                aria-label={`Show ${dayName(date)}`}
                aria-pressed={index === focus}
                onClick={() => setFocus(index === focus ? null : index)}
                onFocus={() => setFocus(index)}
                onKeyDown={move}
                style={{
                  left: `${(xAt(index, dates.length) / WIDTH) * 100}%`,
                }}
                className={cn(
                  "absolute top-0 -translate-x-1/2 rounded px-0.5 hover:text-text-secondary",
                  index === focus && "text-text-secondary",
                  KM_FOCUS,
                )}
              >
                {dayName(date).split(" ")[0]}
              </button>
            ))}
          </div>
        </div>
      </div>
      {truncated && (
        <p className="text-xs text-text-tertiary">
          The oldest sends were cut to keep this fast, so chats and rules may be
          low.
        </p>
      )}
      <table id={tableId} className="sr-only">
        <caption>Your last 7 days, by day</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            {series.map((line) => (
              <th key={line.key} scope="col">
                {line.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dates.map((date, index) => (
            <tr key={date}>
              <th scope="row">{dayName(date)}</th>
              {series.map((line) => (
                <td key={line.key}>
                  {line.values === null
                    ? (line.pending ?? "Unknown")
                    : format(line.values[index] ?? 0)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * The section on Home. Nothing while the counts load, on an error, or when
 * the whole week is zero: a row of flat lines says nothing.
 */
export function MemoryWeekLine(): React.ReactElement | null {
  const { data } = useMemoryWeek();
  const dates = useMemo(() => data?.days.map((day) => day.date) ?? [], [data]);
  const tokens = useWeekTokens(dates);
  const cannot = cannotCountTokens();
  if (!data) return null;
  const pending =
    cannot ??
    (tokens.isError
      ? "Could not read the chats on this computer."
      : tokens.data
        ? null
        : "Reading this week's chats");
  const series = weekSeries(data.days, tokens.data?.byDay ?? null, pending);
  const any = series.some((line) => line.values?.some((value) => value > 0));
  if (!any) return null;
  return (
    <MemoryWeekChart dates={dates} series={series} truncated={data.truncated} />
  );
}
