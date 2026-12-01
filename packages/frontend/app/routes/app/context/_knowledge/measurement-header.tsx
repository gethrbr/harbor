// The line that keeps the numbers honest.
//
// Usage counts are written by a nightly job, so they are up to 24 hours old by
// design and this screen must not imply live counts. It reports what the
// payload reports (`asOf`, the `excluded` counts, `truncated`) so the
// exclusions are auditable instead of invisible.

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type AtomUsageResponse,
  type AtomUsageWindow,
} from "@/lib/api/context-overview";

export const WINDOW_LABELS: Readonly<Record<AtomUsageWindow, string>> = {
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
};

const DAY_MS = 86_400_000;

/**
 * Past this, the caption says the age instead of the time.
 *
 * It says the age, not a warning. `asOf` is the newest observation the
 * nightly job wrote, and the job writes nothing for a workspace with no new
 * sessions, so an old `asOf` is as often a quiet week as a stalled job. A
 * warning colour would cry wolf on every quiet workspace.
 */
const STALE_AFTER_MS = 2 * DAY_MS;

function formatAsOf(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "an unknown time";

  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const sameDay = now.toDateString() === date.toDateString();
  return sameDay
    ? `${time} today`
    : `${time} on ${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

/** Whole days since `iso` when it is past {@link STALE_AFTER_MS}, else `null`. */
function staleDays(iso: string, now: Date): number | null {
  const age = now.getTime() - new Date(iso).getTime();
  if (Number.isNaN(age) || age <= STALE_AFTER_MS) return null;
  return Math.floor(age / DAY_MS);
}

export function MeasurementHeader({
  data,
  isLoading,
  now = new Date(),
}: {
  data: AtomUsageResponse | undefined;
  isLoading: boolean;
  now?: Date;
}): React.ReactElement {
  const stale = data?.asOf ? staleDays(data.asOf, now) : null;

  const excludedTotal = data
    ? data.excluded.alwaysOnObservations +
      data.excluded.nonCitingSessionObservations
    : 0;

  // A caption only: one quiet line of facts about the numbers, when they were
  // measured and what they leave out.
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-text-tertiary">
      {/* Three distinct states, and collapsing any two of them tells a lie:
          still loading · measured at a time · measured and found nothing. */}
      {isLoading ? (
        <span>Loading usage…</span>
      ) : data?.asOf && stale !== null ? (
        // The age, not the time: "4 days ago" is the fact a reader needs to
        // weigh the columns, and the exact time stays on hover.
        <span
          className="whitespace-nowrap"
          title={`Measured to ${formatAsOf(data.asOf, now)}`}
        >
          Usage counted to the last session measured, {stale} days ago
        </span>
      ) : data?.asOf ? (
        <span>Usage measured to {formatAsOf(data.asOf, now)}</span>
      ) : (
        // Not "0 cited". The pipeline may simply not have run for this
        // workspace yet, and a zero would read as a verdict on the knowledge.
        <span>No measurements yet. Usage is written overnight.</span>
      )}

      {excludedTotal > 0 && data && (
        <span aria-hidden className="text-text-tertiary/60">
          ·
        </span>
      )}
      {excludedTotal > 0 && data && (
        <TooltipProvider delayDuration={200}>
          <Tooltip>
            <TooltipTrigger className="flex items-center gap-1 underline decoration-dotted decoration-text-tertiary/50 underline-offset-[3px] transition-colors hover:text-text-secondary">
              <span className="tabular-nums">
                {excludedTotal.toLocaleString()}
              </span>{" "}
              excluded
            </TooltipTrigger>
            <TooltipContent className="max-w-[320px]">
              <p className="font-medium">
                Excluded from these numbers, deliberately:
              </p>
              <ul className="mt-1 space-y-0.5">
                <li>
                  <span className="tabular-nums">
                    {data.excluded.alwaysOnObservations.toLocaleString()}
                  </span>{" "}
                  always-on observations. A pinned rule is sent regardless, so
                  counting it would rank it dead for being unconditional.
                </li>
                <li>
                  <span className="tabular-nums">
                    {data.excluded.nonCitingSessionObservations.toLocaleString()}
                  </span>{" "}
                  from sessions that cited nothing at all. Those measure the
                  session, not the rule.
                </li>
              </ul>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}

      {data?.truncated && (
        <span className="text-status-warning">
          Showing the first{" "}
          <span className="tabular-nums">
            {data.rows.length.toLocaleString()}
          </span>{" "}
          of <span className="tabular-nums">{data.total.toLocaleString()}</span>{" "}
          measured. The tail is not on this page.
        </span>
      )}
    </div>
  );
}
