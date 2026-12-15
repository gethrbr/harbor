/**
 * First look's "Check setup" step: the desktop app's `doctor()` report (the
 * harbor command, Node, and `harbor doctor --json`) as rows in plain words.
 *
 * Each row is ok (green), needs you (amber, with one way out), or for your
 * information (grey). Nothing here blocks Continue: Harbor reads this Mac
 * without any of it.
 */
import { isChatOnlyAgent, type LogoId } from "@/components/km/model";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { kmMany } from "@/lib/constants/km-names";
import { thisComputer } from "@/lib/platform-words";

/** One line of `harbor doctor --json`. */
export interface DoctorCheck {
  label: string;
  state: "ok" | "warn" | "fail" | "unknown";
  detail: string;
  fix?: string;
}

/** The desktop app's answer to `doctor()` (desktop `bridge.ts`, `SetupReport`). */
export interface SetupReport {
  cli: { found: boolean; version: string | null };
  node: string | null;
  checks: DoctorCheck[] | null;
  error: string | null;
}

/** How `runUpdate()` ended. */
export type UpdateReply = { ok: true } | { ok: false; error: string };

/** The bridge calls this step uses; absent on a desktop app from before them. */
export interface SetupBridge {
  doctor?(): Promise<SetupReport>;
  runUpdate?(): Promise<UpdateReply>;
}

export type SetupRowState = "ok" | "warn" | "info";

export interface SetupRow {
  id: string;
  group: "harbor" | "agents";
  /** Any agent Harbor wires: one whose rules it reads, or a chat-only one, whose hooks only. */
  agent?: LogoId;
  title: string;
  state: SetupRowState;
  sub: string;
  /** The line to run in Terminal, when there is one. */
  command?: string;
  /** True when "Update the link" (`harbor update`) is the fix: safe to run from here. */
  canUpdate?: boolean;
}

/** The oldest Node Harbor runs on. */
const NODE_MIN: readonly [number, number] = [22, 12];

/** Whether `version` ("22.12.0") is 22.12 or newer. */
export function nodeIsNewEnough(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > NODE_MIN[0] || (major === NODE_MIN[0] && minor >= NODE_MIN[1]);
}

/** A doctor fix as a line to paste: `harbor init  (stamps ...)` is `harbor init`. */
function commandOf(fix: string): string {
  return fix.split(/\s{2,}|\s\(/)[0]!.trim();
}

/** doctor's line for each agent: Claude Code's is its hooks. */
export const AGENT_LABELS: readonly {
  agent: LogoId;
  title: string;
  labels: readonly string[];
}[] = [
  { agent: "claude", title: "Claude Code", labels: ["Hooks"] },
  { agent: "codex", title: "Codex", labels: ["Codex"] },
  { agent: "cursor", title: "Cursor", labels: ["Cursor"] },
  { agent: "copilot", title: "Copilot", labels: ["Copilot", "VS Code"] },
  { agent: "gemini", title: "Gemini CLI", labels: ["Gemini CLI"] },
  { agent: "opencode", title: "OpenCode", labels: ["OpenCode"] },
  { agent: "antigravity", title: "Antigravity", labels: ["Antigravity"] },
];

function agentRow(agent: LogoId, title: string, check: DoctorCheck): SetupRow {
  const base = { id: agent, group: "agents" as const, agent, title };
  if (check.state === "ok" || check.state === "unknown") {
    return { ...base, state: "ok", sub: "Found and set up" };
  }
  const command = check.fix ? commandOf(check.fix) : "harbor doctor";
  if (command === "harbor update") {
    return {
      ...base,
      state: "warn",
      sub: `Found. Its link to Harbor is from an older Harbor, so its ${kmMany("blocked")} may not be stopped.`,
      command,
      canUpdate: true,
    };
  }
  if (command === "harbor init") {
    return {
      ...base,
      state: "warn",
      sub: "Found, but not fully set up with Harbor, so it may not get your rules.",
      command,
    };
  }
  return {
    ...base,
    state: "warn",
    sub: "Found. Its link to Harbor needs a look.",
    command,
  };
}

/** The rows, in the order the step checks them. */
export function setupRows(report: SetupReport): SetupRow[] {
  const byLabel = new Map((report.checks ?? []).map((c) => [c.label, c]));
  const rows: SetupRow[] = [];

  const { cli } = report;
  const version = byLabel.get("Version");
  if (!cli.found) {
    rows.push({
      id: "cli",
      group: "harbor",
      title: "Harbor command line",
      state: "warn",
      sub: `Not found on ${thisComputer()}. The app works, but your terminal cannot run harbor.`,
      command: "npm install -g harborloop",
    });
  } else if (version?.state === "warn") {
    rows.push({
      id: "cli",
      group: "harbor",
      title: "Harbor command line",
      state: "warn",
      sub: `Version ${cli.version ?? "unknown"}. A newer one is out.`,
      command: "harbor update",
      canUpdate: true,
    });
  } else {
    rows.push({
      id: "cli",
      group: "harbor",
      title: "Harbor command line",
      state: "ok",
      sub:
        cli.version === null
          ? "Found"
          : version?.state === "ok"
            ? `Version ${cli.version}, the latest`
            : `Version ${cli.version}`,
    });
  }

  const node = report.node;
  rows.push(
    node === null
      ? {
          id: "node",
          group: "harbor",
          title: "Node",
          state: "warn",
          sub: "Not found. Harbor needs Node 22.12 or newer, from nodejs.org.",
        }
      : nodeIsNewEnough(node)
        ? {
            id: "node",
            group: "harbor",
            title: "Node",
            state: "ok",
            sub: `Version ${node}. Harbor needs 22.12 or newer.`,
          }
        : {
            id: "node",
            group: "harbor",
            title: "Node",
            state: "warn",
            sub: `Version ${node} is too old. Harbor needs 22.12 or newer, from nodejs.org.`,
          },
  );

  // This page is served by Harbor on this Mac, so without doctor's word it runs.
  const local = byLabel.get("Local app");
  rows.push(
    local && local.state !== "ok"
      ? {
          id: "local",
          group: "harbor",
          title: `Harbor on ${thisComputer()}`,
          state: "warn",
          sub: "Not answering, so your agents get no rules from Harbor.",
          ...(local.fix ? { command: commandOf(local.fix) } : {}),
        }
      : {
          id: "local",
          group: "harbor",
          title: `Harbor on ${thisComputer()}`,
          state: "ok",
          sub: "Running in the background",
        },
  );

  if (report.checks === null) {
    rows.push({
      id: "agents",
      group: "agents",
      title: "Your agents",
      state: "info",
      sub:
        report.error ??
        "Harbor could not check your agents. Run harbor doctor in your terminal to see why.",
    });
    return rows;
  }

  for (const { agent, title, labels } of AGENT_LABELS) {
    const check = labels.map((l) => byLabel.get(l)).find(Boolean);
    // doctor says nothing about an agent that is not on this Mac.
    if (check) rows.push(agentRow(agent, title, check));
  }
  return rows;
}

/**
 * Where a fix shared by several agents is shown: once, under the last agent
 * that needs it, saying how many it fixes ("harbor init" sets up every agent
 * at once, so six copies of it read as six jobs). Maps a row's id to how many
 * agents its line fixes, 0 for a row whose line is shown further down. A row
 * not in the map shows its own line.
 */
export function sharedFixes(rows: readonly SetupRow[]): Map<string, number> {
  const byCommand = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.agent || row.state !== "warn" || row.canUpdate || !row.command) {
      continue;
    }
    byCommand.set(row.command, [...(byCommand.get(row.command) ?? []), row.id]);
  }
  const shown = new Map<string, number>();
  for (const ids of byCommand.values()) {
    if (ids.length < 2) continue;
    ids.forEach((id, at) =>
      shown.set(id, at === ids.length - 1 ? ids.length : 0),
    );
  }
  return shown;
}

/**
 * The agents Harbor is connected to whose rules it reads: each agent row that
 * is ok. A chat-only agent's hooks may be wired, but Harbor reads no rules file of its.
 */
export function connectedAgents(rows: readonly SetupRow[]): AgentId[] {
  return rows.flatMap((row) =>
    row.agent && row.state === "ok" && !isChatOnlyAgent(row.agent)
      ? [row.agent]
      : [],
  );
}

/** "1 thing needs you. Harbor still reads this Mac without it." */
export function setupSummary(open: number): string {
  if (open === 0) return "Everything is ready.";
  return `${open === 1 ? "1 thing needs" : `${open} things need`} you. Harbor still reads ${thisComputer()} without ${open === 1 ? "it" : "them"}.`;
}
