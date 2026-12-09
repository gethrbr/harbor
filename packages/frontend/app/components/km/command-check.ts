import { thisComputer } from "@/lib/platform-words";
/**
 * "Would this be stopped?": what the desktop app's `checkCommand()` answers
 * (`harbor check --json`, the CLI's own matcher on this Mac's rules), said in
 * one or two lines. Nothing here matches a command itself.
 */

/** One rule `harbor check` matched, and what the agent would read (desktop `bridge.ts`). */
export interface CommandMatch {
  rule: string;
  /** `observe` counts the call and lets it run; `hold` and `block` stop it. */
  mode: "observe" | "hold" | "block";
  told: string;
}

/** `harbor check` in one project. */
export interface ProjectCheck {
  project: string;
  /** Whether this Mac stops commands at all. */
  guardOn: boolean;
  matches: CommandMatch[];
}

/** The desktop app's answer to `checkCommand()`. */
export type CheckReply =
  | { ok: true; projects: ProjectCheck[] }
  | { ok: false; error: string };

/** The bridge call the box uses; absent on a desktop app from before it. */
export interface CheckBridge {
  checkCommand?(command: string, projectId: string | null): Promise<CheckReply>;
}

/** Why the box is off in a plain browser, and what to do about it. */
export const CHECK_IN_APP_HINT =
  "Checking a command needs the Harbor desktop app. Open it to do this.";

/** One line of the answer: the verdict, and what the agent is told when it is stopped. */
export interface CheckLine {
  /** Which projects this line is about; empty when every project asked agrees. */
  where: string;
  verdict: string;
  told: string | null;
}

/** "stocks", "stocks and shop", "stocks, shop and 3 more". */
function namesOf(projects: readonly string[]): string {
  if (projects.length <= 2) return projects.join(" and ");
  if (projects.length === 3) {
    return `${projects[0]}, ${projects[1]} and ${projects[2]}`;
  }
  return `${projects[0]}, ${projects[1]} and ${projects.length - 2} more`;
}

/** What the agent reads, on one line: the hook's text has blank lines between its parts. */
function oneLine(told: string): string {
  return told.replace(/\s+/g, " ").trim();
}

function lineFor(
  check: ProjectCheck,
  nameOf: (rule: string) => string,
): Omit<CheckLine, "where"> {
  const stopping = check.matches.filter((match) => match.mode !== "observe");
  const first = stopping[0];
  if (first === undefined) {
    const counted = check.matches[0];
    return {
      verdict: counted
        ? `Nothing stops this. ${nameOf(counted.rule)} only counts it and lets it run.`
        : "Nothing stops this.",
      told: null,
    };
  }
  const name = nameOf(first.rule);
  if (!check.guardOn) {
    return {
      verdict: `Nothing stops this: stopping commands is turned off on ${thisComputer()}. ${name} would stop it. Run harbor doctor in your terminal for the fix.`,
      told: null,
    };
  }
  const others =
    stopping.length > 1
      ? ` and ${stopping.length - 1} more ${stopping.length === 2 ? "rule" : "rules"}`
      : "";
  const told = oneLine(first.told);
  return {
    verdict:
      first.mode === "hold"
        ? `Stopped by ${name}${others} until you allow it.`
        : `Stopped by ${name}${others}.`,
    told: told === "" ? null : told,
  };
}

/**
 * The answer as lines: one when every project asked agrees (the usual case,
 * and always with one project picked), otherwise one per different answer,
 * each naming its projects.
 */
export function checkLines(
  projects: readonly ProjectCheck[],
  nameOf: (rule: string) => string = (rule) => rule,
): CheckLine[] {
  const groups = new Map<
    string,
    { line: Omit<CheckLine, "where">; names: string[] }
  >();
  for (const check of projects) {
    const line = lineFor(check, nameOf);
    const key = `${line.verdict}\n${line.told ?? ""}`;
    const group = groups.get(key);
    if (group) group.names.push(check.project);
    else groups.set(key, { line, names: [check.project] });
  }
  return [...groups.values()].map(({ line, names }) => ({
    where: groups.size === 1 ? "" : namesOf(names),
    ...line,
  }));
}
