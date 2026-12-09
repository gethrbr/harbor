/**
 * `harbor doctor` at the top of Settings, Coding agents: one quiet line that
 * says whether Harbor is working, a "Check again" button, and the things that
 * need a look under it. The answer is the desktop app's `doctor()`, which runs
 * the CLI's own `harbor doctor --json` and changes nothing. In a plain browser
 * the line stays, with its button off.
 */
import { useQuery } from "@tanstack/react-query";

import {
  HEALTH_IN_APP_HINT,
  healthProblems,
  healthSummary,
  type HealthProblem,
} from "@/components/km/doctor-health";
import { LockedHint } from "@/components/km/locked-hint";
import { useMainCapabilities } from "@/components/km/project-menu";
import type { SetupReport } from "@/components/km/setup-checks";
import { Button } from "@/components/ui/button";
import { plainIpcText, RESTART_HARBOR } from "@/lib/desktop-ipc";

const HEALTH_KEY = ["km", "doctor-health"] as const;

/** Why the check cannot run here, or null when it can. */
function useLockedWhy(): string | null {
  const capabilities = useMainCapabilities();
  const bridge = typeof window === "undefined" ? undefined : window.harbor;
  if (!bridge) return HEALTH_IN_APP_HINT;
  if (!bridge.doctor || capabilities === "failed") return RESTART_HARBOR;
  if (Array.isArray(capabilities) && !capabilities.includes("doctor")) {
    return RESTART_HARBOR;
  }
  return null;
}

async function askDoctor(): Promise<SetupReport> {
  const bridge = window.harbor;
  const doctor = bridge?.doctor?.bind(bridge);
  if (!doctor) throw new Error(RESTART_HARBOR);
  return doctor();
}

function Problem({ problem }: { problem: HealthProblem }): React.ReactElement {
  return (
    <li className="text-xs text-text-secondary">
      <span className="font-medium text-text-primary">{problem.title}.</span>{" "}
      {problem.sub}
      {problem.command && (
        <>
          {" "}
          Run{" "}
          <code className="font-mono text-xs text-text-primary">
            {problem.command}
          </code>{" "}
          in your terminal.
        </>
      )}
      {problem.fix && <> To fix it: {problem.fix}.</>}
    </li>
  );
}

export function HarborHealth(): React.ReactElement {
  const lockedWhy = useLockedWhy();
  const capabilities = useMainCapabilities();
  const {
    data: report,
    error,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: HEALTH_KEY,
    queryFn: askDoctor,
    // Not before the app says which calls it answers: an older one has no doctor.
    enabled: lockedWhy === null && capabilities !== null,
    // A look at Settings checks once; "Check again" is the way to ask twice.
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const problems = report && !error ? healthProblems(report) : [];
  const failed =
    error instanceof Error
      ? plainIpcText(error.message) ||
        "Harbor could not run its check. Try again, or run harbor doctor in your terminal."
      : null;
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
    <section aria-label="Is Harbor working" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4">
        <p
          role="status"
          aria-live="polite"
          className={
            report && lockedWhy === null && !isFetching && failed === null
              ? "text-xs font-medium text-text-primary"
              : "text-xs text-text-secondary"
          }
        >
          {status}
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
            className="h-7 flex-none px-2.5 text-xs"
            onClick={() => {
              // The query keeps the failure: the line above says what went wrong.
              void refetch();
            }}
          >
            Check again
          </Button>
        </LockedHint>
      </div>
      {!isFetching && problems.length > 0 && (
        <ul className="flex flex-col gap-1.5 border-t border-border pt-2">
          {problems.map((problem) => (
            <Problem key={problem.id} problem={problem} />
          ))}
        </ul>
      )}
    </section>
  );
}
