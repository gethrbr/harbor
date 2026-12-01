// Running-total charts for the Impact Overview.
//
// A running total is the honest way to show work piling up: every point is a
// real count, and the line only ever climbs, so a window with three busy days
// still reads as progress instead of a mostly empty bar chart. House rule:
// one accent (`--chart-accent`) for the series that is the point, grey for the
// one beside it, recessive grid, a tooltip on hover.

import { useId, useMemo } from "react";

import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";

import { StatValue } from "@/components/shared/stat-row";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";

import { firstActiveIndex, runningTotal } from "./impact-copy";
import { ChartCard } from "../_components/insights-charts";

const ACCENT = "hsl(var(--chart-accent))";
const GREY = "hsl(var(--neutral-400))";

const COMPACT = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

/**
 * A small running-total line under a tile's number. Decorative: the number
 * beside it says the same thing, so it is hidden from screen readers.
 */
export function Sparkline({
  daily,
}: {
  daily: readonly number[];
}): React.ReactElement | null {
  const gradientId = useId();
  const points = useMemo(() => {
    const start = firstActiveIndex(daily) ?? 0;
    return runningTotal(daily.slice(start));
  }, [daily]);
  const top = points[points.length - 1] ?? 0;
  if (points.length < 2 || top === 0) return null;

  const width = 120;
  const height = 32;
  const pad = 2;
  const x = (i: number): number =>
    pad + (i / (points.length - 1)) * (width - 2 * pad);
  const y = (v: number): number =>
    height - pad - (v / top) * (height - 2 * pad);
  const line = points
    .map(
      (v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`,
    )
    .join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(1)},${height} L${x(0).toFixed(1)},${height} Z`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="h-8 w-full"
      aria-hidden
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={ACCENT} stopOpacity={0.22} />
          <stop offset="100%" stopColor={ACCENT} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path
        d={line}
        fill="none"
        stroke={ACCENT}
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export interface RunningSeries {
  key: string;
  label: string;
  /** Daily counts, one per entry in `dates`. */
  daily: readonly number[];
  /** The accent marks the series that is the point; the rest are grey. */
  accent?: boolean;
}

function dayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * A running-total area chart: one or two series on one axis, both counts of
 * the same kind of thing. The headline is the final total, the number the line
 * climbs to.
 */
export function RunningTotalChart({
  title,
  meta,
  dates,
  series,
  headline,
  footer,
  className,
}: {
  title: string;
  meta?: React.ReactNode;
  dates: readonly string[];
  series: readonly RunningSeries[];
  headline: { value: number; label: string };
  footer?: React.ReactNode;
  className?: string;
}): React.ReactElement | null {
  const gradientId = useId().replace(/:/g, "");
  // Start the day before the first count; the meta line says so.
  const start = useMemo(
    () => firstActiveIndex(...series.map((s) => s.daily)),
    [series],
  );
  const data = useMemo(() => {
    if (start === null) return [];
    const totals = series.map((s) => runningTotal(s.daily.slice(start)));
    return dates.slice(start).map((date, i) => {
      const row: Record<string, string | number> = { label: dayLabel(date) };
      series.forEach((s, j) => {
        row[s.key] = totals[j][i] ?? 0;
      });
      return row;
    });
  }, [dates, series, start]);
  const config = useMemo<ChartConfig>(
    () =>
      Object.fromEntries(
        series.map((s) => [
          s.key,
          { label: s.label, color: s.accent ? ACCENT : GREY },
        ]),
      ),
    [series],
  );
  if (start === null || data.length < 2) return null;
  const trimmed = start > 0;
  const shownMeta = trimmed ? `since ${dayLabel(dates[start])}` : meta;

  const summary = `${title}: ${series
    .map((s) => `${s.label} ${runningTotal(s.daily).at(-1) ?? 0}`)
    .join(", ")} over ${data.length} days`;
  // The grey series sits behind, so the accent line is drawn last, on top.
  const ordered = [...series].sort(
    (a, b) => Number(a.accent) - Number(b.accent),
  );

  return (
    <ChartCard
      title={title}
      meta={shownMeta}
      footer={footer}
      className={className}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <span className="flex items-baseline gap-2">
            <StatValue>{headline.value.toLocaleString()}</StatValue>
            <span className="text-xs text-text-tertiary">{headline.label}</span>
          </span>
          {series.length > 1 ? (
            <span className="flex items-center gap-3 text-xs text-text-tertiary">
              {series.map((s) => (
                <span key={s.key} className="flex items-center gap-1.5">
                  <span
                    className="h-0.5 w-3 rounded-full"
                    style={{ background: s.accent ? ACCENT : GREY }}
                  />
                  {s.label}
                </span>
              ))}
            </span>
          ) : null}
        </div>
        <ChartContainer
          config={config}
          className="h-[200px] w-full [&_.recharts-surface:focus-visible]:outline-ring"
        >
          <AreaChart
            accessibilityLayer
            aria-label={summary}
            data={data}
            margin={{ top: 8, right: 8, left: 0 }}
          >
            <defs>
              <linearGradient
                id={`${gradientId}-fill`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={ACCENT} stopOpacity={0.2} />
                <stop offset="100%" stopColor={ACCENT} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              minTickGap={32}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              width={36}
              allowDecimals={false}
              tickFormatter={(value: number) => COMPACT.format(value)}
            />
            <ChartTooltip
              cursor={{ stroke: "hsl(var(--border))" }}
              content={<ChartTooltipContent />}
            />
            {ordered.map((s) => (
              <Area
                key={s.key}
                dataKey={s.key}
                type="monotone"
                stroke={`var(--color-${s.key})`}
                strokeWidth={2}
                fill={s.accent ? `url(#${gradientId}-fill)` : "transparent"}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 2, stroke: "hsl(var(--card))" }}
                isAnimationActive={false}
              />
            ))}
          </AreaChart>
        </ChartContainer>
      </div>
    </ChartCard>
  );
}
