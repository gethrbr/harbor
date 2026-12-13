/**
 * The memory meter: does memory pay? Three counts Harbor already keeps,
 * over the last 30 days with the last 7 beside them. Shown on Home and at the
 * top of Memory > Learnings. Every definition is in the backend's
 * `memory-meter.service.ts`; the words here say what each one counts.
 *
 * It shows nothing while loading, on an error, or when all three are zero over
 * 30 days: a row of zeros says nothing a new install does not already say.
 */
import { Link } from "react-router";

import { type Stat, StatRow } from "@/components/shared/stat-row";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type MemoryMeter,
  type MemoryMeterWindow,
  useMemoryMeter,
} from "@/lib/api/memory-meter";
import { cn } from "@/lib/utils";

import { knowledgePath, KM_PATHS } from "./paths";

/** Which page the meter sits on, so no figure links to the page it is on. */
export type MeterPlace = "home" | "learnings";

const HOME_PATH = "/home";

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function stopsOf(reading: MemoryMeterWindow): number {
  return reading.mistakesBlocked.denied + reading.mistakesBlocked.asked;
}

function learnedOf(reading: MemoryMeterWindow): number {
  return (
    reading.correctionsLearned.captures + reading.correctionsLearned.preferences
  );
}

/** The value is 30 days; this line says so and gives the last 7 beside it. */
function weekLine(count: number): string {
  return `30 days, ${count.toLocaleString("en-US")} in the last 7`;
}

/**
 * The meter's three readings, or null when there is nothing to show (no
 * 30-day window, or all three zero over it). Pure, for its test.
 */
export function meterStats(
  meter: MemoryMeter,
  place: MeterPlace,
): Stat[] | null {
  const week = meter.windows.find((reading) => reading.days === 7);
  const month = meter.windows.find((reading) => reading.days === 30);
  if (!week || !month) return null;
  const repeated = month.rulesRepeated;
  const stops = stopsOf(month);
  const learned = learnedOf(month);
  if (repeated + stops + learned === 0) return null;

  return [
    {
      label: "Rules repeated for you",
      value: repeated.toLocaleString("en-US"),
      detail: weekLine(week.rulesRepeated),
      info:
        "Times Harbor gave an agent a rule an earlier session already had, so you did not have to say it again. " +
        "Rules sent to every session by design are not counted, and a rule sent is not proof the agent read it." +
        (meter.truncated
          ? " The oldest sends were cut to keep this fast, so it may be low."
          : ""),
      action:
        place === "home"
          ? undefined
          : { label: "Where they came back", to: HOME_PATH },
    },
    {
      label: "Mistakes blocked",
      value: stops.toLocaleString("en-US"),
      detail: weekLine(stopsOf(week)),
      info:
        `Calls Harbor's guard stopped in the last 30 days: ${month.mistakesBlocked.denied.toLocaleString("en-US")} refused ` +
        `and ${month.mistakesBlocked.asked.toLocaleString("en-US")} held for your OK. ` +
        "Calls you let through with allow-once, and rules that only watch, are not counted.",
      action: { label: "Blocked commands", to: KM_PATHS.blocked },
    },
    {
      label: "Corrections learned",
      value: learned.toLocaleString("en-US"),
      detail: weekLine(learnedOf(week)),
      info:
        `What Harbor wrote down from your sessions in the last 30 days: ${plural(month.correctionsLearned.captures, "learning", "learnings")} ` +
        `and ${plural(month.correctionsLearned.preferences, "preference", "preferences")}. Ones you undid are not counted.`,
      action:
        place === "learnings"
          ? undefined
          : { label: "Learnings", to: knowledgePath("learnings") },
    },
  ];
}

/**
 * The meter as one quiet line of numbers, for a list page (Learnings): the
 * list is the content, so the three readings sit under its toolbar in 12px
 * meta, not as three hero tiles (2026-12-12 page pass). Each number keeps its
 * week figure and its "what does this count" on hover or focus, and its way
 * out as a link.
 */
export function MemoryMeterLine({
  place,
  className,
}: {
  place: MeterPlace;
  className?: string;
}): React.ReactElement | null {
  const { data } = useMemoryMeter();
  const stats = data ? meterStats(data, place) : null;
  if (!stats) return null;
  return (
    <TooltipProvider delayDuration={300}>
      <section
        aria-label="What memory saved you, last 30 days"
        className={cn(
          "flex flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs leading-4 text-text-tertiary",
          className,
        )}
      >
        {stats.map((stat, index) => {
          const words = (
            <>
              <span data-num className="font-medium text-text-secondary">
                {stat.value}
              </span>{" "}
              {stat.label.charAt(0).toLowerCase() + stat.label.slice(1)}
            </>
          );
          const hint = [stat.detail, stat.info].filter(Boolean).join(". ");
          return (
            <span key={stat.label} className="inline-flex items-center gap-1.5">
              {index > 0 && <span aria-hidden>·</span>}
              <Tooltip>
                <TooltipTrigger asChild>
                  {stat.action ? (
                    <Link
                      to={stat.action.to}
                      aria-label={`${stat.value} ${stat.label}. ${stat.action.label}`}
                      className="rounded-sm outline-none transition-colors duration-fast hover:text-text-primary focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {words}
                    </Link>
                  ) : (
                    <button
                      type="button"
                      className="cursor-default rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {words}
                    </button>
                  )}
                </TooltipTrigger>
                <TooltipContent className="max-w-[320px]">
                  {hint}
                </TooltipContent>
              </Tooltip>
            </span>
          );
        })}
        <span aria-hidden>·</span>
        <span>last 30 days</span>
      </section>
    </TooltipProvider>
  );
}

/** The meter as one divided strip; nothing when there is nothing to show. */
export function MemoryMeterStrip({
  place,
  className,
}: {
  place: MeterPlace;
  className?: string;
}): React.ReactElement | null {
  const { data } = useMemoryMeter();
  const stats = data ? meterStats(data, place) : null;
  if (!stats) return null;
  return (
    <section aria-label="What memory saved you, last 30 days">
      <StatRow stats={stats} className={cn("rounded-lg", className)} />
    </section>
  );
}
