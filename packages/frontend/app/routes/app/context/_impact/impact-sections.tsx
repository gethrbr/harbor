// The Impact Overview's sections. Data: `useImpact` (`lib/api/impact.ts`).
//
// House chart rule: numbers lead, marks are grey, and one `--chart-accent`
// marks the point (here, reuse). Layout rules: captions wrap rather than
// truncate; a chart with fewer than four active
// buckets becomes a short list; long lists open three rows at a time; the
// earlier window is stated as a number, never as a red delta.

import { useMemo, useState } from "react";

import {
  ArrowRight,
  ArrowUpRight,
  BookmarkPlus,
  ChevronDown,
  Minus,
  RotateCcw,
  Send,
  Sparkles,
} from "lucide-react";
import { Link } from "react-router";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import { MetricInfo } from "@/components/shared/metric-info";
import { StatValue } from "@/components/shared/stat-row";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import type {
  Impact,
  ImpactJourney,
  JourneyStep,
  SeriesPoint,
  TopKnowledgeRow,
} from "@/lib/api/impact";
import {
  CONTEXT_REVIEW_PATH,
  LIBRARY_PATH,
  rulePath,
} from "@/lib/constants/routes";
import { FACT_LABEL } from "@/lib/edition-copy";
import { cn } from "@/lib/utils";

import { RunningTotalChart, Sparkline } from "./impact-charts";
import {
  type ChangeDirection,
  daysAgoLabel,
  HIGHLIGHT_TITLE,
  highlightFacts,
  type MetricTile,
  originLabel,
  plural,
  previousLine,
  shortDate,
  vendorList,
  vendorName,
} from "./impact-copy";
import { ChartCard } from "../_components/insights-charts";

const KIND_LABEL: Record<string, string> = {
  CONVENTION: "Rule",
  FACT: FACT_LABEL,
};

const ACCENT = "hsl(var(--chart-accent))";

const COMPACT = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** "1.2K" on an axis, so a four-digit tick never clips. */
function compactNumber(value: number): string {
  return COMPACT.format(value);
}

export function SectionTitle({
  title,
  action,
}: {
  title: string;
  action?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      {/* 14/20 semibold: the section head Threads' side panel and Home's
          "Your last 7 days" use, so one page has one heading size. */}
      <h2 className="text-sm font-semibold leading-5 text-text-primary">
        {title}
      </h2>
      {action}
    </div>
  );
}

const DIRECTION_ICON: Record<ChangeDirection, typeof Minus> = {
  up: ArrowUpRight,
  flat: Minus,
};

export function MetricTiles({
  tiles,
  windowDays,
}: {
  tiles: readonly MetricTile[];
  windowDays: number;
}): React.ReactElement | null {
  if (tiles.length === 0) return null;
  return (
    <dl
      className={cn(
        "grid grid-cols-1 gap-px overflow-clip rounded-2xl border border-border bg-border sm:grid-cols-2",
        tiles.length >= 4 ? "xl:grid-cols-4" : "lg:grid-cols-3",
      )}
    >
      {tiles.map((tile) => {
        const before = previousLine(tile.value, tile.previous, windowDays);
        const Icon = before ? DIRECTION_ICON[before.direction] : null;
        return (
          <div
            key={tile.key}
            className="flex min-w-0 flex-col gap-3 bg-card px-5 py-4"
          >
            <dt className="flex items-center gap-1.5 text-sm text-text-secondary">
              {tile.label}
              <MetricInfo tooltip={tile.info} label={`About ${tile.label}`} />
            </dt>
            <dd className="flex flex-1 flex-col gap-1.5">
              <StatValue size="hero">{tile.value.toLocaleString()}</StatValue>
              <span className="text-xs leading-snug text-text-tertiary">
                {tile.caption}
              </span>
              <span className="mt-auto flex flex-col gap-1.5 pt-1">
                {tile.daily ? <Sparkline daily={tile.daily} /> : null}
                {before && Icon ? (
                  <span
                    className={cn(
                      "flex items-center gap-1 text-xs tabular-nums",
                      before.direction === "up"
                        ? "text-text-secondary"
                        : "text-text-tertiary",
                    )}
                  >
                    <Icon
                      className={cn(
                        "size-3 shrink-0",
                        before.direction === "up" &&
                          "text-[hsl(var(--chart-accent))]",
                      )}
                      aria-hidden
                    />
                    {before.text}
                  </span>
                ) : null}
              </span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function BiggestWin({
  impact,
}: {
  impact: Impact;
}): React.ReactElement | null {
  const { highlight } = impact;
  if (!highlight) return null;
  return (
    <Link
      to={rulePath(highlight.atom.entityId)}
      className="group flex h-full min-w-0 flex-col gap-4 rounded-2xl border border-border bg-card px-5 py-5 transition-colors duration-fast ease-apple hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex items-center gap-2 text-xs text-text-secondary">
        <span
          className="flex size-6 items-center justify-center rounded-full"
          style={{
            background: `hsl(var(--chart-accent) / 0.14)`,
            color: ACCENT,
          }}
        >
          <Sparkles className="size-3.5" aria-hidden />
        </span>
        Biggest win · {HIGHLIGHT_TITLE[highlight.kind]}
        <ArrowRight
          className="ml-auto size-4 shrink-0 text-text-tertiary transition-transform duration-fast ease-apple group-hover:translate-x-0.5"
          aria-hidden
        />
      </span>
      <span className="line-clamp-3 text-lg leading-snug text-text-primary">
        {highlight.atom.label}
      </span>
      <span className="mt-auto grid grid-cols-2 gap-4 border-t border-border pt-4">
        <span className="flex flex-col gap-1">
          <StatValue>{highlight.sessions.toLocaleString()}</StatValue>
          <span className="text-xs text-text-tertiary">
            {highlight.sessions === 1 ? "session" : "sessions"} this window
          </span>
        </span>
        <span className="flex flex-col gap-1">
          <StatValue>{highlight.ageDays.toLocaleString()}</StatValue>
          <span className="text-xs text-text-tertiary">
            {highlight.ageDays === 1 ? "day" : "days"} since it was saved
          </span>
        </span>
      </span>
      <ul className="flex flex-wrap gap-1.5">
        {highlightFacts(highlight).map((fact) => (
          <li
            key={fact}
            className="rounded-full border border-border px-2.5 py-1 text-xs tabular-nums text-text-secondary"
          >
            {fact}
          </li>
        ))}
      </ul>
    </Link>
  );
}

function stepTitle(step: JourneyStep): string {
  switch (step.type) {
    case "learned":
      return originLabel(step.origin);
    case "first_delivered":
      return step.vendor === "unknown"
        ? "First sent to an agent"
        : `First sent to ${vendorName(step.vendor)}`;
    case "recalled":
      return step.vendor === "unknown"
        ? "Recalled in a later session"
        : `Recalled in ${vendorName(step.vendor)}`;
  }
}

function stepDetail(step: JourneyStep): string | null {
  if (step.type !== "recalled") return null;
  const parts: string[] = [];
  if (step.sessionsBetween > 0) {
    parts.push(
      `${plural(step.sessionsBetween, "session", "sessions")} between`,
    );
  }
  if (step.cited) parts.push("agent said it used it");
  return parts.length > 0 ? parts.join(" · ") : null;
}

const STEP_ICON: Record<JourneyStep["type"], typeof Minus> = {
  learned: BookmarkPlus,
  first_delivered: Send,
  recalled: RotateCcw,
};

const DAY_MS = 86_400_000;

/** "218 days" between two stops, or null when they fall on the same day. */
function gapLabel(from: string, to: string): string | null {
  const days = Math.round(
    (new Date(to).getTime() - new Date(from).getTime()) / DAY_MS,
  );
  if (days <= 0) return null;
  return plural(days, "day", "days");
}

/**
 * One journey as a stepper: saved, first sent, recalled. Each stop is an
 * icon centred over its words, and the line between two stops carries the
 * time that passed, so the row reads left to right as a story.
 */
function JourneyRow({
  journey,
}: {
  journey: ImpactJourney;
}): React.ReactElement {
  return (
    <li>
      <Link
        to={rulePath(journey.atom.entityId)}
        className="flex min-w-0 flex-col gap-4 rounded-xl px-3 py-4 transition-colors duration-fast ease-apple hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex items-baseline justify-between gap-4">
          <span className="line-clamp-1 text-sm text-text-primary">
            {journey.atom.label}
          </span>
          <span className="shrink-0 text-xs tabular-nums text-text-tertiary">
            back after {plural(journey.spanDays, "day", "days")}
          </span>
        </span>
        <ol
          className="grid"
          style={{
            gridTemplateColumns: `repeat(${journey.steps.length}, minmax(0, 1fr))`,
          }}
        >
          {journey.steps.map((step, index) => {
            const last = index === journey.steps.length - 1;
            const next = journey.steps[index + 1];
            const gap = next ? gapLabel(step.at, next.at) : null;
            const detail = stepDetail(step);
            const Icon = STEP_ICON[step.type];
            return (
              <li
                key={`${step.type}-${step.at}`}
                className="relative flex min-w-0 flex-col items-center gap-1.5 px-2 text-center"
              >
                {next ? (
                  // Centre of this stop to centre of the next one.
                  <span
                    aria-hidden
                    className="absolute left-1/2 top-3 h-px w-full bg-neutral-200"
                  />
                ) : null}
                {gap ? (
                  <span className="absolute left-full top-3 z-10 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap bg-card px-1.5 text-2xs tabular-nums text-text-tertiary">
                    {gap}
                  </span>
                ) : null}
                <span
                  className={cn(
                    "relative z-10 flex size-6 items-center justify-center rounded-full border",
                    last
                      ? "border-transparent text-card"
                      : "border-border bg-card text-text-tertiary",
                  )}
                  style={last ? { background: ACCENT } : undefined}
                >
                  <Icon className="size-3" aria-hidden />
                </span>
                <span className="text-xs text-text-secondary">
                  {stepTitle(step)}
                </span>
                <span className="text-xs tabular-nums text-text-tertiary">
                  {shortDate(step.at)}
                </span>
                {detail ? (
                  <span className="text-xs text-text-tertiary">{detail}</span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </Link>
    </li>
  );
}

const JOURNEYS_SHOWN = 3;

export function KnowledgeJourneys({
  journeys,
}: {
  journeys: readonly ImpactJourney[];
}): React.ReactElement {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? journeys : journeys.slice(0, JOURNEYS_SHOWN);
  const hidden = journeys.length - shown.length;
  return (
    <ChartCard
      title="Knowledge journeys"
      meta="a rule you saved once, coming back on its own"
      bodyClassName="px-2 pb-2 pt-1"
    >
      {journeys.length === 0 ? (
        <p className="px-3 py-6 text-sm text-text-tertiary">
          A journey appears when a rule reaches a second session. Nothing has
          come back in this window yet.
        </p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border">
            {shown.map((journey) => (
              <JourneyRow key={journey.atom.atomId} journey={journey} />
            ))}
          </ul>
          {journeys.length > JOURNEYS_SHOWN ? (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
              className="mx-3 mb-1 mt-1 flex items-center gap-1 self-start rounded-md py-1 text-xs text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronDown
                className={cn(
                  "size-3.5 transition-transform duration-fast ease-apple",
                  expanded && "rotate-180",
                )}
                aria-hidden
              />
              {expanded ? "Show fewer" : `Show ${hidden} more`}
            </button>
          ) : null}
        </>
      )}
    </ChartCard>
  );
}

export interface ChartBucket {
  label: string;
  /** Deliveries that were a rule's first session. */
  firstTime: number;
  reused: number;
}

/** Daily up to a month, weekly past it: 90 daily bars are noise. */
export function bucketSeries(series: readonly SeriesPoint[]): {
  buckets: ChartBucket[];
  unit: "day" | "week";
} {
  if (series.length <= 31) {
    return {
      unit: "day",
      buckets: series.map((point) => ({
        label: shortDate(`${point.date}T00:00:00Z`),
        firstTime: point.delivered - point.reused,
        reused: point.reused,
      })),
    };
  }
  const buckets: ChartBucket[] = [];
  for (let index = 0; index < series.length; index += 7) {
    const week = series.slice(index, index + 7);
    const delivered = week.reduce((sum, point) => sum + point.delivered, 0);
    const reused = week.reduce((sum, point) => sum + point.reused, 0);
    buckets.push({
      label: shortDate(`${week[0].date}T00:00:00Z`),
      firstTime: delivered - reused,
      reused,
    });
  }
  return { unit: "week", buckets };
}

const SERIES_CONFIG: ChartConfig = {
  reused: { label: "Reused", color: ACCENT },
  firstTime: { label: "First time", color: "hsl(var(--neutral-300))" },
};

/** Below this many active buckets a bar chart is mostly empty axis: list them. */
export const MIN_CHART_BUCKETS = 4;

function Legend(): React.ReactElement {
  return (
    <span className="flex items-center gap-3 text-xs text-text-tertiary">
      <span className="flex items-center gap-1.5">
        <span className="size-2 rounded-sm" style={{ background: ACCENT }} />
        Reused
      </span>
      <span className="flex items-center gap-1.5">
        <span className="size-2 rounded-sm bg-neutral-300" />
        First time
      </span>
    </span>
  );
}

export function KnowledgeInAction({
  impact,
}: {
  impact: Impact;
}): React.ReactElement {
  const { buckets, unit } = useMemo(
    () => bucketSeries(impact.series),
    [impact.series],
  );
  const [hovered, setHovered] = useState<number | null>(null);
  const active = buckets.filter((b) => b.firstTime + b.reused > 0);
  const { delivered, reused } = impact.metrics;
  const share =
    delivered.value > 0
      ? Math.round((reused.value / delivered.value) * 100)
      : 0;
  const summary = `${plural(delivered.value, "rule", "rules")} sent, ${share}% of them reuse, over the last ${impact.windowDays} days`;

  let body: React.ReactNode;
  if (active.length === 0) {
    body = (
      <p className="py-6 text-sm text-text-tertiary">
        No rules were sent in this window.
      </p>
    );
  } else if (active.length < MIN_CHART_BUCKETS) {
    body = (
      <ul className="flex flex-col divide-y divide-border" aria-label={summary}>
        {active.map((bucket) => {
          const total = bucket.firstTime + bucket.reused;
          return (
            <li
              key={bucket.label}
              className="flex items-center gap-3 py-2.5 text-sm"
            >
              <span className="w-24 shrink-0 tabular-nums text-text-secondary">
                {unit === "week" ? `Week of ${bucket.label}` : bucket.label}
              </span>
              <span className="flex h-1.5 flex-1 overflow-hidden rounded-full bg-neutral-100">
                <span
                  className="h-full"
                  style={{
                    width: `${(bucket.reused / total) * 100}%`,
                    background: ACCENT,
                  }}
                />
                <span
                  className="h-full bg-neutral-300"
                  style={{ width: `${(bucket.firstTime / total) * 100}%` }}
                />
              </span>
              <span className="w-40 shrink-0 text-right text-xs tabular-nums text-text-tertiary">
                {plural(total, "rule", "rules")} · {bucket.reused} reused
              </span>
            </li>
          );
        })}
      </ul>
    );
  } else {
    body = (
      <ChartContainer
        config={SERIES_CONFIG}
        className="h-[220px] w-full [&_.recharts-surface:focus-visible]:outline-ring"
        onBlur={() => setHovered(null)}
      >
        <BarChart
          accessibilityLayer
          aria-label={summary}
          data={buckets}
          margin={{ top: 8, right: 4, left: 0 }}
          barCategoryGap="30%"
          onMouseMove={(state) => setHovered(state.activeTooltipIndex ?? null)}
          onMouseLeave={() => setHovered(null)}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            minTickGap={28}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            width={36}
            allowDecimals={false}
            tickFormatter={compactNumber}
          />
          <ChartTooltip
            cursor={false}
            active={hovered === null ? false : undefined}
            content={
              <ChartTooltipContent
                labelFormatter={(label) =>
                  unit === "week" ? `Week of ${label}` : String(label)
                }
              />
            }
          />
          <Bar
            dataKey="reused"
            stackId="sent"
            fill="var(--color-reused)"
            maxBarSize={12}
            isAnimationActive={false}
          />
          <Bar
            dataKey="firstTime"
            stackId="sent"
            fill="var(--color-firstTime)"
            radius={[3, 3, 0, 0]}
            maxBarSize={12}
            isAnimationActive={false}
          />
        </BarChart>
      </ChartContainer>
    );
  }

  return (
    <ChartCard
      title="Knowledge in action"
      meta={unit === "week" ? "per week" : "per day"}
      className="h-full"
      footer="Rules sent into agent sessions. More sends is not the same as more help."
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <span className="flex items-baseline gap-2">
            <StatValue>{share}%</StatValue>
            <span className="text-xs text-text-tertiary">
              of {plural(delivered.value, "send", "sends")} were reuse
            </span>
          </span>
          <Legend />
        </div>
        {body}
      </div>
    </ChartCard>
  );
}

function TopRow({
  row,
  rank,
}: {
  row: TopKnowledgeRow;
  rank: number;
}): React.ReactElement {
  const agents = vendorList(row.vendors);
  return (
    <tr className="group">
      <td className="w-8 py-3 pr-2 text-xs tabular-nums text-text-tertiary">
        {rank}
      </td>
      <td className="max-w-0 py-3 pr-4">
        <Link
          to={rulePath(row.atom.entityId)}
          className="line-clamp-1 text-sm text-text-primary underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
          title={row.atom.label}
        >
          {row.atom.label}
        </Link>
      </td>
      <td className="hidden whitespace-nowrap py-3 pr-4 text-xs text-text-tertiary sm:table-cell">
        {KIND_LABEL[row.atom.kind] ?? "Rule"}
      </td>
      <td className="whitespace-nowrap py-3 pr-4 text-right text-sm tabular-nums text-text-primary">
        {row.sessions.toLocaleString()}
      </td>
      <td className="hidden whitespace-nowrap py-3 pr-4 text-xs text-text-secondary lg:table-cell">
        {agents || "Not recorded"}
      </td>
      <td className="hidden whitespace-nowrap py-3 pr-4 text-right text-xs tabular-nums text-text-secondary md:table-cell">
        {row.citedSessions > 0 ? row.citedSessions.toLocaleString() : "0"}
      </td>
      <td className="whitespace-nowrap py-3 text-right text-xs text-text-tertiary">
        {daysAgoLabel(row.lastUsedAt)}
      </td>
    </tr>
  );
}

function HeaderCell({
  label,
  info,
  className,
}: {
  label: string;
  info: string;
  className?: string;
}): React.ReactElement {
  return (
    <th className={cn("pb-2 pr-4 font-normal last:pr-0", className)}>
      <span className="inline-flex items-center gap-1">
        {label}
        <MetricInfo tooltip={info} label={`About ${label}`} />
      </span>
    </th>
  );
}

export function MostValuableKnowledge({
  rows,
}: {
  rows: readonly TopKnowledgeRow[];
}): React.ReactElement {
  return (
    <ChartCard
      title="Most valuable knowledge"
      meta="ranked by distinct sessions"
    >
      {rows.length === 0 ? (
        <p className="py-4 text-sm text-text-tertiary">
          Rules show up here once they reach two or more sessions.
        </p>
      ) : (
        <table className="w-full table-fixed border-collapse">
          <thead>
            <tr className="border-b border-border text-left text-xs text-text-tertiary">
              <th className="w-8 pb-2 pr-2 font-normal">
                <span className="sr-only">Rank</span>#
              </th>
              <th className="pb-2 pr-4 font-normal">Knowledge</th>
              <th className="hidden w-20 pb-2 pr-4 font-normal sm:table-cell">
                Type
              </th>
              <HeaderCell
                className="w-24 text-right"
                label="Sessions"
                info="Different agent sessions this rule was sent into in this window. A rule sent many times in one session counts once."
              />
              <HeaderCell
                className="hidden w-44 lg:table-cell"
                label="Agents"
                info="Which coding agents received it. 'Not recorded' means the session did not say which agent it was."
              />
              <HeaderCell
                className="hidden w-28 text-right md:table-cell"
                label="Agent used"
                info="Sessions where the agent named this rule in its harbor-applied sign-off. The agent's own claim, checked against what Harbor sent."
              />
              <HeaderCell
                className="w-28 text-right"
                label="Last sent"
                info="When Harbor last sent this rule into a session."
              />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row, index) => (
              <TopRow key={row.atom.atomId} row={row} rank={index + 1} />
            ))}
          </tbody>
        </table>
      )}
    </ChartCard>
  );
}

interface LookItem {
  key: string;
  count: number;
  label: string;
  to: string;
}

export function NeedsALook({
  impact,
  pendingReview,
}: {
  impact: Impact;
  /** Null when the viewer cannot review, or the count did not load. */
  pendingReview: number | null;
}): React.ReactElement | null {
  const { health } = impact;
  const items: LookItem[] = [
    {
      key: "review",
      count: pendingReview ?? 0,
      label: "waiting for review",
      to: CONTEXT_REVIEW_PATH,
    },
    {
      key: "conflicts",
      count: health.possibleConflicts,
      label: "possible conflicts",
      to: CONTEXT_REVIEW_PATH,
    },
    {
      key: "contradicted",
      count: health.contradicted,
      label: "rules the code now does differently",
      to: CONTEXT_REVIEW_PATH,
    },
    {
      key: "never",
      count: health.neverDelivered,
      label: "rules not sent in 180 days",
      to: LIBRARY_PATH,
    },
  ].filter((item) => item.count > 0);
  if (items.length === 0) return null;
  return (
    <section className="flex flex-col gap-3">
      <SectionTitle title="Needs a look" />
      <ul className="grid grid-cols-1 gap-px overflow-clip rounded-2xl border border-border bg-border sm:grid-cols-2 xl:grid-cols-4">
        {items.map((item) => (
          <li key={item.key} className="bg-card">
            <Link
              to={item.to}
              className="group flex h-full items-center gap-3 px-5 py-3.5 transition-colors duration-fast ease-apple hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <StatValue as="span">{item.count.toLocaleString()}</StatValue>
              <span className="min-w-0 flex-1 text-sm leading-snug text-text-secondary">
                {item.label}
              </span>
              <ArrowRight
                className="size-4 shrink-0 text-text-tertiary transition-transform duration-fast ease-apple group-hover:translate-x-0.5"
                aria-hidden
              />
            </Link>
          </li>
        ))}
      </ul>
      <p className="text-xs text-text-tertiary">
        A possible conflict is a detection, not a verdict. A rule nobody needed
        lately is not wrong; it may just be rare.
      </p>
    </section>
  );
}

/** Sessions helped, as a running total across the window. */
export function SessionsOverTime({
  impact,
}: {
  impact: Impact;
}): React.ReactElement | null {
  const { series, metrics, windowDays } = impact;
  return (
    <RunningTotalChart
      title="Sessions helped, adding up"
      meta={`last ${windowDays} days`}
      className="h-full"
      dates={series.map((p) => p.date)}
      series={[
        {
          key: "sessions",
          label: "Sessions helped",
          daily: series.map((p) => p.newSessions),
          accent: true,
        },
      ]}
      headline={{
        value: metrics.sessionsHelped.value,
        // The reuse count is the meter's lead figure at the top of Home.
        label: "agent sessions started with your rules",
      }}
      footer="Each session counted once, on the day Harbor first sent it a rule."
    />
  );
}

export type EarlyAction =
  | { label: string; to: string }
  | { label: string; onClick: () => void };

const ACTION_CLASS =
  "inline-flex items-center gap-1 rounded-md text-sm text-text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function EarlyActionLink({
  action,
}: {
  action: EarlyAction;
}): React.ReactElement {
  if ("to" in action) {
    return (
      <Link to={action.to} className={ACTION_CLASS}>
        {action.label}
        <ArrowRight className="size-3.5" aria-hidden />
      </Link>
    );
  }
  return (
    <button type="button" onClick={action.onClick} className={ACTION_CLASS}>
      {action.label}
      <ArrowRight className="size-3.5" aria-hidden />
    </button>
  );
}

export function EarlyState({
  title,
  body,
  action,
  secondary,
}: {
  title: string;
  body: string;
  action?: EarlyAction;
  secondary?: EarlyAction;
}): React.ReactElement {
  return (
    <section className="flex flex-col items-start gap-2 rounded-2xl border border-border bg-card px-5 py-5">
      <h3 className="text-sm font-semibold leading-5 text-text-primary">
        {title}
      </h3>
      <p className="max-w-prose text-sm text-text-secondary">{body}</p>
      {action || secondary ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-2">
          {action ? <EarlyActionLink action={action} /> : null}
          {secondary ? <EarlyActionLink action={secondary} /> : null}
        </div>
      ) : null}
    </section>
  );
}
