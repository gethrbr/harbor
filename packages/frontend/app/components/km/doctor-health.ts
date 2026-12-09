/**
 * `harbor doctor` on the Settings page: the desktop app's `doctor()` report
 * (the harbor command, Node, and `harbor doctor --json`) as one status line
 * and the things that need a look, in plain words.
 *
 * The parts first-open's "Check setup" already words (`setupRows`) are said
 * the same way here. Every other check doctor marks as a warning or a failure
 * is listed too, under a plain name, with doctor's own detail and fix.
 */
import { AGENT_LABELS, setupRows, type SetupReport } from "./setup-checks";

/** One thing that needs a look. */
export interface HealthProblem {
  id: string;
  title: string;
  /** What is wrong, as a sentence. */
  sub: string;
  /** The line to run in a terminal, when the fix is a harbor command. */
  command?: string;
  /** The fix in doctor's words, when it is not a command to run. */
  fix?: string;
}

/**
 * doctor's lines `setupRows` already words: the command line, the app, each
 * agent. The agents come from `setupRows`' own list, so a new agent is never
 * said twice (OpenCode was, 2026-12-09).
 */
const WORDED = new Set([
  "Version",
  "Local app",
  ...AGENT_LABELS.flatMap((agent) => agent.labels),
]);

/**
 * doctor's lines about the folder it ran in. The app runs it outside any
 * project, so they say nothing about this Mac's setup.
 */
const ABOUT_A_FOLDER = new Set(["This repo", "Repo", "Recording"]);

/** doctor's label for a check, in everyday words. */
const PLAIN_NAMES: Readonly<Record<string, string>> = {
  "MCP target": "Harbor's tools in your agents",
  Token: "Sign-in key",
  "Signed in": "Sign-in",
  Endpoint: "Harbor's address",
  "Recall delivery": "Rules reaching your agents",
  Guardrails: "Blocked commands",
  "Sent to harbor": "What is sent to Harbor",
  Workspace: "Your Harbor",
};

/** "installed hooks do not match" as "Installed hooks do not match." */
function sentence(detail: string): string {
  const text = detail.trim();
  if (text === "") return "Needs a look.";
  const first = text[0]!.toUpperCase() + text.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** A doctor fix as a line to paste: `harbor init  (stamps ...)` is `harbor init`. */
function commandOf(fix: string): string {
  return fix.split(/\s{2,}|\s\(/)[0]!.trim();
}

/** The things that need a look, in the order doctor checks them. */
export function healthProblems(report: SetupReport): HealthProblem[] {
  const problems: HealthProblem[] = setupRows(report)
    // A warning, or the grey row that says the agents could not be checked.
    .filter((row) => row.state === "warn" || row.id === "agents")
    .map((row) => ({
      id: row.id,
      title: row.title,
      sub: row.sub,
      ...(row.command ? { command: row.command } : {}),
    }));
  for (const [index, check] of (report.checks ?? []).entries()) {
    if (check.state !== "warn" && check.state !== "fail") continue;
    if (WORDED.has(check.label) || ABOUT_A_FOLDER.has(check.label)) continue;
    const fix = check.fix?.trim() ?? "";
    problems.push({
      id: `check:${index}:${check.label}`,
      title: PLAIN_NAMES[check.label] ?? check.label,
      sub: sentence(check.detail),
      ...(fix.startsWith("harbor ")
        ? { command: commandOf(fix) }
        : fix !== ""
          ? { fix }
          : {}),
    });
  }
  return problems;
}

/** "Harbor is working", "1 thing needs a look", "3 things need a look". */
export function healthSummary(problems: number): string {
  if (problems === 0) return "Harbor is working";
  return problems === 1
    ? "1 thing needs a look"
    : `${problems} things need a look`;
}

/** Why the check is off in a plain browser, and what to do about it. */
export const HEALTH_IN_APP_HINT =
  "Checking that Harbor works needs the Harbor desktop app. Open it, or run harbor doctor in your terminal.";
