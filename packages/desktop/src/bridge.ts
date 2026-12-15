/**
 * The preload bridge, `window.harbor`, as section 7 of the knowledge manager
 * plan names it. The page sees exactly these functions; everything that
 * reads or writes the Mac stays in the main process.
 */
import type { ApplyResult, Change } from '../../cli/src/knowledge/apply/changes.js';
import type { FindingApplyReply } from './finding-applies.js';
import type { RestoreReply, VersionsQuery, VersionsReply } from './versions-bridge.js';
import type { McpServersReply, McpWriteReply } from './mcp-sync-bridge.js';
import type { ThreadChangesReply } from './thread-changes.js';
import type { RevertUndoReply, ThreadTurnsReply, TurnDiffReply, TurnRevertReply } from './thread-checkpoints.js';
import type { FileImageReply, OpenFileReply, TextFileReply } from './file-preview.js';
import type { OpenInEditorReply } from './open-in-editor.js';
import type { ConnectAgentReply, FolderSetupReply, HarborHereReply } from './folder-setup.js';
import type {
  GitCommitReply,
  GitCommitRequest,
  GitPullRequestReply,
  GitPushReply,
  GitPushRequest,
  GitStatusReply,
  GitUndoReply,
  GitUndoRequest,
} from './git-actions.js';
import type { AgentCommandsReply, ThreadFilesReply } from './thread-composer.js';
import type { ChatFolderKind, ChatFolderReply } from './chat-folders.js';
import type { WorktreeBranchesReply, WorktreeCreateReply, WorktreeRemoveReply } from './thread-worktrees.js';
import type { ScriptEvent, ScriptRunReply, ScriptsListReply, ScriptStopReply, ScriptSource } from './project-scripts.js';
import type { CheckLogReply, MergePullRequestReply, PrChecksReply, PullRequestReply, ThreadPrsReply } from './thread-prs.js';
import type { TerminalCloseReply, TerminalEvent, TerminalOpenReply, TerminalOpenRequest } from './terminals.js';
import type { DictationEvent, DictationReply, DictationStartReply, DictationStatus } from './dictation.js';
import type { AddAgentAccountReply, AgentAccountsReply, AgentSignInReply } from './agent-accounts.js';

export type { AgentCommand, AgentCommandsReply, ThreadFilesReply } from './thread-composer.js';

export type { FindingApplyReply } from './finding-applies.js';
export type { AddAgentAccountReply, AgentAccount, AgentAccountsReply, AgentSignInReply } from './agent-accounts.js';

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

/**
 * "Allow once" on a stopped command in a chat: `harbor allow-once <code> --because`. The
 * call it names runs once, within `minutes`, and the reason goes on the rule's record.
 */
export type AllowOnceReply = { ok: true; subject: string; minutes: number } | { ok: false; error: string };

export type { KeptVersion, RestoredFile, RestoreReply, VersionsQuery, VersionsReply } from './versions-bridge.js';
export type { McpServersReply, McpWriteReply } from './mcp-sync-bridge.js';
export type { ConnectAgentReply, FolderCheck, FolderSetupReply, HarborHereReply } from './folder-setup.js';
export type {
  CheckBucket,
  CheckLogReply,
  PrCheck,
  PrChecksReply,
  PullRequestReply,
  PullRequestState,
  PullRequestSummary,
  ReviewState,
  ThreadPrsBlocked,
  ThreadPrsReply,
} from './thread-prs.js';
export type { ChangedFile, ChangesBase, FileChangeStatus, PatchSkip, ThreadChangesReply } from './thread-changes.js';
export type {
  GitCommitReply,
  GitCommitRequest,
  GitPullRequestReply,
  GitPushReply,
  GitPushRequest,
  GitState,
  GitStatusReply,
  GitUndoReply,
  GitUndoRequest,
} from './git-actions.js';
export type {
  CheckpointRevert,
  CheckpointTurn,
  RestoreFailure,
  RevertUndoReply,
  ThreadTurnsReply,
  TurnDiffReply,
  TurnRevertReply,
} from './thread-checkpoints.js';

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
  /** The chat's title (`harbor threads`, `hooks/_title.mjs`): no model writes it. Absent from an older CLI. */
  title?: string;
  /** The chat's first few substantive asks, made plain: what an AI title is written from. Absent from an older CLI. */
  asks?: string[];
  /** How many tasks the agent left running in the background (`cli/src/commands/thread-background.ts`); absent when none. */
  background?: number;
}

/** The threads on this machine, or why they could not be read, in plain words. */
export type ThreadsReply = { ok: true; threads: AgentThread[] } | { ok: false; error: string };

/** Chats the page shows that may want an AI title (`chat-titles.ts`). */
export interface ChatTitlesRequest {
  chats: Array<{ id: string; vendor: string; asks: string[] }>;
}

/** The AI titles already kept for the chats asked about, by thread id. The rest arrive on `onChatTitle`. */
export interface ChatTitlesReply {
  titles: Record<string, string>;
}

/** One AI title that just landed. */
export interface ChatTitleEvent {
  id: string;
  title: string;
}

/** A message another agent session sent into a thread (`cli/src/commands/thread-injected.ts`). */
export interface ThreadPeerMessage {
  from: string;
  summary: string | null;
  text: string;
  at: string | null;
  messageIndex: number | null;
}

/** One message in a thread: what the person typed, or what the agent said back. */
export interface ThreadMessage {
  role: 'user' | 'agent';
  text: string;
  /** When it was said, ISO, or null when the source does not say. */
  at: string | null;
  /** The images the person put in this message, in order; absent when none (or from an older CLI). */
  images?: ThreadImage[];
  /** True when the person sent it while the agent was working, folded into that turn; absent otherwise. */
  steered?: true;
  /** The tools the agent used in this reply, each placed in its words; absent when none (or from an older CLI). */
  steps?: ThreadStep[];
}

/** One tool call in an agent's reply (`cli/src/commands/thread.ts#ThreadStep`). */
export interface ThreadStep {
  name: string;
  /** The command, file, pattern or address it was given, on one short line; empty when none. */
  detail: string;
  /** Where in the message's text it came: how many characters were said before it. */
  offset: number;
}

/** Work the agent left running in the background (`cli/src/commands/thread-background.ts`). */
export interface ThreadBackgroundTask {
  id: string;
  /** `Bash` for a shell command, `Monitor` for a watch. */
  tool: 'Bash' | 'Monitor';
  /** What it runs or watches, on one short line. */
  what: string;
  /** When it started, ISO, or null when the transcript does not say. */
  since: string | null;
}

/**
 * One image in a person's message, as `harbor thread <id> --json` lists it: never its
 * bytes. `threadImage` fetches those by `threadId` and `ref`.
 */
export interface ThreadImage {
  /** The image's ref in its thread: 32 hex digits. */
  ref: string;
  /** The session whose transcript holds it (in a chat that moved between agents, not always the one open). */
  threadId: string;
  mediaType: string;
  /** Its size in bytes; null when its file is no longer on this computer. */
  bytes: number | null;
  width: number | null;
  height: number | null;
}

/** One image to show, by the thread and ref `thread` listed. */
export interface ThreadImageRequest {
  threadId: string;
  ref: string;
}

/** The image as a `data:` URL, or why it cannot be shown, in plain words. */
export type ThreadImageReply = { ok: true; dataUrl: string } | { ok: false; error: string };

/**
 * Something that happened between a session's messages: Harbor's memory reaching it (its first
 * prompt, an update, after compaction), or the agent compacting the chat (`compacted`).
 */
export interface ThreadEvent {
  kind: 'start' | 'update' | 'afterCompact' | 'compacted';
  at: string;
  /** `compacted` only: the command as typed (`/compact keep the API notes`), or null when the agent compacted on its own. */
  command?: string | null;
  /** `compacted` only: what the agent said back; empty when nothing. */
  said?: string;
  /** `compacted` only: what the chat held then (its plan, how many files changed, how many asks). Absent from an older CLI. */
  kept?: CompactionKept;
}

/** What a chat held when it was compacted: what the compaction dropped and Harbor sent back. */
export interface CompactionKept {
  plan: ThreadPlanItem[] | null;
  files: number;
  asks: number;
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
  /** What Harbor learned from the chat, oldest first; null when Harbor could not be asked. Absent from an older CLI. */
  learned?: ThreadLearning[] | null;
  /** True when `learned` is null only because Harbor did not answer in time: read again with `waitLearned`. */
  learnedLate?: true;
  /** What Harbor's guard stopped in the chat, oldest first. Absent from an older CLI. */
  blocked?: ThreadBlock[];
  /** The turns Harbor's turn check sent back, oldest first. Absent from an older CLI. */
  sentBack?: ThreadSentBack[];
  /**
   * Messages other agent sessions sent into the chat (a teammate's report), oldest first:
   * never the person's words. Absent from an older CLI.
   */
  peers?: ThreadPeerMessage[];
  /**
   * The files the chat's own tool calls changed, as the agent named them; null when no
   * transcript was read. Absent from an older CLI.
   */
  edited?: string[] | null;
  /** The agent's own plan, its last to-do list; null when it kept none or no transcript was read. Absent from an older CLI. */
  plan?: ThreadPlanItem[] | null;
  /**
   * The tokens the chat used and a cost estimate; null when no transcript was read or it
   * carries no usage. Absent from an older CLI.
   */
  usage?: ThreadUsage | null;
  /**
   * The how-tos the agent saved in the chat with Harbor's tool, oldest first; null when no
   * transcript was read. Absent from an older CLI.
   */
  howTos?: ThreadHowTo[] | null;
  /**
   * The subagents the chat's agent started, oldest first; null when no Claude Code
   * transcript was read. Absent from an older CLI.
   */
  subagents?: ThreadSubagent[] | null;
  /**
   * Where the chat's latest work happens when the agent moved it out of the folder the
   * chat started in (`cli/src/commands/thread-working.ts`); null when it works where it
   * started. Absent from an older CLI.
   */
  workingIn?: ThreadWorkingIn | null;
  /**
   * The pull requests the chat worked on, whatever folder or branch they came from, the
   * one it touched last first (`cli/src/commands/thread-prs.ts`); null when no transcript
   * was read. Absent from an older CLI.
   */
  prs?: ThreadPr[] | null;
  /** What the agent left running in the background, while its process lives; absent when none. */
  background?: ThreadBackgroundTask[];
}

/** What a chat did to a pull request (`cli/src/commands/thread-prs.ts#ThreadPrAction`). */
export type ThreadPrAction = 'opened' | 'viewed' | 'checked' | 'merged' | 'readied' | 'edited' | 'commented' | 'reviewed' | 'closed' | 'reopened';

/** A pull request a chat worked on (`cli/src/commands/thread-prs.ts#ThreadPr`). */
export interface ThreadPr {
  /** `owner/name` on GitHub. */
  repo: string;
  number: number;
  url: string;
  /** When the chat first and last touched it, ISO. */
  firstAt: string;
  lastAt: string;
  did: ThreadPrAction[];
}

/** The folder a chat works in now (`cli/src/commands/thread-working.ts#WorkingIn`). */
export interface ThreadWorkingIn {
  /** The work tree's top folder. */
  cwd: string;
  /** The branch checked out there; absent when detached or unread. */
  branch?: string;
  /** When the work moved there, ISO. */
  since: string;
  /** How the move was seen, strongest first: a worktree it added, a `cd`, an edit, the agent's own folder. */
  how: 'worktree' | 'cd' | 'edit' | 'cwd';
  /** 'worktree': it shares the starting folder's git dir; 'clone': its own checkout of the same origin. */
  kind: 'worktree' | 'clone';
  /** The folder is gone (a worktree the agent removed): folder tools stay in the starting folder. */
  gone?: true;
}

/** One tool call a subagent made (`cli/src/commands/thread-subagents.ts#ThreadSubagentStep`). */
export interface ThreadSubagentStep {
  name: string;
  /** The command, file, pattern or address, on one short line; empty when none. */
  detail: string;
}

/** A subagent the chat's agent started (`cli/src/commands/thread-subagents.ts#ThreadSubagent`). */
export interface ThreadSubagent {
  /** The `Agent` call's tool-use id. */
  id: string;
  agentId: string | null;
  description: string;
  /** Its kind (`Explore`, `general-purpose`). */
  type: string;
  /** A teammate's name; null otherwise. */
  name: string | null;
  background: boolean;
  status: 'running' | 'done' | 'failed' | 'stopped';
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  steps: number;
  lastStep: ThreadSubagentStep | null;
  recentSteps: ThreadSubagentStep[];
  /** What it answered (for a failed one, why), trimmed; null before any. */
  answer: string | null;
  /** The index in `messages` of the person's message whose turn started it, or null. */
  messageIndex: number | null;
}

/** A how-to the agent saved in a chat (`cli/src/commands/thread-howtos.ts#ThreadHowTo`). */
export interface ThreadHowTo {
  at: string;
  title: string;
  /** `live`: agents get it now; `waiting`: it waits for a person in Review. */
  state: 'live' | 'waiting';
  /** The index in `messages` of the person's message whose turn it happened in, or null. */
  messageIndex: number | null;
}

/**
 * What an agent asked Harbor to save in a run (`harbor_record_learning`), read off the
 * tool call's input, so the chat can say what was saved where it happened.
 */
export interface HarborSave {
  /** The tool call's id, which its result names; null when the agent gives none. */
  call: string | null;
  /** The learning's words, as the agent sent them. */
  text: string;
  /** CONVENTION, PATTERN, GOTCHA, PREFERENCE or FACT, as the agent sent it; null when it sent none. */
  type: string | null;
}

/** What Harbor answered a save, read off the tool's result. */
export interface HarborSaveResult {
  /** The id Harbor gave it (`lrn_xxxx`, or `pref_<id>` for a preference); null when nothing new was saved. */
  ref: string | null;
  /** Agents get it now (put live, or a preference); false while it waits for review. */
  live: boolean;
}

/** Token counts (`cli/src/commands/thread-usage.ts#UsageTokens`). `input` is the input not read from the cache. */
export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** What one turn of a chat used (`cli/src/commands/thread-usage.ts#ThreadUsageTurn`). */
export interface ThreadUsageTurn extends UsageTokens {
  /** When the person's prompt was sent, or null for work before the first prompt. */
  at: string | null;
  model: string | null;
  /** US dollars at list prices, an estimate; null when the model has no price. */
  estimatedCostUsd: number | null;
}

/** What a whole chat used (`cli/src/commands/thread-usage.ts#ThreadUsage`). */
export interface ThreadUsage extends UsageTokens {
  models: string[];
  /** US dollars at list prices, an estimate; null when any of the chat's models has no price. */
  estimatedCostUsd: number | null;
  /** The date of the price table the estimate used. */
  pricesAsOf: string;
  turns: ThreadUsageTurn[];
  /** How full the context was at the chat's last model call; null when unknown or from an older CLI. */
  context: ThreadContext | null;
  /**
   * How the tokens were paid for (`cli/src/agent-billing.ts`): on the person's plan, where
   * `estimatedCostUsd` is a list-price equivalent and never money spent, or per token on an
   * API key. Null when it cannot be told, or from an older CLI.
   */
  billing: ThreadBilling | null;
  /** The plan's usage-limit windows as the chat's newest count left them; null when unknown or from an older CLI. */
  limits: PlanLimit[] | null;
}

/** How a chat's tokens were paid for (`cli/src/agent-billing.ts#ThreadBilling`). */
export type ThreadBilling = 'subscription' | 'api';

/** One usage-limit window of the person's plan (`cli/src/agent-billing.ts#PlanLimit`). */
export interface PlanLimit {
  /** The window in words: "5-hour limit", "Weekly limit". */
  label: string;
  /** Percent of the window's allowance used. Can pass 100. */
  usedPercent: number;
  /** The window's length in minutes; null when the agent does not say. */
  windowMinutes: number | null;
  /** When the window resets, ISO; null when the agent does not say. */
  resetsAt: string | null;
}

/** The context at a chat's last model call (`cli/src/commands/thread-usage.ts#ThreadContext`). */
export interface ThreadContext {
  /** Tokens in the context at that call. */
  used: number;
  /** The model's context window in tokens; null when it is not known. */
  window: number | null;
  model: string | null;
}

/** Something Harbor learned from a chat (`cli/src/commands/thread.ts#ThreadLearning`). */
export interface ThreadLearning {
  id: string;
  shortId: string | null;
  text: string;
  kind: string | null;
  status: 'staged' | 'live' | 'dismissed';
  createdAt: string;
  sessionId: string;
  said: string | null;
  recommendationId: string | null;
  rule: { type: 'convention' | 'fact'; id: string } | null;
  /** Index in `messages` of the person's message it came from, or null. */
  messageIndex: number | null;
}

/** One call Harbor's guard stopped in a chat (`cli/src/commands/thread.ts#ThreadBlock`). */
/** One turn Harbor's turn check sent back to the agent: an armed rule the turn broke. */
export interface ThreadSentBack {
  at: string;
  mode: 'block' | 'hold';
  via: 'command' | 'file';
  subject: string;
  ruleId: string;
  rule: string;
  messageIndex: number | null;
}

export interface ThreadBlock {
  at: string;
  outcome: 'denied' | 'asked';
  mode: 'block' | 'hold';
  via: 'command' | 'file' | 'mcp';
  subject: string;
  ruleId: string;
  rule: string;
  code: string | null;
  messageIndex: number | null;
}

/** One thread in full, or why it could not be read, in plain words. */
/** How a thread is read: `waitLearned` waits for Harbor's learnings rather than only a short grace. */
export interface ThreadReadOptions {
  waitLearned?: boolean;
}

export type ThreadReply = { ok: true; thread: ThreadDetail } | { ok: false; error: string };

/**
 * How much the agent may do on its own in a run: `ask` only reads (anything more
 * needs a person: Claude Code asks in the chat, the others do not do it), `edits`
 * may change files in the folder, `full` skips every question and sandbox. `plan`
 * reads and proposes a plan, changing nothing: each agent's own plan mode where it
 * has one, else its read-only mode with a line asking for a plan (thread-runs.ts).
 */
export type RunMode = 'ask' | 'edits' | 'full' | 'plan';

/** How hard the agent thinks, where its CLI takes a level (`effortArgs` in runners/shared.ts). */
export type RunEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A message the Threads page sends to a thread's agent, to carry on that same chat or start one. */
export interface ThreadSendRequest {
  /** The thread (session) id; for a new chat, a fresh UUID v4 the page made. */
  id: string;
  /** The agent that owns the chat, as the thread names it (`claude`, `codex`). */
  vendor: string;
  /** The folder the chat ran in: the agent runs there again. */
  cwd: string;
  /** What the person typed. */
  text: string;
  /** How much the agent may do on its own. */
  mode: RunMode;
  /** True to start a new chat under `id`, false to carry on the chat `id` names. */
  newChat: boolean;
  /**
   * The model to run on, as the agent's model flag takes it (an `AgentModel.id`), or
   * null for the agent's own default. 1 to 100 of `A-Z a-z 0-9 . _ : / [ ] -`.
   */
  model: string | null;
  /**
   * Images for the agent: absolute paths `attachToThread` answered, at most 5. Absent
   * or empty for none. A send takes only paths inside Harbor's own image folder.
   */
  images?: string[];
  /**
   * How hard the agent thinks, for Claude Code, Codex and Copilot; absent or null for
   * the agent's own default. Ignored for an agent whose CLI takes no level.
   */
  effort?: RunEffort | null;
  /**
   * A second opinion: the run reads and answers but may change nothing. `mode` is
   * taken as `ask` whatever the page sent, nothing is asked in the chat, and Claude
   * Code is also denied its file-writing tools (thread-runs.ts, `LOOK_ONLY_DENIED`).
   */
  lookOnly?: boolean;
  /**
   * False when the person said "Don't carry this" on a new chat's "Where you left off"
   * card: the agent runs with `HARBOR_LEFT_OFF=0`, so Harbor's prompt hook leaves the
   * brief out. Read on a new chat only.
   */
  leftOff?: boolean;
  /** A new chat: the chats its card left out (the one open beside it), by session ids. */
  leftOffExclude?: string[];
  /**
   * A new Claude Code chat that starts as a copy of this one (`--resume <forkOf>
   * --fork-session --session-id <id>`): for a chat running in another window.
   */
  forkOf?: string;
  /**
   * The agent's account to run on (agent-accounts.ts): an added account's id, or absent
   * (or `default`) for the person's normal one. Claude Code and Codex only.
   */
  account?: string;
}

/** One earlier chat in the repo, as `harbor threads --left-off --json` names it. */
export interface LeftOffChat {
  vendor: string;
  sessionId: string;
  /** When it was last seen (ISO). */
  at: string;
  /** Its first ask, cut. */
  title: string;
  /** The start of its last reply, plain text; its last ask when no reply was kept (`summaryFrom`). */
  summary: string;
  /** `asks` for a chat whose agent hands Harbor no reply (`codex exec`). */
  summaryFrom: 'reply' | 'asks';
  /** The agent's own plan, its last to-do list (at most 12 steps); null when it kept none. Absent from an older CLI. */
  plan?: ThreadPlanItem[] | null;
  /** The names of the files it changed, at most six. Absent from an older CLI. */
  files?: string[];
  /** How many plan steps are not done. Absent from an older CLI. */
  open?: number;
}

/** One step of a chat's plan (the agent's own to-do list). */
export interface ThreadPlanItem {
  text: string;
  done: boolean;
}

/**
 * The chats a new chat in a folder is briefed with, newest first, and the exact `<left_off>`
 * text the agent gets (null with no chats); empty when none or Harbor cannot say.
 */
export type LeftOffReply = { ok: true; chats: LeftOffChat[]; block: string | null } | { ok: false; error: string };

/** Which folder, and the chats to leave out (with all their sessions): the one open beside it. */
export interface LeftOffRequest {
  cwd: string;
  exclude?: string[];
}

/** Check one chat's last turn (`harbor check --turn`). */
export interface TurnCheckRequest {
  threadId: string;
  cwd: string;
}

/**
 * What the turn check sent back: `followUp` is the one message the agent gets next, and
 * `notice` the chat's line. `followUp: null` when the turn broke no armed rule.
 */
export type TurnCheckReply =
  | { ok: true; followUp: string | null; notice: string | null; rules: string[] }
  | { ok: false; error: string };

/** One image the page attaches: its MIME type and its bytes (PNG, JPEG, GIF or WebP, at most 10 MB). */
export interface ThreadAttachImage {
  type: string;
  data: Uint8Array;
}

/** Where the images were kept for the agent, or why they could not be, in plain words. */
export type ThreadAttachReply = { ok: true; paths: string[] } | { ok: false; error: string };

/** How a send started: the run its events carry, or why nothing was sent, in plain words. */
export type ThreadSendReply = { ok: true; runId: string } | { ok: false; error: string };

/**
 * The answer running in a chat now, for a page that lost it (a reload, Cmd+R, a
 * renderer that crashed): what was sent, how, and the events it streamed so far, in
 * order. The page that asks gets the run's further events (`threadRunning`).
 */
/** A chat the app runs an answer in, as the list asks for them (`threadsRunning`). */
export interface RunningThread {
  /** The chat's id: a new chat's own id once its agent said one. */
  threadId: string;
  vendor: string;
  cwd: string;
}

export interface ThreadRunning {
  runId: string;
  vendor: string;
  /** When the message went (ISO): the answer's elapsed time counts from here. */
  startedAt: string;
  /** The words the agent got. */
  text: string;
  mode: RunMode;
  model: string | null;
  effort: RunEffort | null;
  /** What it streamed so far that the chat shows: words, tools, saves and approval cards. */
  /**
   * A turn the agent took by itself after its answer ended (a background command it
   * started finished): no message of yours started it, and `text` is empty.
   */
  own?: boolean;
  events: ThreadRunEvent[];
}

/**
 * Words for an agent while it is answering ("Send now"): written to the running
 * Claude Code on its stream-json input, so it reads them after its current step,
 * without stopping (thread-runs.ts `ThreadRuns.steer`).
 */
export interface ThreadSteerRequest {
  threadId: string;
  text: string;
}

/**
 * The words went to the running agent, or why not. `live: false` means this agent or
 * this run cannot take words while it works (or the answer already ended): the page
 * sends them the old way, as the next turn.
 */
export type ThreadSteerReply = { ok: true } | { ok: false; error: string; live: false };

/**
 * The person's plan for one agent as its newest run on this computer reported it
 * (agent-plan.ts): how it signs in, and its usage-limit windows. Claude Code only today.
 */
export interface AgentPlanUsage {
  vendor: string;
  /** The added account it is for (agent-accounts.ts); absent for the default account. */
  account?: string;
  billing: ThreadBilling | null;
  /** The 5-hour and weekly windows, as last reported; empty when none was. */
  limits: PlanLimit[];
  /** When it was last reported (ISO). */
  at: string;
}

/**
 * A run that ended because its agent ran out of its plan's usage (limit-end.ts): the
 * page moves the chat to the next agent in the person's order.
 */
export interface RunLimit {
  vendor: string;
  /** The added account that ran out (agent-accounts.ts); absent for the default account. */
  account?: string;
  /** When the limit resets (ISO), when it is known. */
  resetsAt?: string;
  /** The window that ran out ("5-hour limit"), when it is known. */
  label?: string;
}

/**
 * What a run streams back, in order: the agent's reply text in chunks, each tool it
 * used (`detail` is one short line, at most 200 characters: the command, file or
 * address), and one `done` at the end. `session` carries the agent's own id for the
 * chat once it is known (a new Codex chat); `threadId` stays the id the page sent.
 */
export type ThreadRunEvent =
  | { runId: string; threadId: string; kind: 'session'; sessionId: string }
  /**
   * Words the agent finished. `replaces` names the growing words (`text-delta` keys)
   * these words are the whole of: they take the place of the first and the rest go.
   * Empty words with `replaces` take the growing words away (a reply the agent dropped).
   */
  | { runId: string; threadId: string; kind: 'text'; text: string; replaces?: string[] }
  /** Words as the agent writes them: append `text` to the growing words named `key`. */
  | { runId: string; threadId: string; kind: 'text-delta'; key: string; text: string }
  /** A tool the agent used; `saved` when it is Harbor's own save tool, read off its input. */
  | { runId: string; threadId: string; kind: 'tool'; name: string; detail: string; saved?: HarborSave }
  /** What Harbor answered a save (`saved.call` names it): the id it gave, or none when nothing new was saved. */
  | ({ runId: string; threadId: string; kind: 'harbor-saved'; call: string } & HarborSaveResult)
  /** A plan the agent proposed in plan mode through a tool of its own (Claude Code's ExitPlanMode). */
  | { runId: string; threadId: string; kind: 'plan'; text: string }
  /** The run's end. `limit` when it ended because the agent's usage ran out (limit-end.ts). */
  | { runId: string; threadId: string; kind: 'done'; ok: boolean; error?: string; limit?: RunLimit }
  /** The agent wants to do something that needs the person's OK: show the card. */
  | { runId: string; threadId: string; kind: 'approval'; approval: ApprovalAsk }
  /** A card was answered, by the person, by "Allow for this chat", or by the 10-minute clock. */
  | { runId: string; threadId: string; kind: 'approval-done'; approvalId: string; decision: 'allow' | 'deny' }
  /** Harbor answered an ask itself, from a yes the person gave before or a command that only reads: the chat shows one quiet line. */
  | { runId: string; threadId: string; kind: 'approval-auto'; auto: ApprovalAuto }
  /** The agent reported the person's plan anew (sign-in, limits): the newest reading. */
  | { runId: string; threadId: string; kind: 'agent-plan'; plan: AgentPlanUsage }
  /** The agent printed something, shown or not, at most every 15 seconds: it is not stuck. */
  | { runId: string; threadId: string; kind: 'alive' }
  /** Claude Code is compacting the chat: nothing prints until the summary is written. */
  | { runId: string; threadId: string; kind: 'compacting' };

/**
 * An ask Harbor answered for the person, with no card, because they already said yes
 * to it: `chat` is "Allow for this chat" on the same command (or tool) earlier in this
 * chat, `allow-once` is their `harbor allow-once` for this exact call, `read-only` is a
 * shell command Harbor proved only reads (`read-only-command.ts`). Nothing else is ever
 * answered for them: a rule that stops or holds a call never says yes.
 *
 * `count` is how many asks Harbor has answered in this chat since the app started,
 * this one included: the number a meter reads. Each one is also kept on this machine
 * as a row of `auto-answers.jsonl` in the Harbor folder (`ThreadRuns`'s `autoAnswerLog`).
 */
export interface ApprovalAuto {
  autoId: string;
  /** The agent's own name for the tool. */
  tool: string;
  action: ApprovalAsk['action'];
  /** The one line it names, as the card would have: the command, file, address or tool. */
  detail: string;
  why: 'chat' | 'allow-once' | 'read-only';
  /** The chat's grant that answered (`chat` only): `forgetApprovalGrant` takes it back. */
  grantId: string | null;
  /** The guardrail the allow-once lifted (`allow-once` only). */
  rule: ApprovalRule | null;
  /** The reason the person typed to `harbor allow-once`, when they typed one. */
  reason: string | null;
  /** When Harbor answered (ISO time). */
  at: string;
  count: number;
}

/** Forget one "Allow for this chat" answer, from the chat's "Harbor allowed" line. */
export interface ThreadForgetGrant {
  threadId: string;
  grantId: string;
}

/**
 * One call an agent wants to make that needs the person's OK (Claude Code in `ask`
 * mode, and in `edits` mode for anything but an edit). Strings are clipped: `detail`
 * to one line of 200 characters, `body` and each side of `diff` to 4,000.
 */
export interface ApprovalAsk {
  approvalId: string;
  /** The agent's own name for the tool (`Bash`, `Edit`, `mcp__github__create_pr`). */
  tool: string;
  /** What kind of thing it is: run a command, change or write a file, fetch from the web, or use a tool. */
  action: 'run' | 'edit' | 'write' | 'fetch' | 'use';
  /** The one line it names: the command, file, address, or tool. */
  detail: string;
  /** The agent's own word on why (a command's description), or the tool's server; null when none. */
  note: string | null;
  /** The command in full, a file's new text, or the input as JSON; null when the line says it all. */
  body: string | null;
  /** An edit as the text before and after. */
  diff: { before: string; after: string } | null;
  /** The file it touches, when it touches one. */
  file: string | null;
  /** What "Allow for this chat" covers, in words ("this exact command", "every Edit"). */
  scope: string;
  /** The folder the agent runs in. */
  cwd: string;
  /** When an unanswered card becomes a no (ISO time): 10 minutes after it is asked. */
  expiresAt: string;
  /**
   * The Harbor rule that made the agent ask (a guardrail in Hold), when one did;
   * null when the ask is the agent's own permission prompt.
   */
  rule: ApprovalRule | null;
}

/** A rule behind an ask: its id, and its words as the card shows them (one line, at most 300 characters). */
export interface ApprovalRule {
  id: string;
  text: string;
}

/** The person's answer: this once, this and its like for the rest of the chat (while the app runs), or no. */
export type ApprovalDecision = 'allow' | 'allow-always' | 'deny';

/** An answer to one card, from the page. `reason` (a no's why) goes to the agent, at most 500 characters. */
export interface ThreadApprovalAnswer {
  runId: string;
  approvalId: string;
  decision: ApprovalDecision;
  reason?: string;
}

/** The agents Harbor knows, by the vendor id a thread carries. */
export type AgentVendor = 'claude' | 'codex' | 'cursor' | 'copilot' | 'gemini' | 'opencode' | 'antigravity';

/** One model the model picker offers: `id` is what goes to the agent's model flag. */
export interface AgentModel {
  id: string;
  label: string;
  note?: string;
  /**
   * False: the agent's own catalog has it, but the account it is signed in to
   * cannot use it (Codex lists every model it ships with, and separately the
   * ones the account's plan allows). Absent when Harbor cannot tell or it can.
   */
  onAccount?: false;
}

/** One agent on this machine: whether it is installed, its version, and its models. */
export interface AgentCatalogEntry {
  vendor: AgentVendor;
  /** What a person calls it: "Claude Code", "Codex", "Cursor", "Copilot", "Gemini CLI", "OpenCode". */
  name: string;
  /** Its binary is on the PATH the app runs agents with. */
  installed: boolean;
  /** The first line of `<bin> --version`, at most 60 characters, or null when it did not answer. */
  version: string | null;
  /** What the model picker offers; empty means the agent's default only. */
  models: AgentModel[];
  /**
   * The model the agent runs on when none is picked: the one the person set in
   * its own config, when Harbor can read it. When that one is not on the
   * account (`settingNotOnAccount`), the first model the account can use.
   */
  defaultModel: string | null;
  /** The model the person's config names, when the account cannot use it; `defaultModel` is then another. */
  settingNotOnAccount?: string;
  /** How hard it thinks by its own config, when Harbor can read it. */
  effort: AgentEffortSetting;
}

/** An agent's own effort setting: its level, and per model id where it keeps one. */
export interface AgentEffortSetting {
  level: RunEffort | null;
  byModel: Record<string, RunEffort>;
}

/** Every agent Harbor knows, installed or not, in a fixed order. */
export interface AgentCatalog {
  agents: AgentCatalogEntry[];
}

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
   * How Harbor is set up for one chat's folder (`harbor status --json` there, and
   * whether the guard stops commands). Reads only; `folder` must be a full path.
   */
  folderSetup(folder: string): Promise<FolderSetupReply>;
  /** `harbor on` or `harbor off` in the listed project `folder` is in. */
  setHarborHere(folder: string, on: boolean): Promise<HarborHereReply>;
  /** Connect one agent to Harbor: the `init` `harbor update` re-runs, with that agent named. */
  connectAgent(vendor: string): Promise<ConnectAgentReply>;
  /**
   * Ask `harbor check` which rule stops `command`: in the listed project `projectId`,
   * or in every listed project when it is null. Runs nothing and sends nothing.
   */
  checkCommand(command: string, projectId: string | null): Promise<CheckReply>;
  /**
   * Let one stopped call through, once (`harbor allow-once <code> --because "<why>"`).
   * The code is the one the refusal carried; the reason is required.
   */
  allowOnce(code: string, because: string): Promise<AllowOnceReply>;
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
  /** Every MCP server each agent has at user scope, and what each agent without it would get. Reads only. */
  mcpServers(): Promise<McpServersReply>;
  /** "Add to the others": one server into every agent without it, after asking with the exact lines. */
  addMcpServer(id: string): Promise<McpWriteReply>;
  /** Take back the last `addMcpServer`, after asking. */
  undoMcpWrite(): Promise<McpWriteReply>;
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
  /**
   * The AI titles kept for these chats; the ones without one are queued for the person's own
   * agent to write (`chat-titles.ts`), and each arrives on `onChatTitle`. Never waits on a call.
   */
  chatTitles(request: ChatTitlesRequest): Promise<ChatTitlesReply>;
  /** Calls `listener` with each AI title as it lands. Returns the unsubscribe. */
  onChatTitle(listener: (event: ChatTitleEvent) => void): () => void;
  /**
   * One thread's whole chat and Harbor's memory events (`harbor thread <id> --json`). Reads only.
   * `waitLearned` waits for what Harbor learned (`--wait-learned`), for a read that came back `learnedLate`.
   */
  thread(id: string, options?: ThreadReadOptions): Promise<ThreadReply>;
  /**
   * Send a message to the thread's agent, carrying on the same chat; the reply streams
   * to `onThreadEvent`. Claude Code only for now. One run per thread at a time.
   */
  sendToThread(request: ThreadSendRequest): Promise<ThreadSendReply>;
  /** Stop the run in a thread; its listeners hear `done` with "Stopped.". */
  stopThread(threadId: string): Promise<{ ok: boolean }>;
  /**
   * The answer running in this chat, so a page that lost it (a reload) shows it again:
   * its further events come to this page on `onThreadEvent`. Null when none runs.
   */
  threadRunning(threadId: string): Promise<ThreadRunning | null>;
  /** Every chat the app runs an answer in, so a page that lost them lists them as running. */
  threadsRunning(): Promise<RunningThread[]>;
  /**
   * "Send now" while Claude Code answers: the words go to the running agent, which
   * reads them after its current step. Other agents answer `live: false`.
   */
  steerThread(request: ThreadSteerRequest): Promise<ThreadSteerReply>;
  /**
   * The person's plan for an agent's account (the default one when left out) as its
   * newest run here reported it; null when none did. Reads only.
   */
  agentPlan(vendor: string, account?: string): Promise<AgentPlanUsage | null>;
  /** Every account of the agents that can have more than one (agent-accounts.ts). Reads only. */
  agentAccounts(): Promise<AgentAccountsReply>;
  /** Add a named account to Claude Code or Codex: a folder of its own in the app's folder. */
  addAgentAccount(request: { vendor: string; name: string }): Promise<AddAgentAccountReply>;
  /** Forget an added account and remove its folder. */
  removeAgentAccount(request: { vendor: string; account: string }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** The command that signs in to an account, for the chat's terminal. Reads only. */
  agentSignIn(request: { vendor: string; account: string }): Promise<AgentSignInReply>;
  /**
   * Keep one message's images (at most 5) where the agent can read them: a fresh
   * folder in the app's temp folder, removed when the run ends. Answers the paths.
   */
  attachToThread(images: ThreadAttachImage[]): Promise<ThreadAttachReply>;
  /**
   * One image a person put in a thread's message, as a `data:` URL: only a ref `thread`
   * listed for that thread, a PNG, JPEG, GIF or WebP of at most 10 MB. Reads only.
   */
  threadImage(request: ThreadImageRequest): Promise<ThreadImageReply>;
  /** Calls `listener` with every event of the runs this page started. Returns the unsubscribe. */
  onThreadEvent(listener: (event: ThreadRunEvent) => void): () => void;
  /** Answer one approval card of a run; false when it no longer waits (answered, timed out, run over). */
  answerApproval(answer: ThreadApprovalAnswer): Promise<{ ok: boolean }>;
  /**
   * Forget one "Allow for this chat" answer (an `approval-auto` event's `grantId`): the
   * next such call in the chat asks again. False when the chat holds no such grant.
   */
  forgetApprovalGrant(request: ThreadForgetGrant): Promise<{ ok: boolean }>;
  /**
   * "Where you left off" for a new chat in `cwd`: the last chats in its repo, any agent, as
   * the prompt hook would brief the agent with them. Reads only.
   */
  leftOff(request: LeftOffRequest): Promise<LeftOffReply>;
  /**
   * The turn check for an agent whose own Stop hook cannot send it back (Codex as `codex
   * exec`): which armed rule the chat's last turn broke, recorded as sent back once.
   */
  checkTurn(request: TurnCheckRequest): Promise<TurnCheckReply>;
  /**
   * The six agents: installed or not, their versions, the models each can run on and
   * the person's default. Reads only; what the agents list is kept for 10 minutes.
   */
  agentCatalog(): Promise<AgentCatalog>;
  /**
   * What changed in a chat's folder: uncommitted work against HEAD, untracked files as
   * added, as unified diffs capped at 200 KB. Reads only; `cwd` must be a full path.
   * `focus` (the chat's own files, absolute or from `cwd`) gets the 200 KB first.
   */
  threadChanges(request: { cwd: string; focus?: string[] }): Promise<ThreadChangesReply>;
  /**
   * The turns Harbor ran in a chat, each with a checkpoint before and after it, and the
   * reverts that can be undone. Turns run outside Harbor have none. Reads only.
   */
  threadTurns(request: { threadId: string; cwd: string }): Promise<ThreadTurnsReply>;
  /** What one finished turn changed: its before checkpoint against its after. Reads only. */
  threadTurnDiff(request: { threadId: string; cwd: string; turn: number }): Promise<TurnDiffReply>;
  /** What "Revert to before this turn" would lose, as diffs. Writes nothing. */
  threadRevertPreview(request: { threadId: string; cwd: string; turn: number }): Promise<TurnDiffReply>;
  /**
   * Put the files Harbor's turns changed since `turn` back as they were before it; the
   * tree as it is now is kept, so `threadUndoRevert` can bring it back. Never while the
   * chat's agent is answering.
   */
  threadRevert(request: { threadId: string; cwd: string; turn: number }): Promise<TurnRevertReply>;
  /** Undo a revert: its files return to how they were just before it. */
  threadUndoRevert(request: { threadId: string; cwd: string; revertId: string }): Promise<RevertUndoReply>;
  /**
   * The files in a chat's folder for `@` in the box: `git ls-files`, tracked and
   * untracked-but-not-ignored, at most 5,000. Reads only; `cwd` must be a full path.
   */
  threadFiles(request: { cwd: string }): Promise<ThreadFilesReply>;
  /**
   * Claude Code's custom commands for `/` in the box, from the folder's
   * `.claude/commands` and the person's own. Reads only; empty for other agents.
   */
  agentCommands(request: { cwd: string; vendor: string }): Promise<AgentCommandsReply>;
  /**
   * "In a new worktree" on a new chat: `git worktree add -b harbor/<slug>` beside the
   * repo, from its current HEAD or the `base` branch picked. The answer is the folder
   * the chat runs in.
   */
  createWorktree(request: { cwd: string; prompt: string; base?: string | null }): Promise<WorktreeCreateReply>;
  /**
   * A folder for a new chat beyond the ones chats ran in: `pick` opens the native
   * folder picker, `plain` answers `~/Harbor Chats`, made on first use, for a chat
   * with no project.
   */
  chatFolder(kind: ChatFolderKind): Promise<ChatFolderReply>;
  /** The branches a new worktree can start from, newest first. Reads only. */
  worktreeBranches(request: { cwd: string }): Promise<WorktreeBranchesReply>;
  /**
   * Remove a chat's worktree (`git worktree remove`). Changes in it refuse it with
   * `dirty` unless `force`; the branch is never deleted.
   */
  removeWorktree(request: { path: string; force?: boolean }): Promise<WorktreeRemoveReply>;
  /**
   * Open any file on this computer (a full path) in the chosen code editor, from a
   * chat or a diff; with no editor to run it, the file is shown in its folder.
   */
  openInEditor(path: string): Promise<OpenInEditorReply>;
  /**
   * "Open folder in editor" from a chat's header: a folder (a full path) in the
   * chosen code editor; with no code editor, it is shown in the file manager.
   */
  openFolderInEditor(path: string): Promise<OpenInEditorReply>;
  /**
   * Open a file an agent named (a full path) by its kind: an image, PDF, video or
   * audio file in the system's viewer, a folder in Finder, any other file in the
   * chosen code editor (`file-preview.ts`).
   */
  openFile(path: string): Promise<OpenFileReply>;
  /**
   * A thumbnail's bytes for an image an agent named (a full path): a PNG, JPEG,
   * GIF or WebP file of at most 8 MB, checked by its first bytes. With the
   * `mtimeMs` the page has, an unchanged file comes back `unchanged`.
   */
  fileImage(request: { path: string; mtimeMs?: number }): Promise<FileImageReply>;
  /**
   * A text file's words for the in-app file view (a full path): a plain file of at
   * most 2 MB with no NUL byte in its first 8 KB. With the `mtimeMs` the page has,
   * an unchanged file comes back `unchanged`.
   */
  readTextFile(request: { path: string; mtimeMs?: number }): Promise<TextFileReply>;
  /** The dock badge: how many chats have an approval waiting on you; 0 clears it. */
  setBadgeCount(count: number): void;
  /** The Changes tab's branch line: branch, upstream, ahead and behind, what can be done. Reads only. */
  gitStatus(request: { cwd: string }): Promise<GitStatusReply>;
  /**
   * Commit exactly the files shown (`git add -- <paths>`, then `git commit --only`),
   * never `git add -A`. Refused while the chat's agent is answering.
   */
  gitCommit(request: GitCommitRequest): Promise<GitCommitReply>;
  /** Undo that commit (a soft reset), only while HEAD is still it and it is not pushed. */
  gitUndoCommit(request: GitUndoRequest): Promise<GitUndoReply>;
  /** Push the branch to its upstream, or set origin/<branch>; never forced; the default branch needs `toDefault`. */
  gitPush(request: GitPushRequest): Promise<GitPushReply>;
  /** `gh pr create --web` for the pushed branch: opens GitHub's form, creates nothing. */
  gitOpenPullRequest(request: { cwd: string }): Promise<GitPullRequestReply>;
  /** The PR tab: the chat branch's pull requests on GitHub (`gh pr list --head`), newest first. Reads only. */
  threadPullRequests(request: { cwd: string }): Promise<ThreadPrsReply>;
  /** One pull request's CI checks (`gh pr checks --json`). Reads only. */
  threadPrChecks(request: { cwd: string; repo: string; number: number }): Promise<PrChecksReply>;
  /** One pull request by repo and number (`gh pr view --json`): the ones a chat worked on. Reads only. */
  threadPullRequest(request: { cwd: string; repo: string; number: number }): Promise<PullRequestReply>;
  /** The end of a failed Actions job's log, from the check's link (`gh run view --log-failed`). Reads only. */
  threadCheckLog(request: { cwd: string; link: string }): Promise<CheckLogReply>;
  /**
   * Merge one pull request (`gh pr merge --squash|--merge|--rebase`, the first the repo
   * allows), only when it is open, mergeable, clean and its head is still `head`.
   * Never `--admin`, `--auto` or `--delete-branch`. The PR tab's Merge button.
   */
  threadMergePullRequest(request: { cwd: string; repo: string; number: number; head: string }): Promise<MergePullRequestReply>;
  /**
   * The Scripts tab: a folder's package.json scripts and Makefile targets, and the runs
   * in that folder (per folder, not per chat). Reads only; `folder` must be a full path.
   */
  listScripts(request: { folder: string }): Promise<ScriptsListReply>;
  /**
   * Run one listed script by name; its output streams to `onScriptEvent`. `where` is the
   * workspace package it is in, as listed (omitted or empty: the folder itself).
   */
  runScript(request: { folder: string; name: string; source: ScriptSource; where?: string }): Promise<ScriptRunReply>;
  /** Stop a run: SIGTERM to its process group, SIGKILL after 3 seconds. */
  stopScript(runId: string): Promise<ScriptStopReply>;
  /** Take a finished run off the folder's list. */
  clearScriptRun(runId: string): Promise<ScriptStopReply>;
  /** Open a local address a script printed (http://localhost:3000) in the browser. */
  openScriptUrl(url: string): Promise<{ ok: boolean }>;
  /** Every run's start, output and end, in any folder. Returns the unsubscribe. */
  onScriptEvent(listener: (event: ScriptEvent) => void): () => void;
  /**
   * The terminal drawer: the chat's shell in a pane (0, or 1 for the split), the
   * running one or a new login shell in `cwd`. Its output streams to `onTerminalEvent`.
   */
  openTerminal(request: TerminalOpenRequest): Promise<TerminalOpenReply>;
  /** Keys typed in a pane; sent, not awaited. */
  writeTerminal(id: string, data: string): void;
  /** A pane's new size in characters; sent, not awaited. */
  resizeTerminal(id: string, cols: number, rows: number): void;
  /** End a shell (the pane's close button). */
  closeTerminal(id: string): Promise<TerminalCloseReply>;
  /** Every shell's output and end. Returns the unsubscribe. */
  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void;
  /** Whether this Mac can dictate into the reply box, and in which language. Asks for no permission. */
  dictationStatus(): Promise<DictationStatus>;
  /**
   * Listen in `locale` (one of `dictationStatus().languages`; the default when left out). The
   * first time macOS asks for the microphone and speech recognition. Words go to `onDictationEvent`.
   */
  startDictation(locale?: string): Promise<DictationStartReply>;
  /** Stop listening: the final words follow, then the end. */
  stopDictation(): Promise<DictationReply>;
  /** Stop listening and drop the words. */
  cancelDictation(): Promise<DictationReply>;
  /** Dictation's level, words and end. Returns the unsubscribe. */
  onDictationEvent(listener: (event: DictationEvent) => void): () => void;
  /** The OS the app runs on (`process.platform`): the page words "this Mac" or "this computer" by it. */
  readonly platform: NodeJS.Platform;
}

/** The editors found, first the default, and the one in use. */
export interface EditorChoice {
  found: string[];
  chosen: string;
}

/** The IPC channels behind the bridge: one per function, `onScan` has two, and `onThreadEvent` only listens. */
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
  folderSetup: 'harbor:folder-setup',
  setHarborHere: 'harbor:set-harbor-here',
  connectAgent: 'harbor:connect-agent',
  checkCommand: 'harbor:check-command',
  allowOnce: 'harbor:allow-once',
  fileVersions: 'harbor:file-versions',
  restoreVersions: 'harbor:restore-versions',
  mcpServers: 'harbor:mcp-servers',
  addMcpServer: 'harbor:add-mcp-server',
  undoMcpWrite: 'harbor:undo-mcp-write',
  usageCount: 'harbor:usage-count',
  setUsageCount: 'harbor:set-usage-count',
  threads: 'harbor:threads',
  chatTitles: 'harbor:chat-titles',
  /** Main to page: one AI title that just landed. */
  chatTitle: 'harbor:chat-title',
  thread: 'harbor:thread',
  threadSend: 'harbor:thread-send',
  threadStop: 'harbor:thread-stop',
  threadRunning: 'harbor:thread-running',
  threadsRunning: 'harbor:threads-running',
  threadSteer: 'harbor:thread-steer',
  agentPlan: 'harbor:agent-plan',
  agentAccounts: 'harbor:agent-accounts',
  addAgentAccount: 'harbor:add-agent-account',
  removeAgentAccount: 'harbor:remove-agent-account',
  agentSignIn: 'harbor:agent-sign-in',
  threadAttach: 'harbor:thread-attach',
  threadImage: 'harbor:thread-image',
  /** Main to page: a run's events, sent to the page that started it. */
  threadEvent: 'harbor:thread-event',
  agentCatalog: 'harbor:agent-catalog',
  threadApprove: 'harbor:thread-approve',
  threadForgetGrant: 'harbor:thread-forget-grant',
  threadLeftOff: 'harbor:thread-left-off',
  threadTurnCheck: 'harbor:thread-turn-check',
  threadChanges: 'harbor:thread-changes',
  threadTurns: 'harbor:thread-turns',
  threadTurnDiff: 'harbor:thread-turn-diff',
  threadRevertPreview: 'harbor:thread-revert-preview',
  threadRevert: 'harbor:thread-revert',
  threadUndoRevert: 'harbor:thread-undo-revert',
  threadFiles: 'harbor:thread-files',
  agentCommands: 'harbor:agent-commands',
  createWorktree: 'harbor:create-worktree',
  chatFolder: 'harbor:chat-folder',
  removeWorktree: 'harbor:remove-worktree',
  worktreeBranches: 'harbor:worktree-branches',
  openInEditor: 'harbor:open-in-editor',
  openFolderInEditor: 'harbor:open-folder-in-editor',
  openFile: 'harbor:open-file',
  fileImage: 'harbor:file-image',
  readTextFile: 'harbor:read-text-file',
  setBadgeCount: 'harbor:set-badge-count',
  gitStatus: 'harbor:git-status',
  gitCommit: 'harbor:git-commit',
  gitUndoCommit: 'harbor:git-undo-commit',
  gitPush: 'harbor:git-push',
  gitOpenPullRequest: 'harbor:git-open-pull-request',
  threadPullRequests: 'harbor:thread-pull-requests',
  threadPrChecks: 'harbor:thread-pr-checks',
  threadPullRequest: 'harbor:thread-pull-request',
  threadCheckLog: 'harbor:thread-check-log',
  threadMergePullRequest: 'harbor:thread-merge-pull-request',
  listScripts: 'harbor:list-scripts',
  runScript: 'harbor:run-script',
  stopScript: 'harbor:stop-script',
  clearScriptRun: 'harbor:clear-script-run',
  openScriptUrl: 'harbor:open-script-url',
  /** Main to page: a script run's start, output and end. */
  scriptEvent: 'harbor:script-event',
  terminalOpen: 'harbor:terminal-open',
  terminalWrite: 'harbor:terminal-write',
  terminalResize: 'harbor:terminal-resize',
  terminalClose: 'harbor:terminal-close',
  /** Main to page: a terminal's output and its end. */
  terminalEvent: 'harbor:terminal-event',
  dictationStatus: 'harbor:dictation-status',
  startDictation: 'harbor:start-dictation',
  stopDictation: 'harbor:stop-dictation',
  cancelDictation: 'harbor:cancel-dictation',
  /** Main to page: dictation's level, words and end. */
  dictationEvent: 'harbor:dictation-event',
} as const;

/** A bridge call by its name (`hideProject`), as `capabilities` lists them. */
export type BridgeCall = keyof typeof CHANNELS;

/** The channels main only sends on: no handler answers them. */
const SEND_ONLY: ReadonlySet<BridgeCall> = new Set<BridgeCall>(['scanState', 'threadEvent', 'scriptEvent', 'terminalEvent', 'chatTitle', 'dictationEvent']);

/**
 * The calls this build's main process answers: every channel above but the ones
 * it only sends (`desktop-ipc.test.ts` checks main.ts registers each). A page
 * asks, because a reload (Cmd+R) loads a new preload while an older main
 * process, started before the update, is still running.
 */
export function mainCapabilities(): BridgeCall[] {
  return (Object.keys(CHANNELS) as BridgeCall[]).filter((name) => !SEND_ONLY.has(name));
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
