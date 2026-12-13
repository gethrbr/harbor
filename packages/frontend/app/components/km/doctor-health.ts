/**
 * `harbor doctor` on the Settings page: the desktop app's `doctor()` report
 * (the harbor command, Node, and `harbor doctor --json`) as one status line,
 * the things you must act on, and a quiet line on how your rules are used.
 *
 * The parts first-open's "Check setup" already words (`setupRows`) are said
 * the same way here. Every other check doctor marks as a warning or a failure
 * is listed too, under a plain name, with doctor's own detail and fix.
 *
 * Only what asks you to do something is counted (founder, 12-13: "why there
 * are problems"): agents that share one fix are one row, the two checks about
 * another Harbor are one row, and doctor's usage numbers ("Fit", a rare missed
 * message) are not problems at all.
 */
import type { AgentId } from "@/lib/api/knowledge-contract";

import {
  AGENT_LABELS,
  setupRows,
  type SetupReport,
  type SetupRow,
} from "./setup-checks";

/** One thing you must act on. */
export interface HealthProblem {
  id: string;
  /** A short phrase: what is wrong. */
  title: string;
  /** Why it matters, as one sentence. */
  sub: string;
  /** The line to run in a terminal, when the fix is a harbor command. */
  command?: string;
  /** The fix in doctor's words, when it is not a command to run. */
  fix?: string;
}

/** What the card shows: the problems, and the usage notes that are not problems. */
export interface HealthReport {
  problems: HealthProblem[];
  /** One sentence each, for the quiet "Usage" line. Nothing to do about them. */
  usage: string[];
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

/**
 * doctor's two lines about an MCP entry that reaches another Harbor: "MCP
 * target" (the config points elsewhere) and "Other Harbor" (calls went
 * elsewhere). One cause, said once.
 */
const ANOTHER_HARBOR = new Set(["MCP target", "Other Harbor"]);

/** doctor's label for a check, in everyday words. */
const PLAIN_NAMES: Readonly<Record<string, string>> = {
  Token: "Sign-in key",
  "Signed in": "Sign-in",
  Endpoint: "Harbor's address",
  "Recall delivery": "Rules reaching your agents",
  Fit: "Rules your agents use",
  Guardrails: "Blocked commands",
  "Sent to harbor": "What is sent to Harbor",
  Workspace: "Your Harbor",
};

/**
 * "installed hooks do not match" as "Installed hooks do not match." A detail
 * that opens on an address or a path keeps its case: "Http://localhost" read
 * as a typo (12-13).
 */
function sentence(detail: string): string {
  const text = detail.trim();
  if (text === "") return "Needs a look.";
  const first = /^([a-z][a-z+.-]*:\/\/|[~/.])/.test(text)
    ? text
    : text[0]!.toUpperCase() + text.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** A doctor fix as a line to paste: `harbor init  (stamps ...)` is `harbor init`. */
function commandOf(fix: string): string {
  return fix.split(/\s{2,}|\s\(/)[0]!.trim();
}

/** "http://localhost:4100/mcp" as "localhost:4100", the part a person reads. */
function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

/** "Claude Code, Codex and Cursor". */
function listOf(names: readonly string[]): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

/** Why a message got no rules, by doctor's outcome name, in plain words. */
const MISSED_BECAUSE: Readonly<Record<string, string>> = {
  "request-failed": "Harbor could not be reached at that moment",
  timeout: "Harbor took too long to answer",
  "no-auth": "Harbor is not set up for that agent",
  "no-config": "that folder is not connected to Harbor",
  "not-allowlisted": "that folder is not connected to Harbor",
  "no-origin": "the work was outside a project",
  "context-lost": "the agent dropped them while shortening the chat",
};

/** "2,041" as 2041. */
function count(text: string): number {
  return Number(text.replace(/,/g, ""));
}

/**
 * doctor's own numbers, said as what they mean for you. Its detail lines are
 * written for Harbor's builders ("avg bundle 4.0 1616 of 1621 (100%) served
 * atoms went uncited", "request-failed×1"); a detail that does not parse
 * keeps doctor's words.
 *
 * `usage` marks a reading with nothing to do: it goes on the Usage line,
 * never into the count.
 */
function plainDetail(
  label: string,
  detail: string,
): { sub: string; fix?: string; usage: boolean } | null {
  if (label === "Fit") {
    const match = /(\d[\d,]*) of (\d[\d,]*)/.exec(detail);
    if (!match) return null;
    const sent = count(match[2]!);
    const used = Math.max(0, sent - count(match[1]!));
    return {
      // Agents do not always say when they use a rule, so this is a floor.
      sub: `Your agents said they used ${used.toLocaleString("en-US")} of the ${sent.toLocaleString("en-US")} rules Harbor sent into your chats.`,
      usage: true,
    };
  }
  if (label === "Recall delivery") {
    const total = /over (\d[\d,]*) prompts/.exec(detail);
    const healthy = /^(\d[\d,]*) of/.exec(detail.trim());
    if (!total || !healthy) return null;
    const all = count(total[1]!);
    const missed = all - count(healthy[1]!);
    if (missed <= 0) return null;
    // "request-failed×1, timeout×2": the outcomes after the last "·".
    const reasons = [...detail.matchAll(/([a-z-]+)×\d+/g)]
      .map((found) => found[1]!)
      .filter((outcome) => MISSED_BECAUSE[outcome] !== undefined);
    const why =
      reasons.length > 0 ? `, because ${MISSED_BECAUSE[reasons[0]!]}` : "";
    const once = missed / all < 0.02;
    return {
      sub: `${missed.toLocaleString("en-US")} of your last ${all.toLocaleString("en-US")} messages went to an agent without Harbor's rules${why}.${once ? "" : " Check again after your next few chats."}`,
      usage: once,
    };
  }
  return null;
}

/** How a group of agents sharing one fix is said. */
function agentsTrouble(
  command: string,
  names: readonly string[],
): { title: string; sub: string } {
  const one = names.length === 1;
  const who = one ? names[0]! : `${names.length} agents`;
  if (command === "harbor init") {
    return {
      title: `${who} ${one ? "is" : "are"} not fully set up`,
      sub: `${listOf(names)} may not get your rules.`,
    };
  }
  if (command === "harbor update") {
    return {
      title: `${who} ${one ? "has" : "have"} an old link to Harbor`,
      sub: `${listOf(names)} may not stop your blocked commands.`,
    };
  }
  return {
    title: `${who} ${one ? "needs" : "need"} a look`,
    sub: `${listOf(names)} ${one ? "is" : "are"} found, but ${one ? "its" : "their"} link to Harbor needs a look.`,
  };
}

/**
 * The agents that need a fix, one problem per fix: `harbor init` sets up
 * every agent at once, so six rows saying it read as six jobs (12-13).
 */
function agentProblems(rows: readonly SetupRow[]): HealthProblem[] {
  const byCommand = new Map<string, SetupRow[]>();
  for (const row of rows) {
    if (!row.agent || row.state !== "warn") continue;
    const command = row.command ?? "harbor doctor";
    byCommand.set(command, [...(byCommand.get(command) ?? []), row]);
  }
  return [...byCommand.entries()].map(([command, group]) => ({
    id: `agents:${command}`,
    ...agentsTrouble(
      command,
      group.map((row) => row.title),
    ),
    command,
  }));
}

/**
 * "MCP target" and "Other Harbor" as one row: what is wrong, and the way out.
 * The address comes from either line ("http://localhost:4100/mcp from
 * ~/.claude.json", "went to "harbor" (http://localhost:4100/mcp, ...)").
 */
function anotherHarborProblem(
  checks: readonly { label: string; detail: string; fix?: string }[],
): HealthProblem | null {
  if (checks.length === 0) return null;
  const target = checks.find((check) => check.label === "MCP target");
  const other = checks.find((check) => check.label === "Other Harbor");
  // "no harbor MCP server registered" is a missing entry, not another Harbor.
  if (target && !other && !/^\S+:\/\//.test(target.detail.trim())) {
    return {
      id: "another-harbor",
      title: "Harbor's tools are missing",
      sub: "Your agents have no Harbor tools, so they cannot save or search here.",
      command: target.fix ? commandOf(target.fix) : "harbor init",
    };
  }
  const url = checks
    .map((check) => /([a-z][a-z+.-]*:\/\/[^\s,)]+)/i.exec(check.detail)?.[1])
    .find(Boolean);
  const where = url ? ` (${hostOf(url)})` : "";
  const command = target?.fix ? commandOf(target.fix) : "";
  return {
    id: "another-harbor",
    title: "Your agents use another Harbor",
    sub: `Your agents' Harbor tools point at a different Harbor${where}, so what they save does not show up here.`,
    ...(command.startsWith("harbor ")
      ? { command }
      : other?.fix
        ? { fix: other.fix.trim() }
        : {}),
  };
}

/** The things you must act on, and the usage notes, in the order doctor checks them. */
export function healthReport(report: SetupReport): HealthReport {
  const rows = setupRows(report);
  const problems: HealthProblem[] = rows
    // A warning, or the grey row that says the agents could not be checked.
    .filter(
      (row) => !row.agent && (row.state === "warn" || row.id === "agents"),
    )
    .map((row) => ({
      id: row.id,
      title: row.title,
      sub: row.sub,
      ...(row.command ? { command: row.command } : {}),
    }));
  problems.push(...agentProblems(rows));
  const usage: string[] = [];
  const elsewhere: { label: string; detail: string; fix?: string }[] = [];
  for (const [index, check] of (report.checks ?? []).entries()) {
    if (check.state !== "warn" && check.state !== "fail") continue;
    if (WORDED.has(check.label) || ABOUT_A_FOLDER.has(check.label)) continue;
    if (ANOTHER_HARBOR.has(check.label)) {
      elsewhere.push(check);
      continue;
    }
    const plain = plainDetail(check.label, check.detail);
    if (plain?.usage && check.state === "warn") {
      usage.push(plain.sub);
      continue;
    }
    const fix = check.fix?.trim() || plain?.fix || "";
    problems.push({
      id: `check:${index}:${check.label}`,
      title: PLAIN_NAMES[check.label] ?? check.label,
      sub: plain?.sub ?? sentence(check.detail),
      ...(fix.startsWith("harbor ")
        ? { command: commandOf(fix) }
        : fix !== ""
          ? { fix }
          : {}),
    });
  }
  const another = anotherHarborProblem(elsewhere);
  if (another) problems.push(another);
  return { problems, usage };
}

/** The things you must act on. */
export function healthProblems(report: SetupReport): HealthProblem[] {
  return healthReport(report).problems;
}

/**
 * What "Your agents" says about one agent, from the same doctor report the
 * card reads, so the two never disagree. Null when doctor could not look.
 */
export function agentSetupWords(
  report: SetupReport,
  agent: AgentId,
): string | null {
  if (report.checks === null) return null;
  const row = setupRows(report).find((found) => found.agent === agent);
  // doctor says nothing about an agent that is neither installed nor wired.
  if (!row) return "Not set up with Harbor";
  if (row.state !== "warn") return "Set up";
  if (row.command === "harbor init" || row.command === "harbor update") {
    return `Needs ${row.command}`;
  }
  return "Needs a look";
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
