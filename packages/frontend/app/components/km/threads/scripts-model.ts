/**
 * The Scripts tab's data: the scripts a chat's folder defines and the runs in
 * it, as the desktop app reads and runs them
 * (`packages/desktop/src/project-scripts.ts`), and the pure steps the panel
 * needs: folding a run's events into the list, a run's duration in words, and
 * the block "Send output to chat" puts in the box. Pure, so it is tested
 * without a page.
 */

export type ScriptSource = "package" | "make";
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export type ScriptRunState = "running" | "exited" | "stopped" | "failed";

export interface ProjectScript {
  readonly name: string;
  readonly source: ScriptSource;
  /**
   * The workspace package's folder from the chat's folder; '' for the folder
   * itself. Absent from an app before workspaces, read as ''.
   */
  readonly where?: string;
  /** The package's "name"; null or absent for a Makefile target. */
  readonly pkg?: string | null;
  /** The package.json value; empty for a Make target. */
  readonly command: string;
}

export interface ScriptRun {
  readonly runId: string;
  readonly folder: string;
  readonly name: string;
  readonly source: ScriptSource;
  /** The package folder it ran in; '' or absent for the folder itself. */
  readonly where?: string;
  readonly commandLine: string;
  readonly state: ScriptRunState;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly lines: readonly string[];
  readonly dropped: number;
  readonly urls: readonly string[];
}

export type ScriptsListReply =
  | {
      ok: true;
      folder: string;
      manager: PackageManager | null;
      scripts: ProjectScript[];
      runs: ScriptRun[];
    }
  | { ok: false; error: string };

export type ScriptRunReply =
  | { ok: true; run: ScriptRun }
  | { ok: false; error: string };

export type ScriptEvent =
  | { kind: "start"; run: ScriptRun }
  | {
      kind: "output";
      runId: string;
      folder: string;
      lines: string[];
      urls: string[];
    }
  | {
      kind: "end";
      runId: string;
      folder: string;
      state: ScriptRunState;
      endedAt: number;
      exitCode: number | null;
      signal: string | null;
    };

/** The part of `window.harbor` the Scripts tab uses; absent in a browser and in an app from before it. */
export interface ScriptsBridge {
  listScripts?(request: { folder: string }): Promise<ScriptsListReply>;
  runScript?(request: {
    folder: string;
    name: string;
    source: ScriptSource;
    /** The workspace package it is in, as listed; '' for the folder itself. */
    where?: string;
  }): Promise<ScriptRunReply>;
  stopScript?(runId: string): Promise<{ ok: boolean; error?: string }>;
  clearScriptRun?(runId: string): Promise<{ ok: boolean; error?: string }>;
  openScriptUrl?(url: string): Promise<{ ok: boolean }>;
  onScriptEvent?(listener: (event: ScriptEvent) => void): () => void;
}

/** The bridge, read at call time so a test can install or remove it. */
export function scriptsBridge(): ScriptsBridge | null {
  if (typeof window === "undefined") return null;
  return (window.harbor as ScriptsBridge | undefined) ?? null;
}

/** Why the tab cannot list scripts here, or null when it can. */
export function cannotRunScripts(cwd: string | null): string | null {
  const bridge = scriptsBridge();
  if (!bridge) return "Open the Harbor app to run this folder's scripts.";
  if (!bridge.listScripts || !bridge.onScriptEvent) {
    return "Restart Harbor to run scripts here. This copy of the app was opened before they arrived.";
  }
  if (!cwd) return "Harbor does not know which folder this chat ran in.";
  return null;
}

/** The most output lines the page keeps per run, as the app does. */
export const MAX_LINES = 5_000;
/** How many of the last lines "Send output to chat" sends. */
export const SEND_LINES = 60;

/** The folder's list as the panel keeps it. */
export interface ScriptsList {
  readonly folder: string;
  readonly manager: PackageManager | null;
  readonly scripts: readonly ProjectScript[];
  readonly runs: readonly ScriptRun[];
}

/** The reply as the panel reads it; throws the desktop's own words on a failure. */
export function listOf(reply: ScriptsListReply): ScriptsList {
  if (!reply.ok) throw new Error(reply.error);
  return {
    folder: reply.folder,
    manager: reply.manager,
    scripts: reply.scripts,
    runs: reply.runs,
  };
}

/** One script's key: a package script, a Make target and each workspace package may share a name. */
export function scriptKey(script: {
  source: ScriptSource;
  name: string;
  where?: string;
}): string {
  return `${script.source}:${script.where ?? ""}:${script.name}`;
}

/** A group of scripts the tab lists: the folder's own, one workspace package, or the Makefile. */
export interface ScriptGroup {
  /** Stable: '' for the folder's own package.json, the package folder, or `make`. */
  readonly id: string;
  /** What the head says: the package's name, else its folder. */
  readonly label: string;
  /** Where it is, quieter: the package's folder, or "package.json" for the folder's own. */
  readonly hint: string | null;
  readonly scripts: readonly ProjectScript[];
}

/**
 * The scripts grouped as the tab shows them: the folder's own package.json first,
 * then each workspace package by name, then the Makefile. Runs of a script no
 * longer listed (package.json changed) stay in their group until cleared.
 */
export function groupScripts(list: ScriptsList): ScriptGroup[] {
  const listed = new Set(list.scripts.map(scriptKey));
  const orphans: ProjectScript[] = list.runs
    .filter((run) => !listed.has(scriptKey(run)))
    .map((run) => ({
      name: run.name,
      source: run.source,
      where: run.where ?? "",
      pkg: null,
      command: "",
    }));
  const all = [...list.scripts, ...orphans];
  const packages = new Map<string, ProjectScript[]>();
  for (const script of all) {
    if (script.source !== "package") continue;
    const where = script.where ?? "";
    packages.set(where, [...(packages.get(where) ?? []), script]);
  }
  const groups: ScriptGroup[] = [];
  const root = packages.get("");
  if (root) {
    const name = root.find((script) => script.pkg)?.pkg ?? null;
    groups.push({
      id: "",
      label: name ?? "This folder",
      hint: "package.json",
      scripts: root,
    });
  }
  const members = [...packages.entries()]
    .filter(([where]) => where !== "")
    .map(([where, scripts]) => {
      const name = scripts.find((script) => script.pkg)?.pkg ?? null;
      return {
        id: where,
        label: name ?? where,
        hint: name ? where : null,
        scripts,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  groups.push(...members);
  const make = all.filter((script) => script.source === "make");
  if (make.length > 0) {
    groups.push({ id: "make", label: "Makefile", hint: null, scripts: make });
  }
  return groups;
}

/** The scripts whose name, command or package holds every word of `query`. */
export function filterGroups(
  groups: readonly ScriptGroup[],
  query: string,
): ScriptGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...groups];
  return groups
    .map((group) => ({
      ...group,
      scripts: group.scripts.filter((script) => {
        const text =
          `${script.name} ${script.command} ${group.label} ${group.hint ?? ""}`.toLowerCase();
        return words.every((word) => text.includes(word));
      }),
    }))
    .filter((group) => group.scripts.length > 0);
}

/** A run's event folded into its folder's list; the list unchanged when the event is another folder's. */
export function applyScriptEvent(
  list: ScriptsList,
  event: ScriptEvent,
): ScriptsList {
  const folder = event.kind === "start" ? event.run.folder : event.folder;
  if (folder !== list.folder) return list;
  if (event.kind === "start") {
    const key = scriptKey(event.run);
    return {
      ...list,
      runs: [
        ...list.runs.filter(
          (run) => run.runId !== event.run.runId && scriptKey(run) !== key,
        ),
        event.run,
      ],
    };
  }
  return {
    ...list,
    runs: list.runs.map((run) => {
      if (run.runId !== event.runId) return run;
      if (event.kind === "end") {
        return {
          ...run,
          state: event.state,
          endedAt: event.endedAt,
          exitCode: event.exitCode,
          signal: event.signal,
        };
      }
      const joined = [...run.lines, ...event.lines];
      const extra = Math.max(0, joined.length - MAX_LINES);
      return {
        ...run,
        lines: extra > 0 ? joined.slice(extra) : joined,
        dropped: run.dropped + extra,
        urls: [
          ...run.urls,
          ...event.urls.filter((url) => !run.urls.includes(url)),
        ],
      };
    }),
  };
}

/** How long a run took or has taken: "0.4s", "12s", "3m 05s", "1h 02m". */
export function durationLabel(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}s`;
  const seconds = Math.floor(safe / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  }
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** How a finished run ended, in a few words. */
export function endWords(run: ScriptRun): string {
  if (run.state === "running") return "Running";
  if (run.state === "stopped") return "Stopped";
  if (run.error) return "Could not start";
  if (run.exitCode !== null) {
    return run.exitCode === 0 ? "Done" : `Exit ${run.exitCode}`;
  }
  return run.signal ? `Ended by ${run.signal}` : "Ended";
}

/**
 * The last `SEND_LINES` lines of a finished run as a fenced block, with a line
 * saying what ran and how it ended, for the agent to read. The fence is longer
 * than any run of backticks in the output, so the output cannot close it.
 */
export function outputBlock(run: ScriptRun, max = SEND_LINES): string {
  const lines = run.error ? [run.error] : run.lines.slice(-max);
  const longest = Math.max(
    0,
    ...lines.map((line) =>
      Math.max(0, ...(line.match(/`+/g) ?? []).map((ticks) => ticks.length)),
    ),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  const ended =
    run.state === "stopped"
      ? "it was stopped"
      : run.error
        ? "it could not start"
        : run.exitCode !== null
          ? `exit code ${run.exitCode}`
          : `it ended by ${run.signal ?? "a signal"}`;
  const cut =
    run.lines.length > max || run.dropped > 0
      ? `, last ${Math.min(max, run.lines.length)} lines`
      : "";
  return `Output of \`${run.commandLine}\` (${ended}${cut}):\n\n${fence}\n${lines.join("\n")}\n${fence}\n`;
}

/** The event the open chat listens for to put words in its box (see `sendToChat`). */
export const INSERT_EVENT = "harbor:threads:insert";

export interface InsertDetail {
  readonly threadId: string;
  readonly text: string;
}

/**
 * Put words in a chat's box, after what is there: the open chat listens for
 * `INSERT_EVENT` and adds them to its draft. Nothing is sent. True when the
 * chat took them (it cancels the event); false when no open chat could, such
 * as a box that is locked.
 */
export function sendToChat(threadId: string, text: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent<InsertDetail>(INSERT_EVENT, {
    detail: { threadId, text },
    cancelable: true,
  });
  return !window.dispatchEvent(event);
}

/** The draft with words added: on their own paragraph when there is text already. */
export function withInserted(draft: string, text: string): string {
  const before = draft.replace(/\s+$/, "");
  return before === "" ? text : `${before}\n\n${text}`;
}
