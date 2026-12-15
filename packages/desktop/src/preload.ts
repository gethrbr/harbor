// The only code the page can reach. Sandboxed, so it may require nothing but
// `electron`; esbuild bundles `bridge.ts` in, and its type import is erased.
import { contextBridge, ipcRenderer } from 'electron';

import {
  CHANNELS,
  plainInvoke,
  RESTART_HARBOR,
  type AgentCatalog,
  type AllowOnceReply,
  type ApplyResult,
  type FindingApplyReply,
  type CheckReply,
  type ConnectReply,
  type EditorChoice,
  type HarborBridge,
  type HiddenReply,
  type LeftOffReply,
  type TurnCheckReply,
  type ListedProject,
  type ProjectReply,
  type RestoreReply,
  type ScanReply,
  type ScanState,
  type SetupReport,
  type ThreadAttachReply,
  type ThreadImageReply,
  type ThreadReply,
  type ThreadRunEvent,
  type RunningThread,
  type ThreadRunning,
  type ThreadSendReply,
  type ThreadSteerReply,
  type AddAgentAccountReply,
  type AgentAccountsReply,
  type AgentPlanUsage,
  type AgentSignInReply,
  type ThreadsReply,
  type ChatTitleEvent,
  type ChatTitlesReply,
  type UpdateReply,
  type UsageReply,
  type VersionsReply,
  type McpServersReply,
  type McpWriteReply,
} from './bridge.js';
import type { ThreadChangesReply } from './thread-changes.js';
import type { RevertUndoReply, ThreadTurnsReply, TurnDiffReply, TurnRevertReply } from './thread-checkpoints.js';
import type { FileImageReply, OpenFileReply, TextFileReply } from './file-preview.js';
import type { OpenInEditorReply } from './open-in-editor.js';
import type { ConnectAgentReply, FolderSetupReply, HarborHereReply } from './folder-setup.js';
import type { GitCommitReply, GitPullRequestReply, GitPushReply, GitStatusReply, GitUndoReply } from './git-actions.js';
import type { AgentCommandsReply, ThreadFilesReply } from './thread-composer.js';
import type { ChatFolderReply } from './chat-folders.js';
import type { WorktreeBranchesReply, WorktreeCreateReply, WorktreeRemoveReply } from './thread-worktrees.js';
import type { ScriptEvent, ScriptRunReply, ScriptsListReply, ScriptStopReply } from './project-scripts.js';
import type { CheckLogReply, MergePullRequestReply, PrChecksReply, PullRequestReply, ThreadPrsReply } from './thread-prs.js';
import type { TerminalCloseReply, TerminalEvent, TerminalOpenReply } from './terminals.js';
import type { DictationEvent, DictationReply, DictationStartReply, DictationStatus } from './dictation.js';

// Every call made plain: a handler the running main process lacks (a reload after
// an update) says to restart Harbor, never Electron's raw IPC line.
const invoke = plainInvoke((channel, ...args) => ipcRenderer.invoke(channel, ...args));

const bridge: HarborBridge = {
  // A sandboxed preload still has `process.platform`.
  platform: process.platform,
  scanNow: async () => {
    const reply = await invoke<ScanReply>(CHANNELS.scanNow);
    if (!reply.ok) throw new Error(reply.error);
  },
  onScan: (listener) => {
    // The newest state wins: the answer to "where is it now" can arrive after
    // a change event sent later.
    let seen = -1;
    let subscribed = true;
    const deliver = (state: ScanState | null): void => {
      if (!subscribed || state === null || state.seq <= seen) return;
      seen = state.seq;
      listener(state);
    };
    const handler = (_event: unknown, state: ScanState): void => deliver(state);
    ipcRenderer.on(CHANNELS.scanState, handler);
    // A main process from before this update has no scan state and never
    // sends one: say so, or the page would wait on "Reading" for ever.
    void invoke<ScanState | null>(CHANNELS.scanStateNow).then(deliver, (err: unknown) =>
      deliver({ seq: 0, state: 'failed', error: err instanceof Error ? err.message : RESTART_HARBOR })
    );
    return () => {
      subscribed = false;
      ipcRenderer.removeListener(CHANNELS.scanState, handler);
    };
  },
  applyChanges: (changes) => invoke<ApplyResult>(CHANNELS.applyChanges, changes),
  applyFinding: (findingId, changes) => invoke<FindingApplyReply>(CHANNELS.applyFinding, findingId, changes),
  undo: (historyId) => invoke<{ ok: boolean }>(CHANNELS.undo, historyId),
  addProject: () => invoke<ConnectReply>(CHANNELS.addProject),
  connectProject: (id) => invoke<ConnectReply>(CHANNELS.connectProject, id),
  bindProject: (id, spaceId) => invoke<ConnectReply>(CHANNELS.bindProject, id, spaceId),
  listedProjects: () => invoke<ListedProject[]>(CHANNELS.listedProjects),
  openProject: (id, where) => {
    ipcRenderer.send(CHANNELS.openProject, id, where);
  },
  hideProject: (id) => invoke<ProjectReply>(CHANNELS.hideProject, id),
  showProject: (path) => invoke<ProjectReply>(CHANNELS.showProject, path),
  hiddenProjects: () => invoke<HiddenReply>(CHANNELS.hiddenProjects),
  openPath: (path) => {
    ipcRenderer.send(CHANNELS.openPath, path);
  },
  revealPath: (path) => {
    ipcRenderer.send(CHANNELS.revealPath, path);
  },
  editors: () => invoke<EditorChoice>(CHANNELS.editors),
  setEditor: (name) => invoke<EditorChoice>(CHANNELS.setEditor, name),
  capabilities: () => invoke<string[]>(CHANNELS.capabilities),
  doctor: () => invoke<SetupReport>(CHANNELS.doctor),
  runUpdate: () => invoke<UpdateReply>(CHANNELS.runUpdate),
  folderSetup: (folder) => invoke<FolderSetupReply>(CHANNELS.folderSetup, folder),
  setHarborHere: (folder, on) => invoke<HarborHereReply>(CHANNELS.setHarborHere, folder, on),
  connectAgent: (vendor) => invoke<ConnectAgentReply>(CHANNELS.connectAgent, vendor),
  checkCommand: (command, projectId) => invoke<CheckReply>(CHANNELS.checkCommand, command, projectId),
  allowOnce: (code, because) => invoke<AllowOnceReply>(CHANNELS.allowOnce, code, because),
  fileVersions: (query) => invoke<VersionsReply>(CHANNELS.fileVersions, query),
  restoreVersions: (ids, historyId) => invoke<RestoreReply>(CHANNELS.restoreVersions, ids, historyId),
  mcpServers: () => invoke<McpServersReply>(CHANNELS.mcpServers),
  addMcpServer: (id) => invoke<McpWriteReply>(CHANNELS.addMcpServer, id),
  undoMcpWrite: () => invoke<McpWriteReply>(CHANNELS.undoMcpWrite),
  usageCount: () => invoke<UsageReply>(CHANNELS.usageCount),
  setUsageCount: (on) => invoke<UsageReply>(CHANNELS.setUsageCount, on),
  threads: () => invoke<ThreadsReply>(CHANNELS.threads),
  chatTitles: (request) => invoke<ChatTitlesReply>(CHANNELS.chatTitles, request),
  onChatTitle: (listener) => {
    const handler = (_event: unknown, event: ChatTitleEvent): void => listener(event);
    ipcRenderer.on(CHANNELS.chatTitle, handler);
    return () => {
      ipcRenderer.removeListener(CHANNELS.chatTitle, handler);
    };
  },
  thread: (id, options) => invoke<ThreadReply>(CHANNELS.thread, id, options ?? {}),
  sendToThread: (request) => invoke<ThreadSendReply>(CHANNELS.threadSend, request),
  agentCatalog: () => invoke<AgentCatalog>(CHANNELS.agentCatalog),
  threadChanges: (request) => invoke<ThreadChangesReply>(CHANNELS.threadChanges, request),
  threadTurns: (request) => invoke<ThreadTurnsReply>(CHANNELS.threadTurns, request),
  threadTurnDiff: (request) => invoke<TurnDiffReply>(CHANNELS.threadTurnDiff, request),
  threadRevertPreview: (request) => invoke<TurnDiffReply>(CHANNELS.threadRevertPreview, request),
  threadRevert: (request) => invoke<TurnRevertReply>(CHANNELS.threadRevert, request),
  threadUndoRevert: (request) => invoke<RevertUndoReply>(CHANNELS.threadUndoRevert, request),
  threadFiles: (request) => invoke<ThreadFilesReply>(CHANNELS.threadFiles, request),
  agentCommands: (request) => invoke<AgentCommandsReply>(CHANNELS.agentCommands, request),
  createWorktree: (request) => invoke<WorktreeCreateReply>(CHANNELS.createWorktree, request),
  chatFolder: (kind) => invoke<ChatFolderReply>(CHANNELS.chatFolder, kind),
  removeWorktree: (request) => invoke<WorktreeRemoveReply>(CHANNELS.removeWorktree, request),
  worktreeBranches: (request) => invoke<WorktreeBranchesReply>(CHANNELS.worktreeBranches, request),
  openInEditor: (path) => invoke<OpenInEditorReply>(CHANNELS.openInEditor, path),
  openFolderInEditor: (path) => invoke<OpenInEditorReply>(CHANNELS.openFolderInEditor, path),
  openFile: (path) => invoke<OpenFileReply>(CHANNELS.openFile, path),
  fileImage: (request) => invoke<FileImageReply>(CHANNELS.fileImage, request),
  readTextFile: (request) => invoke<TextFileReply>(CHANNELS.readTextFile, request),
  gitStatus: (request) => invoke<GitStatusReply>(CHANNELS.gitStatus, request),
  gitCommit: (request) => invoke<GitCommitReply>(CHANNELS.gitCommit, request),
  gitUndoCommit: (request) => invoke<GitUndoReply>(CHANNELS.gitUndoCommit, request),
  gitPush: (request) => invoke<GitPushReply>(CHANNELS.gitPush, request),
  gitOpenPullRequest: (request) => invoke<GitPullRequestReply>(CHANNELS.gitOpenPullRequest, request),
  threadPullRequests: (request) => invoke<ThreadPrsReply>(CHANNELS.threadPullRequests, request),
  threadPrChecks: (request) => invoke<PrChecksReply>(CHANNELS.threadPrChecks, request),
  threadPullRequest: (request) => invoke<PullRequestReply>(CHANNELS.threadPullRequest, request),
  threadCheckLog: (request) => invoke<CheckLogReply>(CHANNELS.threadCheckLog, request),
  threadMergePullRequest: (request) => invoke<MergePullRequestReply>(CHANNELS.threadMergePullRequest, request),
  setBadgeCount: (count) => {
    ipcRenderer.send(CHANNELS.setBadgeCount, count);
  },
  stopThread: (threadId) => invoke<{ ok: boolean }>(CHANNELS.threadStop, threadId),
  threadRunning: (threadId) => invoke<ThreadRunning | null>(CHANNELS.threadRunning, threadId),
  threadsRunning: () => invoke<RunningThread[]>(CHANNELS.threadsRunning),
  steerThread: (request) => invoke<ThreadSteerReply>(CHANNELS.threadSteer, request),
  agentPlan: (vendor, account) => invoke<AgentPlanUsage | null>(CHANNELS.agentPlan, vendor, account),
  agentAccounts: () => invoke<AgentAccountsReply>(CHANNELS.agentAccounts),
  addAgentAccount: (request) => invoke<AddAgentAccountReply>(CHANNELS.addAgentAccount, request),
  removeAgentAccount: (request) => invoke<{ ok: true } | { ok: false; error: string }>(CHANNELS.removeAgentAccount, request),
  agentSignIn: (request) => invoke<AgentSignInReply>(CHANNELS.agentSignIn, request),
  attachToThread: (images) => invoke<ThreadAttachReply>(CHANNELS.threadAttach, images),
  threadImage: (request) => invoke<ThreadImageReply>(CHANNELS.threadImage, request),
  answerApproval: (answer) => invoke<{ ok: boolean }>(CHANNELS.threadApprove, answer),
  forgetApprovalGrant: (request) => invoke<{ ok: boolean }>(CHANNELS.threadForgetGrant, request),
  leftOff: (request) => invoke<LeftOffReply>(CHANNELS.threadLeftOff, request),
  checkTurn: (request) => invoke<TurnCheckReply>(CHANNELS.threadTurnCheck, request),
  onThreadEvent: (listener) => {
    const handler = (_event: unknown, event: ThreadRunEvent): void => listener(event);
    ipcRenderer.on(CHANNELS.threadEvent, handler);
    return () => {
      ipcRenderer.removeListener(CHANNELS.threadEvent, handler);
    };
  },
  listScripts: (request) => invoke<ScriptsListReply>(CHANNELS.listScripts, request),
  runScript: (request) => invoke<ScriptRunReply>(CHANNELS.runScript, request),
  stopScript: (runId) => invoke<ScriptStopReply>(CHANNELS.stopScript, runId),
  clearScriptRun: (runId) => invoke<ScriptStopReply>(CHANNELS.clearScriptRun, runId),
  openScriptUrl: (url) => invoke<{ ok: boolean }>(CHANNELS.openScriptUrl, url),
  onScriptEvent: (listener) => {
    const handler = (_event: unknown, event: ScriptEvent): void => listener(event);
    ipcRenderer.on(CHANNELS.scriptEvent, handler);
    return () => {
      ipcRenderer.removeListener(CHANNELS.scriptEvent, handler);
    };
  },
  openTerminal: (request) => invoke<TerminalOpenReply>(CHANNELS.terminalOpen, request),
  // Keys and sizes are sent, not invoked: a keystroke should not wait on a reply.
  writeTerminal: (id, data) => ipcRenderer.send(CHANNELS.terminalWrite, id, data),
  resizeTerminal: (id, cols, rows) => ipcRenderer.send(CHANNELS.terminalResize, id, cols, rows),
  closeTerminal: (id) => invoke<TerminalCloseReply>(CHANNELS.terminalClose, id),
  onTerminalEvent: (listener) => {
    const handler = (_event: unknown, event: TerminalEvent): void => listener(event);
    ipcRenderer.on(CHANNELS.terminalEvent, handler);
    return () => {
      ipcRenderer.removeListener(CHANNELS.terminalEvent, handler);
    };
  },
  dictationStatus: () => invoke<DictationStatus>(CHANNELS.dictationStatus),
  startDictation: (locale) => invoke<DictationStartReply>(CHANNELS.startDictation, locale),
  stopDictation: () => invoke<DictationReply>(CHANNELS.stopDictation),
  cancelDictation: () => invoke<DictationReply>(CHANNELS.cancelDictation),
  onDictationEvent: (listener) => {
    const handler = (_event: unknown, event: DictationEvent): void => listener(event);
    ipcRenderer.on(CHANNELS.dictationEvent, handler);
    return () => {
      ipcRenderer.removeListener(CHANNELS.dictationEvent, handler);
    };
  },
};

contextBridge.exposeInMainWorld('harbor', bridge);
