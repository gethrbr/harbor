/**
 * The preload bridge, `window.harbor`, as section 7 of the knowledge manager
 * plan names it. The page sees exactly these functions; everything that
 * reads or writes the Mac stays in the main process.
 */
import type { ApplyResult, Change } from '../../cli/src/knowledge/apply/changes.js';
import type { FindingApplyReply } from './finding-applies.js';
import type { RestoreReply, VersionsQuery, VersionsReply } from './versions-bridge.js';

export type { FindingApplyReply } from './finding-applies.js';

// The changes the page asks for are the CLI applier's: `harbor needs fix` writes the same ones.
export type {
  ApplyResult,
  Change,
  PluginSettingChange,
  SettingChange,
  SkillFolderChange,
  SkillOverride,
  SkillSettingChange,
} from '../../cli/src/knowledge/apply/changes.js';

/**
 * Where the app's scan of this Mac stands. `seq` grows with every change, so
 * the page can drop an answer older than one it already has.
 *
 * - `idle`: no scan since the app started.
 * - `reading`: a scan is running.
 * - `done`: it finished; `agents` counts the items each agent loads.
 * - `failed`: it stopped, and `error` says why in plain words.
 */
export type ScanStep =
  | { state: 'idle' }
  | { state: 'reading' }
  | { state: 'done'; agents: Record<string, number> }
  | { state: 'failed'; error: string };

export type ScanState = ScanStep & { seq: number };

/** A project the last scan listed: its id (as the page names it), name and folder. */
export interface ListedProject {
  id: string;
  name: string;
  path: string;
  /** The repo's normalized remote, or the key Harbor bound it under; null without either. What finds its Space. */
  origin?: string | null;
}

/**
 * How "Add a project" or "Connect" ended: the connected project the scan now
 * lists, a Cancel in the folder picker, or why not, in plain words.
 */
export type ConnectReply =
  | { ok: true; project: ListedProject }
  | { ok: false; cancelled: true }
  | { ok: false; error: string };

/** A project the person took out of Harbor (`harbor projects hide`): its folder is untouched. */
export interface HiddenProject {
  name: string;
  path: string;
  /** Harbor is still on there (hiding never unbinds): recall still works. */
  connected: boolean;
  hiddenAt: string;
}

/** How hiding a project, or bringing one back, ended: done, or why not in plain words. */
export type ProjectReply = { ok: true } | { ok: false; error: string };

/** The hidden projects (`harbor projects --json`), or why they could not be read. */
export type HiddenReply = { ok: true; projects: HiddenProject[] } | { ok: false; error: string };

/** One line of `harbor doctor --json`: what it checked, how it stands, and the command that fixes it. */
export interface DoctorCheck {
  label: string;
  state: 'ok' | 'warn' | 'fail' | 'unknown';
  detail: string;
  fix?: string;
}

/**
 * What first-open's "Check setup" step shows: whether the harbor command runs
 * and its version, the Node version on the PATH the app runs it with, and
 * doctor's checks. `error` says in plain words why the checks could not run.
 */
export interface SetupReport {
  cli: { found: boolean; version: string | null };
  /** `node --version` without its "v", or null when there is no node on that PATH. */
  node: string | null;
  /** doctor's checks; null when they could not run, and `error` says why. */
  checks: DoctorCheck[] | null;
  error: string | null;
}

/** How `harbor update` ended: done, or why not in plain words. */
export type UpdateReply = { ok: true } | { ok: false; error: string };

/** One rule `harbor check` matched, and what the agent would read, word for word. */
export interface CommandMatch {
  rule: string;
  /** `observe` counts the call and lets it run; `hold` and `block` stop it. */
  mode: 'observe' | 'hold' | 'block';
  told: string;
}

/** `harbor check` in one project: the rules that match the command there. */
export interface ProjectCheck {
  /** The project's name, as the last scan listed it. */
  project: string;
  /** Whether this Mac stops commands at all; off, a matching rule only counts the call. */
  guardOn: boolean;
  matches: CommandMatch[];
}

/** What "Would this be stopped?" answers: each project asked, or why not in plain words. */
export type CheckReply = { ok: true; projects: ProjectCheck[] } | { ok: false; error: string };

export type { KeptVersion, RestoredFile, RestoreReply, VersionsQuery, VersionsReply } from './versions-bridge.js';

/**
 * The weekly anonymous usage count, as `harbor telemetry status --json` reports it. The
 * app reads and changes it only through that command, so the CLI and the app share one
 * setting and one implementation.
 */
export interface UsageCount {
  enabled: boolean;
  /** The person answered the question, here or in the terminal. */
  asked: boolean;
  /** Why nothing goes: an env variable, off, or a build with no address. Null when it goes. */
  blockedBy: 'env' | 'off' | 'no-key' | null;
  envVariable: string | null;
  /** The exact next payload, when it is on. */
  next: Record<string, unknown> | null;
  nextAt: string | null;
}

/** The usage count, or why it could not be read or changed, in plain words. */
export type UsageReply = { ok: true; usage: UsageCount } | { ok: false; error: string };

/** One prompt a session was given, as the hooks kept it. */
export interface ThreadPrompt {
  at: string;
  text: string;
}

/** How often Harbor's context reached one session, from this machine's recall log. */
export interface ThreadDelivery {
  /** Rules and memories sent on the session's first prompt. */
  start: number;
  /** What changed since, sent on a later prompt. */
  updates: number;
  /** Sent again after the agent's context was compacted. */
  afterCompact: number;
  /** Prompts where Harbor had nothing new to add. */
  nothingNew: number;
}

/**
 * One agent session on this machine, as `harbor threads --json` prints it
 * (`cli/src/commands/threads.ts#AgentThread`). Newest first, at most 200.
 */
export interface AgentThread {
  id: string;
  vendor: string;
  originUrl: string | null;
  repo: string | null;
  branch: string | null;
  cwd: string | null;
  /** The last activity, ISO. */
  at: string;
  prompts: ThreadPrompt[];
  reply: string | null;
  delivery: ThreadDelivery;
}

/** The threads on this machine, or why they could not be read, in plain words. */
export type ThreadsReply = { ok: true; threads: AgentThread[] } | { ok: false; error: string };

/** One message in a thread: what the person typed, or what the agent said back. */
export interface ThreadMessage {
  role: 'user' | 'agent';
  text: string;
  /** When it was said, ISO, or null when the source does not say. */
  at: string | null;
}

/** One moment Harbor's memory reached a session: its first prompt, an update, or after compaction. */
export interface ThreadEvent {
  kind: 'start' | 'update' | 'afterCompact';
  at: string;
}

/**
 * One thread in full, as `harbor thread <id> --json` prints it
 * (`cli/src/commands/thread.ts#ThreadDetail`). Messages and events oldest first.
 */
export interface ThreadDetail {
  id: string;
  vendor: string;
  /** 'transcript' when the agent's own chat file was read, 'snapshot' when only Harbor's kept prompts were. */
  source: 'transcript' | 'snapshot';
  messages: ThreadMessage[];
  events: ThreadEvent[];
  /** True when older messages were left out, or a message was cut. */
  truncated: boolean;
}

/** One thread in full, or why it could not be read, in plain words. */
export type ThreadReply = { ok: true; thread: ThreadDetail } | { ok: false; error: string };

/** Where "Open" in a project's menu opens its folder: the chosen code editor, or Finder. */
export type OpenProjectIn = 'editor' | 'finder';

export interface HarborBridge {
  scanNow(): Promise<void>;
  /** Pick a folder in the native picker, turn Harbor on there (`harbor bind`), and scan. */
  addProject(): Promise<ConnectReply>;
  /** Turn Harbor on (`harbor bind`) in a project the last scan found, by its id, and scan. */
  connectProject(id: string): Promise<ConnectReply>;
  /**
   * Bind a project into a Space: `harbor bind --space <id>` in its folder, which turns
   * Harbor on there in that Space, or moves it there when it was bound already. Then a
   * scan. `id` is a project the last scan listed; null asks for a folder in the picker.
   */
  bindProject(id: string | null, spaceId: string): Promise<ConnectReply>;
  /** The projects the last scan listed, with their folders: what a project's menu copies and opens. */
  listedProjects(): Promise<ListedProject[]>;
  /** Open a listed project's folder, by its id, in the chosen code editor or in Finder. */
  openProject(id: string, where: OpenProjectIn): void;
  /** Take a listed project out of Harbor (`harbor projects hide`), by its id, and scan. Nothing in it is deleted. */
  hideProject(id: string): Promise<ProjectReply>;
  /** Bring a hidden project back (`harbor projects show`), by the folder it was hidden under, and scan. */
  showProject(path: string): Promise<ProjectReply>;
  /** The projects the person hid. */
  hiddenProjects(): Promise<HiddenReply>;
  /** The calls the running main process answers (`mainCapabilities`); a reloaded page can be newer than it. */
  capabilities(): Promise<string[]>;
  /** Check this Mac's setup: the harbor command, Node, and `harbor doctor --json`. Reads only. */
  doctor(): Promise<SetupReport>;
  /** Run `harbor update`: the latest release, and the agents' hooks relinked to it. */
  runUpdate(): Promise<UpdateReply>;
  /**
   * Ask `harbor check` which rule stops `command`: in the listed project `projectId`,
   * or in every listed project when it is null. Runs nothing and sends nothing.
   */
  checkCommand(command: string, projectId: string | null): Promise<CheckReply>;
  /**
   * The versions Harbor kept before changing a file (`harbor restore --file`), or
   * the ones kept for one History change. Reads only.
   */
  fileVersions(query: VersionsQuery): Promise<VersionsReply>;
  /**
   * Put kept versions back (`harbor restore`), after asking. `historyId` names the
   * change they were kept for, or null. What each file holds now is kept first.
   */
  restoreVersions(ids: string[], historyId: string | null): Promise<RestoreReply>;
  /** Calls `listener` with where the scan stands now, then on every change. Returns the unsubscribe. */
  onScan(listener: (state: ScanState) => void): () => void;
  applyChanges(changes: Change[]): Promise<ApplyResult>;
  /**
   * Write one To fix choice's files and tell Harbor how it went, from the app,
   * so leaving the page mid-way never loses the Changes row (`finding-applies.ts`).
   */
  applyFinding(findingId: string, changes: Change[]): Promise<FindingApplyReply>;
  undo(historyId: string): Promise<{ ok: boolean }>;
  /** Open a text file in the chosen editor; any other file is shown in Finder. */
  openPath(path: string): void;
  /** Show a file in Finder, selected. */
  revealPath(path: string): void;
  /** The editors on this Mac ("Open files in"), and the one files open in. */
  editors(): Promise<EditorChoice>;
  /** Choose the editor files open in; answers the choice as it now stands. */
  setEditor(name: string): Promise<EditorChoice>;
  /** The weekly anonymous usage count (`harbor telemetry status`). Reads only. */
  usageCount(): Promise<UsageReply>;
  /** Turn the usage count on or off (`harbor telemetry on|off`). */
  setUsageCount(on: boolean): Promise<UsageReply>;
  /** Each agent session on this machine, newest first (`harbor threads --json`). Reads only. */
  threads(): Promise<ThreadsReply>;
  /** One thread's whole chat and Harbor's memory events (`harbor thread <id> --json`). Reads only. */
  thread(id: string): Promise<ThreadReply>;
  /** The OS the app runs on (`process.platform`): the page words "this Mac" or "this computer" by it. */
  readonly platform: NodeJS.Platform;
}

/** The editors found, first the default, and the one in use. */
export interface EditorChoice {
  found: string[];
  chosen: string;
}

/** The IPC channels behind the bridge: one per function, and `onScan` has two. */
export const CHANNELS = {
  scanNow: 'harbor:scan-now',
  /** Main to page: the scan state, sent on every change. */
  scanState: 'harbor:scan-state',
  /** Page to main: the scan state now, for a page that just subscribed. */
  scanStateNow: 'harbor:scan-state-now',
  applyChanges: 'harbor:apply-changes',
  applyFinding: 'harbor:apply-finding',
  undo: 'harbor:undo',
  openPath: 'harbor:open-path',
  revealPath: 'harbor:reveal-path',
  editors: 'harbor:editors',
  setEditor: 'harbor:set-editor',
  addProject: 'harbor:add-project',
  connectProject: 'harbor:connect-project',
  bindProject: 'harbor:bind-project',
  listedProjects: 'harbor:listed-projects',
  openProject: 'harbor:open-project',
  hideProject: 'harbor:hide-project',
  showProject: 'harbor:show-project',
  hiddenProjects: 'harbor:hidden-projects',
  capabilities: 'harbor:capabilities',
  doctor: 'harbor:doctor',
  runUpdate: 'harbor:run-update',
  checkCommand: 'harbor:check-command',
  fileVersions: 'harbor:file-versions',
  restoreVersions: 'harbor:restore-versions',
  usageCount: 'harbor:usage-count',
  setUsageCount: 'harbor:set-usage-count',
  threads: 'harbor:threads',
  thread: 'harbor:thread',
} as const;

/** A bridge call by its name (`hideProject`), as `capabilities` lists them. */
export type BridgeCall = keyof typeof CHANNELS;

/**
 * The calls this build's main process answers: every channel above but the one
 * it only sends (`desktop-ipc.test.ts` checks main.ts registers each). A page
 * asks, because a reload (Cmd+R) loads a new preload while an older main
 * process, started before the update, is still running.
 */
export function mainCapabilities(): BridgeCall[] {
  return (Object.keys(CHANNELS) as BridgeCall[]).filter((name) => name !== 'scanState');
}

/** The way out when the page and preload are newer than the running main process. */
export const RESTART_HARBOR = 'Restart Harbor to get this. It was added in this update.';

/** A call the running main process does not answer: it started before this update. */
export class RestartNeededError extends Error {
  constructor() {
    super(RESTART_HARBOR);
    this.name = 'RestartNeededError';
  }
}

/**
 * A failed `invoke` as the page should read it: never Electron's own line. A
 * missing handler is the restart; any other error loses the
 * "Error invoking remote method '...': Error: " prefix and keeps what went wrong.
 */
export function plainIpcError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (/No handler registered for/.test(message)) return new RestartNeededError();
  const plain = message.replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, '');
  return new Error(plain === '' ? 'Harbor could not do this. Try again, or restart Harbor.' : plain);
}

/** `ipcRenderer.invoke`, with every failure made plain (`plainIpcError`). */
export function plainInvoke(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
): <T>(channel: string, ...args: unknown[]) => Promise<T> {
  return async <T>(channel: string, ...args: unknown[]): Promise<T> => {
    try {
      return (await invoke(channel, ...args)) as T;
    } catch (err) {
      throw plainIpcError(err);
    }
  };
}

/** How `scanNow` crosses IPC: a rejected `invoke` would reach the page with Electron's own prefix. */
export type ScanReply = { ok: true } | { ok: false; error: string };
