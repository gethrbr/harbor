/**
 * `harbor doctor` at the top of Settings, Coding agents: one line that says
 * whether Harbor is working, a "Check again" button, a row for each thing
 * you must act on, and a quiet Usage line. The answer is the desktop app's
 * `doctor()`, which runs the CLI's own `harbor doctor --json` and changes
 * nothing. In a plain browser the line stays, with its button off.
 *
 * Each row is a short bold phrase, one line of why, and the fix at the right:
 * the command with a Copy button, or doctor's fix in words.
 */
import {
  healthReport,
  healthSummary,
  type HealthProblem,
} from "@/components/km/doctor-health";
import { useDoctorReport } from "@/components/km/doctor-query";
import { LockedHint } from "@/components/km/locked-hint";
import { timeLabel } from "@/components/km/model";
import { TerminalLine } from "@/components/km/terminal-line";
import { Button } from "@/components/ui/button";
import { plainIpcText } from "@/lib/desktop-ipc";
import {
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

function Problem({ problem }: { problem: HealthProblem }): React.ReactElement {
  return (
    <SettingsRow
      as="li"
      label={problem.title}
      description={
        problem.fix ? `${problem.sub} To fix it: ${problem.fix}.` : problem.sub
      }
      control={
        problem.command ? (
          <TerminalLine command={problem.command} lead="Run" />
        ) : undefined
      }
    />
  );
}

export function HarborHealth(): React.ReactElement {
  const {
    lockedWhy,
    query: { data: report, error, isFetching, refetch, dataUpdatedAt },
  } = useDoctorReport();

  const { problems, usage } =
    report && !error ? healthReport(report) : { problems: [], usage: [] };
  const failed =
    error instanceof Error
      ? plainIpcText(error.message) ||
        "Harbor could not run its check. Try again, or run harbor doctor in your terminal."
      : null;
  const answered =
    report !== undefined &&
    lockedWhy === null &&
    !isFetching &&
    failed === null;
  const status =
    lockedWhy !== null
      ? lockedWhy
      : isFetching
        ? "Checking that Harbor is working"
        : failed !== null
          ? failed
          : report
            ? healthSummary(problems.length)
            : "Checking that Harbor is working";

  return (
    // A settings card with no heading: the status line is its title.
    // Usage is not a problem, so not a row: one quiet line under the card,
    // and a card with nothing to fix stays one line.
    <SettingsSection
      label="Is Harbor working"
      footnote={
        answered && usage.length > 0 ? `Usage: ${usage.join(" ")}` : undefined
      }
    >
      <div className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
        <p className="flex min-w-0 items-baseline gap-2 text-xs">
          <span
            role="status"
            aria-live="polite"
            className={
              answered ? "font-medium text-text-primary" : "text-text-secondary"
            }
          >
            {status}
          </span>
          {answered && dataUpdatedAt > 0 && (
            <span className="text-text-tertiary">
              Checked at {timeLabel(new Date(dataUpdatedAt).toISOString())}
            </span>
          )}
        </p>
        <LockedHint
          locked={lockedWhy !== null}
          hint={lockedWhy ?? ""}
          className="inline-flex flex-none"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={lockedWhy !== null || isFetching}
            onClick={() => {
              // The query keeps the failure: the line above says what went wrong.
              void refetch();
            }}
          >
            Check again
          </Button>
        </LockedHint>
      </div>
      {answered && problems.length > 0 && (
        <ul
          aria-label="What needs you"
          className="flex flex-col divide-y divide-border"
        >
          {problems.map((problem) => (
            <Problem key={problem.id} problem={problem} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
