// The Harbor desktop app's main process.
//
// One window around the local app on localhost (plan section 6: there is no
// second UI codebase). The page asks for writes through the preload bridge;
// this process shows the diff, writes on a yes, and keeps undo data. It runs
// the scanner on launch and when a rules file changes, and shows the
// Needs-you count in the menu bar. Nothing here outlives the app.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';

import { issueUrlFor } from '../../cli/src/issue-link.js';
import { transcriptRoots } from '../../cli/src/transcripts.js';

import { asFileChanges, type Confirm } from '../../cli/src/knowledge/apply/apply.js';
import { confirmQuestion, describeWrites } from '../../cli/src/knowledge/apply/diff-text.js';
import { setScannedRepos } from '../../cli/src/knowledge/apply/skill-settings.js';
import { outsideScan } from '../../cli/src/knowledge/apply/guard.js';
import { putFilesBack, writeChanges } from '../../cli/src/knowledge/apply/write-through.js';
import { restoreFor, versionsFor, type RestoreReply, type VersionsReply } from './versions-bridge.js';
import {
  addMcpServerFor,
  machineMcpOptions,
  mcpServersFor,
  undoMcpWriteFor,
  type McpServersReply,
  type McpSyncDeps,
  type McpWriteReply,
} from './mcp-sync-bridge.js';
import {
  CHANNELS,
  type AgentCatalog,
  type ApplyResult,
  type Change,
  type AllowOnceReply,
  type CheckReply,
  type FindingApplyReply,
  type ConnectReply,
  type ListedProject,
  type EditorChoice,
  type HiddenReply,
  mainCapabilities,
  type ProjectReply,
  type ScanReply,
  type ScanState,
  type ScanStep,
  type SetupReport,
  type ThreadAttachReply,
  type ThreadImageReply,
  type ThreadReply,
  type RunningThread,
  type ThreadRunning,
  type ThreadSendReply,
  type ThreadSteerReply,
  type ThreadsReply,
  type ChatTitlesReply,
  type AgentPlanUsage,
  type UpdateReply,
  type UsageReply,
  type LeftOffReply,
  type TurnCheckReply,
} from './bridge.js';
import { askUsageOnce } from './usage-question.js';
import {
  checkSetup,
  CliError,
  cliInvocation,
  launchFileCandidates,
  readLaunchFile,
  readHiddenProjects,
  runBind,
  runUsageCount,
  runCommandCheck,
  runAllowOnce,
  runFileCheck,
  runLeftOff,
  runTurnCheck,
  runHideProject,
  runScan,
  runShowProject,
  isThreadId,
  runThread,
  runThreads,
  runUpdate,
  signInLink,
  startLocalApp,
  systemRunCli,
  type RunCli,
} from './harbor-cli.js';
import { applyFinding, fileJournal, settleJournal, type ApplyJournal } from './finding-applies.js';
import { readTextOrNull, reportLandedWrites } from './landed-writes.js';
import {
  appOrigin,
  historyRow,
  localAppAnswers,
  needsYouCount,
  reportFindingApplied,
  reportWritten,
  waitingEdits,
  type AppliedReport,
  type FindingApplied,
} from './local-app.js';
import { readSettings, writeSettings } from './desktop-settings.js';
import { chosenEditor, findEditors, lastResort, openAction, openInEditor, type EditorPlace } from './open-path.js';
import { badgeCount, openFileInEditor, openFolderInEditor, type OpenInEditorReply } from './open-in-editor.js';
import {
  openFileByKind,
  readImagePreview,
  readTextFile,
  type FileImageReply,
  type OpenFileReply,
  type TextFileReply,
} from './file-preview.js';
import {
  addProject,
  bindProject,
  checkCommand,
  connectProject,
  hideListedProject,
  showHiddenProject,
  type HideDeps,
  type ProjectDeps,
} from './projects.js';
import {
  connectAgent,
  readFolderSetup,
  setHarborHere,
  type ConnectAgentReply,
  type FolderSetupReply,
  type HarborHereReply,
} from './folder-setup.js';
import { trayIconFile } from './platform.js';
import { opensInBrowser, pageMenu } from './page-menu.js';
import { AgentCatalogReader } from './agent-catalog.js';
import { AntigravityUsage } from './antigravity-usage.js';
import { KeptImages, ThreadAttachments } from './thread-attachments.js';
import { RunUsage, withRunUsage } from './run-usage.js';
import { readThreadImage, ThreadImageRefs } from './thread-image-view.js';
import { ApprovalServer } from './approvals.js';
import { pageMayHave } from './page-permissions.js';
import { autoAnswerLogFile, binaryOnPath, type ThreadEventSink, ThreadRuns } from './thread-runs.js';
import { ChatTitles, cheapModel, TITLE_VENDORS, type TitleWriter, titleRequests } from './chat-titles.js';
import { AgentPlans } from './agent-plan.js';
import { AgentAccounts, DEFAULT_ACCOUNT, defaultHome, type AddAgentAccountReply, type AgentAccountsReply, type AgentSignInReply } from './agent-accounts.js';
import { codexPlanFromDisk, newerPlan } from './codex-limits.js';
import { readThreadChanges, ruleFlagger, type ThreadChangesReply } from './thread-changes.js';
import {
  ThreadCheckpoints,
  type TurnRecorder,
  type RevertUndoReply,
  type ThreadTurnsReply,
  type TurnDiffReply,
  type TurnRevertReply,
} from './thread-checkpoints.js';
import { readAgentCommands, readThreadFiles, type AgentCommandsReply, type ThreadFilesReply } from './thread-composer.js';
import {
  createWorktree,
  removeWorktree,
  worktreeBranches,
  type WorktreeBranchesReply,
  type WorktreeCreateReply,
  type WorktreeRemoveReply,
} from './thread-worktrees.js';
import { chatFolder, type ChatFolderReply, gitInit } from './chat-folders.js';
import {
  commitFiles,
  openPullRequest,
  pushBranch,
  readGitStatus,
  undoCommit,
  type GitCommitReply,
  type GitPullRequestReply,
  type GitPushReply,
  type GitStatusReply,
  type GitUndoReply,
} from './git-actions.js';
import { isLocalUrl, ProjectScripts, type ScriptRunReply, type ScriptsListReply, type ScriptStopReply } from './project-scripts.js';
import { Terminals, type TerminalCloseReply, type TerminalOpenReply } from './terminals.js';
import { Dictation, dictationHandlers, dictationHelperPath } from './dictation.js';
import {
  mergePullRequest,
  readCheckLog,
  readPrChecks,
  readPullRequest,
  readThreadPrs,
  type CheckLogReply,
  type MergePullRequestReply,
  type PrChecksReply,
  type PullRequestReply,
  type ThreadPrsReply,
} from './thread-prs.js';
import { rulesWatcher, sessionsWatcher } from './watch.js';

const COUNT_EVERY_MS = 2 * 60_000;

interface State {
  origin: string | null;
  apiUrl: string | null;
  window: BrowserWindow | null;
  tray: Tray | null;
  run: RunCli;
  /** `node` on the PATH the CLI runs with: the one `harbor local` runs the app on. */
  runNode: RunCli;
  /** The last thing that failed, in Harbor's words, for "Report a problem". */
  lastFailure: string | null;
  scanning: Promise<void> | null;
  /** The files the last scan read, from the CLI's own output: the only files an edit may touch. */
  scanned: ReadonlySet<string>;
  /** Rules files an agent reads that are not there yet: Give may make them. */
  makeable: ReadonlySet<string>;
  /** The projects the last scan listed, with the ids the page knows them by. */
  projects: readonly ListedProject[];
  /** Where the scan stands, for the page's first-open screen (`onScan`). */
  scanState: ScanState;
  countTimer: NodeJS.Timeout | null;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A plain page for "starting" and for errors, before the app's own page loads. */
function statusPage(title: string, detail: string): string {
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Harbor</title><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0f1115;color:#e6e8eb;
font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:460px;padding:24px}h1{font-size:16px;font-weight:600;margin:0 0 8px}p{margin:0;color:#a3a9b3;white-space:pre-wrap}
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * `HARBOR_DESKTOP_DEV_ORIGIN` (say `http://localhost:5180`) points the window at
 * a frontend dev server instead of the app's built pages. A packaged app never
 * reads it, and only a loopback origin is taken.
 */
function devFrontendOrigin(): string | null {
  if (app.isPackaged) return null;
  const raw = process.env['HARBOR_DESKTOP_DEV_ORIGIN'];
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return ['localhost', '127.0.0.1'].includes(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * `HARBOR_DESKTOP_DEV_CLI` (a path to a checkout's built `cli/dist/index.js`)
 * runs that CLI under node instead of the installed `harbor`, so a dev window
 * can show what a branch's CLI reads. A packaged app never reads it.
 */
function devCliInvocation(
  invocation: ReturnType<typeof cliInvocation>
): ReturnType<typeof cliInvocation> {
  const entry = process.env['HARBOR_DESKTOP_DEV_CLI'];
  if (app.isPackaged || !entry) return invocation;
  return { ...invocation, command: 'node', prefix: [entry] };
}

function main(): void {
  // `electron .` is named "Electron" in the app menu and About; the packaged app is
  // already "Harbor" (productName). The settings folder is pinned first: it is
  // named after the app, and a dev run must keep the one it has always used.
  if (app.getName() !== 'Harbor') {
    const settingsDir = app.getPath('userData');
    app.setName('Harbor');
    app.setPath('userData', settingsDir);
  }
  // Development only: an end-to-end run gets its own settings folder, so it
  // neither shares the open app's single-instance lock nor its saved state.
  // A packaged app never reads it.
  const testUserData = process.env['HARBOR_DESKTOP_USER_DATA'];
  if (!app.isPackaged && testUserData) app.setPath('userData', testUserData);

  // Windows groups the taskbar button and names notifications by this id;
  // without it a zip install shows up as "Electron".
  if (process.platform === 'win32') app.setAppUserModelId('com.gethrbr.harbor');

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // The launch file carries HARBOR_HOME, the port and PATH: set them before
  // anything reads where Harbor lives.
  const launch = readLaunchFile(launchFileCandidates());
  for (const [name, value] of Object.entries(launch?.env ?? {})) {
    if (name !== 'PATH') process.env[name] = value;
  }

  const invocation = devCliInvocation(cliInvocation(launch, process.env));
  const state: State = {
    origin: null,
    apiUrl: null,
    window: null,
    tray: null,
    run: systemRunCli(invocation),
    runNode: systemRunCli({ ...invocation, command: 'node', prefix: [] }),
    lastFailure: null,
    scanning: null,
    scanned: new Set(),
    makeable: new Set(),
    projects: [],
    scanState: { seq: 0, state: 'idle' },
    countTimer: null,
  };
  // Messages the Threads page sends to an agent run on the same PATH as the CLI.
  // The images a message carries, kept in the app's temp folder until its run ends.
  const threadImages = new ThreadAttachments(join(app.getPath('temp'), 'harbor-thread-images'));
  threadImages.sweep();
  // Copies of the images handed to an agent that keeps none (Cursor, OpenCode), in the
  // app's own folder (200 MB at most), so their chats still show them after the run.
  const keptImages = new KeptImages(join(app.getPath('userData'), 'thread-images'));
  // The tokens each Cursor turn Harbor ran used: Cursor's own chat files keep no count.
  const runUsage = new RunUsage(join(app.getPath('userData'), 'run-usage.json'));
  // The image refs each opened thread listed: the only images the page may fetch.
  const sentImageRefs = new ThreadImageRefs();
  // Where an agent's "may I?" goes: a loopback MCP server the run's Claude Code asks (approvals.ts).
  const approvals = new ApprovalServer();
  // If it cannot listen, runs go on as before: in ask mode Claude Code refuses what needs an OK.
  approvals.listen().catch(() => undefined);
  // A second Claude Code or Codex account per agent: a folder of its own in the app's
  // folder, never in the agents' own homes (agent-accounts.ts).
  const agentAccounts = new AgentAccounts({
    file: join(app.getPath('userData'), 'agent-accounts.json'),
    root: join(app.getPath('userData'), 'agent-accounts'),
  });
  const threadRuns = new ThreadRuns({
    env: invocation.env,
    accounts: agentAccounts,
    attachments: threadImages,
    approvals,
    // Each ask Harbor answered for the person, kept on this machine for the meter.
    autoAnswerLog: autoAnswerLogFile(invocation.env),
    // The person's plan as each Claude Code run reports it (sign-in, 5-hour and weekly
    // limits), kept in the app's own folder so it is there after a restart.
    plans: new AgentPlans(join(app.getPath('userData'), 'agent-plans.json')),
    usage: runUsage,
    keptImages,
    // A dev build only: `HARBOR_FAKE_LIMIT=claude` ends Claude Code's next run on a
    // made-up usage limit, to watch the chat move to the next agent.
    fakeLimit: app.isPackaged ? undefined : invocation.env['HARBOR_FAKE_LIMIT']?.trim() || undefined,
  });
  // The agents the Threads page can run, read on the same PATH, with their models.
  const agentCatalog = new AgentCatalogReader({ env: invocation.env });
  const antigravityUsage = new AntigravityUsage({ env: invocation.env, cwd: homedir() });
  // A checkpoint of the chat's working tree before and after each turn Harbor runs, under
  // refs/harbor/ (thread-checkpoints.ts): a turn's diff, and Revert to before it.
  const threadCheckpoints = new ThreadCheckpoints({ env: invocation.env });
  // The Scripts tab: a folder's scripts run in their own process groups, on the same PATH,
  // their output sent to the open page (project-scripts.ts). Per folder, not per chat.
  const projectScripts = new ProjectScripts({
    env: invocation.env,
    emit: (scriptEvent) => {
      const page = state.window?.webContents;
      if (page && !page.isDestroyed()) page.send(CHANNELS.scriptEvent, scriptEvent);
    },
  });
  // The terminal drawer: a login shell per chat and pane, in the chat's folder, kept
  // while the app runs and ended when it quits (terminals.ts).
  const terminals = new Terminals({
    env: invocation.env,
    emit: (terminalEvent) => {
      const page = state.window?.webContents;
      if (page && !page.isDestroyed()) page.send(CHANNELS.terminalEvent, terminalEvent);
    },
  });
  // Dictation in the reply box: a Swift helper, started on the first ask, that turns
  // speech into text on this Mac (dictation.ts). No helper in this build, no mic button.
  const dictation = new Dictation({
    helper: dictationHelperPath({
      platform: process.platform,
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    }),
    emit: (dictationEvent) => {
      const page = state.window?.webContents;
      if (page && !page.isDestroyed()) page.send(CHANNELS.dictationEvent, dictationEvent);
    },
  });

  const fail = (title: string, err: unknown): void => {
    const detail = messageOf(err);
    state.lastFailure = detail;
    void state.window?.loadURL(statusPage(title, `${detail}\n\nThen choose Try Again in the Harbor menu.`));
  };

  const refreshCount = async (): Promise<void> => {
    if (state.apiUrl === null || state.tray === null) return;
    const count = await needsYouCount(state.apiUrl);
    if (process.platform === 'darwin') state.tray.setTitle(count ? String(count) : '');
    state.tray.setToolTip(
      count === null ? 'Harbor' : count === 0 ? 'Harbor: nothing needs you' : `Harbor: ${count} need${count === 1 ? 's' : ''} you`
    );
  };

  let inFlightWrites = 0;
  let deferredScan = false;
  const scheduleWatchedScan = (): void => {
    if (inFlightWrites > 0) {
      deferredScan = true;
      return;
    }
    scan().catch(() => undefined);
  };
  const withWriteLock = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlightWrites += 1;
    try {
      // Let any in-flight background scan finish before modifying files on disk,
      // so it cannot post a stale pre-write or pre-undo snapshot after this write lands.
      while (state.scanning !== null) {
        await state.scanning.catch(() => undefined);
      }
      return await work();
    } finally {
      inFlightWrites -= 1;
      if (inFlightWrites === 0 && deferredScan) {
        deferredScan = false;
        scan().catch(() => undefined);
      }
    }
  };

  const watcher = rulesWatcher(() => {
    scheduleWatchedScan();
  });
  // A project first used today (a new Claude Code project folder, a Codex session in a
  // repo the scan does not list) is scanned today.
  const sessions = sessionsWatcher(transcriptRoots(process.env, homedir()), () => {
    scheduleWatchedScan();
  });

  /** Record where the scan stands and tell the page. */
  const setScanState = (next: ScanStep): void => {
    state.scanState = { ...next, seq: state.scanState.seq + 1 };
    const page = state.window && !state.window.isDestroyed() ? state.window.webContents : null;
    if (page && !page.isDestroyed()) page.send(CHANNELS.scanState, state.scanState);
  };

  /** One scan at a time; a second ask while one runs waits for it. */
  const scan = (): Promise<void> => {
    state.scanning ??= (async () => {
      setScanState({ state: 'reading' });
      try {
        const scanned = await runScan(state.run);
        state.scanned = new Set(scanned.files);
        state.makeable = new Set(scanned.makeable);
        setScannedRepos(scanned.repos);
        state.projects = scanned.projects;
        state.lastFailure = null;
        watcher.set(scanned.files);
        sessions.setKnown(scanned.repos);
        setScanState({ state: 'done', agents: scanned.agents });
        await refreshCount();
      } catch (err) {
        setScanState({ state: 'failed', error: messageOf(err) });
        state.lastFailure = messageOf(err);
        state.tray?.setToolTip(`Harbor: the last scan failed. ${messageOf(err)}`);
        throw err;
      } finally {
        state.scanning = null;
      }
    })();
    return state.scanning;
  };

  /** Find the local app (starting it if it is down), sign the window in, then scan. */
  const connect = async (): Promise<void> => {
    const win = state.window;
    if (win === null) return;
    const gone = (): boolean => win.isDestroyed() || state.window !== win;
    try {
      const { origin, apiUrl } = await appOrigin();
      if (gone()) return;
      state.origin = origin;
      state.apiUrl = apiUrl;
      if (!(await localAppAnswers(origin))) {
        if (gone()) return;
        await win.loadURL(statusPage('Starting Harbor', 'Harbor is starting on this computer. The first start can take a minute.'));
        await startLocalApp(state.run, origin);
      }
      if (gone()) return;
      const link = await signInLink(state.run);
      if (gone()) return;
      if (new URL(link).origin !== origin) throw new CliError(`The sign-in link points away from ${origin}, so the app did not open it.`);
      const devOrigin = devFrontendOrigin();
      if (devOrigin === null) {
        await win.loadURL(link);
      } else {
        // Development only: the pages come from a hot-reloading dev server that
        // proxies `/v1` to this app (frontend `vite.dev-local.config.ts`), so
        // that origin is the one the bridge trusts.
        state.origin = devOrigin;
        await win.loadURL(devOrigin + link.slice(origin.length));
      }
    } catch (err) {
      if (gone()) return;
      fail('Harbor did not open', err);
      return;
    }
    // Kick off the scan right away so listedProjects populates ASAP.
    scan().catch(() => undefined);
    // A write the last run made but never reported goes into History now.
    const apiUrl = state.apiUrl;
    if (apiUrl !== null) {
      await reportLandedWrites({
        waiting: () => waitingEdits(apiUrl),
        reportWritten: (editId) => reportWritten(apiUrl, editId),
        readText: readTextOrNull,
        now: () => Date.now(),
      });
      await settleJournal({
        journal: applyJournal(),
        report: reportFinding,
        readText: readTextOrNull,
        now: () => Date.now(),
      });
    }
    await refreshCount();
    askUsage();
  };

  /** The usage-count question, once per run, and only while nobody has answered it. */
  let usageAsked = false;
  const askUsage = (): void => {
    if (usageAsked) return;
    usageAsked = true;
    void askUsageOnce({
      read: () => runUsageCount(state.run, 'status'),
      set: (on) => runUsageCount(state.run, on ? 'on' : 'off'),
      ask: async (options) => {
        const box = { type: 'question' as const, noLink: true, ...options };
        const answer = state.window ? await dialog.showMessageBox(state.window, box) : await dialog.showMessageBox(box);
        return answer.response;
      },
      env: process.env,
    }).catch(() => undefined);
  };

  /** The To fix writes Harbor has not yet heard about, kept beside the app's settings. */
  let journal: ApplyJournal | null = null;
  const applyJournal = (): ApplyJournal => {
    journal ??= fileJournal(join(app.getPath('userData'), 'finding-applies.json'));
    return journal;
  };
  const reportFinding = (findingId: string, report: AppliedReport): Promise<FindingApplied | null> =>
    state.apiUrl === null ? Promise.resolve(null) : reportFindingApplied(state.apiUrl, findingId, report);

  /** Only the local app's own page may use the bridge. */
  const trusted = (event: IpcMainInvokeEvent | IpcMainEvent): boolean => {
    const url = event.senderFrame?.url;
    if (state.origin === null || url === undefined || event.sender !== state.window?.webContents) return false;
    try {
      return new URL(url).origin === state.origin;
    } catch {
      return false;
    }
  };

  /** The whole diff in a read-only window: no preload, no script, nothing to click but close. */
  const showFullDiff = async (text: string): Promise<void> => {
    const viewer = new BrowserWindow({
      width: 900,
      height: 700,
      title: 'Harbor: the full diff',
      parent: state.window ?? undefined,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: false,
      },
    });
    viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    viewer.webContents.on('will-navigate', (event) => event.preventDefault());
    const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Harbor: the full diff</title><style>body{margin:0;background:#0f1115;color:#e6e8eb}
pre{margin:0;padding:16px;font:12px/1.5 ui-monospace,Menlo,monospace;white-space:pre-wrap}</style></head>
<body><pre>${escapeHtml(text)}</pre></body></html>`;
    await viewer.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  };

  const confirm: Confirm = async (plan, settings, folders) => {
    const text = describeWrites(plan, homedir(), settings, folders);
    const options = {
      type: 'question' as const,
      message: confirmQuestion(plan, settings, folders),
      detail: text.detail,
      // With a cut diff, the sheet stays the place to say yes: the button opens the rest beside it.
      buttons: text.cut ? ['Apply', 'Cancel', 'Show the full diff'] : ['Apply', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
    // The window that asked. If it is closed while the sheet is open, its page can no
    // longer tell Harbor the change was made, so History would get no row and the
    // change no Undo: then nothing is written, whatever the sheet answers.
    const asker = state.window;
    const askerGone = (): boolean => asker !== null && (asker.isDestroyed() || state.window !== asker);
    for (;;) {
      const answer = asker ? await dialog.showMessageBox(asker, options) : await dialog.showMessageBox(options);
      if (askerGone()) return false;
      if (answer.response !== 2) return answer.response === 0;
      await showFullDiff(text.full);
    }
  };

  const showError = async (message: string): Promise<void> => {
    state.lastFailure = message;
    const options = {
      type: 'warning' as const,
      message: 'Harbor could not undo this',
      detail: message,
      buttons: ['OK'],
    };
    if (state.window) await dialog.showMessageBox(state.window, options);
    else await dialog.showMessageBox(options);
  };

  ipcMain.handle(CHANNELS.scanNow, async (event): Promise<ScanReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can ask for a scan.' };
    try {
      await scan();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  });

  ipcMain.handle(CHANNELS.scanStateNow, (event): ScanState | null => (trusted(event) ? state.scanState : null));

  const projectDeps: ProjectDeps = {
    pickFolder: async () => {
      const options = {
        title: 'Add a project to Harbor',
        message: 'Pick the folder of a project your agents work in.',
        buttonLabel: 'Add project',
        properties: ['openDirectory' as const],
      };
      const answer = state.window ? await dialog.showOpenDialog(state.window, options) : await dialog.showOpenDialog(options);
      return answer.canceled ? null : (answer.filePaths[0] ?? null);
    },
    bind: (folder, spaceId) => runBind(state.run, folder, spaceId),
    scan: () => scan(),
    scanned: () => state.projects,
  };

  /** A refusal is kept for "Report a problem"; a Cancel is not a failure. */
  const noteFailure = (reply: ConnectReply): ConnectReply => {
    if (!reply.ok && 'error' in reply) state.lastFailure = reply.error;
    return reply;
  };

  ipcMain.handle(CHANNELS.addProject, async (event): Promise<ConnectReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can add a project.' };
    return noteFailure(await addProject(projectDeps));
  });

  ipcMain.handle(CHANNELS.connectProject, async (event, id: unknown): Promise<ConnectReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can connect a project.',
      };
    return noteFailure(await connectProject(id, projectDeps));
  });

  ipcMain.handle(CHANNELS.bindProject, async (event, id: unknown, spaceId: unknown): Promise<ConnectReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can bind a project.' };
    return noteFailure(await bindProject(id, spaceId, projectDeps));
  });

  /** Show the diff and write the page's changes, after the same checks every write gets. */
  const writeFromPage = async (changes: Change[]): Promise<ApplyResult> => {
    const { stale, ...result } = await withWriteLock(async () => {
      // Harbor may have planned this from a newer scan than the app's own (a terminal
      // `harbor knowledge --send`, an undo that moved a skill back): read this Mac again
      // before calling a path unscanned, so the refusal is never only the app lagging.
      if (outsideScan(changes, state.scanned, state.makeable) !== null) await scan().catch(() => undefined);
      return writeChanges(changes, confirm, {
        files: state.scanned,
        makeable: state.makeable,
      });
    });
    // A Cancel is the person's choice, not a failure to report.
    if (!result.ok && !result.cancelled && result.error) state.lastFailure = result.error;
    // The scan behind this change is out of date: scan again, so the next try has fresh text.
    if (stale) scan().catch(() => undefined);
    else setTimeout(() => void refreshCount(), 3000);
    return result;
  };

  ipcMain.handle(CHANNELS.applyChanges, async (event, raw: unknown): Promise<ApplyResult> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can change files.' };
    const changes = asFileChanges(raw);
    if (changes === null)
      return {
        ok: false,
        error: 'Harbor could not read these changes, so nothing was written. Scan again.',
      };
    return writeFromPage(changes);
  });

  // A To fix choice: the app writes and reports, so the page leaving mid-way
  // never loses the Changes row (`finding-applies.ts`).
  ipcMain.handle(CHANNELS.applyFinding, async (event, findingId: unknown, raw: unknown): Promise<FindingApplyReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can change files.',
        applied: null,
      };
    const changes = asFileChanges(raw);
    if (typeof findingId !== 'string' || findingId === '' || changes === null) {
      return {
        ok: false,
        error: 'Harbor could not read these changes, so nothing was written. Scan again.',
        applied: null,
      };
    }
    return applyFinding(
      {
        journal: applyJournal(),
        write: writeFromPage,
        report: reportFinding,
        now: () => Date.now(),
      },
      findingId,
      changes
    );
  });

  ipcMain.handle(CHANNELS.undo, async (event, historyId: unknown): Promise<{ ok: boolean }> => {
    if (!trusted(event) || typeof historyId !== 'string' || state.apiUrl === null) return { ok: false };
    const row = await historyRow(state.apiUrl, historyId);
    if (row === null) {
      await showError('Harbor could not find that change in History. Reload the page and try again.');
      return { ok: false };
    }
    // Files first, the same steps `harbor history undo` takes. Refresh the scan
    // first if state is empty or any undo path falls outside the cached scan.
    const result = await withWriteLock(() =>
      putFilesBack(row, confirm, async () => {
        if (state.scanned.size === 0 || outsideScan(row.undo, state.scanned, state.makeable) !== null) {
          await scan().catch(() => undefined);
        }
        return { files: state.scanned, makeable: state.makeable };
      })
    );
    if (!result.ok && !result.cancelled) await showError(result.error ?? 'Nothing was changed.');
    if (result.ok) setTimeout(() => void refreshCount(), 3000);
    return { ok: result.ok };
  });

  // "Open files in": the editors found now, and the saved choice while it is installed.
  const settingsDir = app.getPath('userData');
  const editorPlace = (): EditorPlace => ({
    platform: process.platform,
    home: homedir(),
    env: process.env,
    exists: existsSync,
  });
  const editorChoice = (): EditorChoice => {
    const place = editorPlace();
    const found = findEditors(place.home, place.exists, place.platform, place.env);
    return {
      found,
      chosen: chosenEditor(found, readSettings(settingsDir).editor),
    };
  };
  ipcMain.handle(CHANNELS.editors, (event): EditorChoice | null => (trusted(event) ? editorChoice() : null));
  ipcMain.handle(CHANNELS.setEditor, (event, name: unknown): EditorChoice | null => {
    if (!trusted(event)) return null;
    const now = editorChoice();
    if (typeof name !== 'string' || !now.found.includes(name)) return now;
    writeSettings(settingsDir, {
      ...readSettings(settingsDir),
      editor: name,
    });
    return { ...now, chosen: name };
  });

  ipcMain.on(CHANNELS.openPath, (event, path: unknown) => {
    if (!trusted(event)) return;
    void openAction(path).then((action) => {
      if (action.kind === 'open') {
        // The chosen code editor, never the OS default for the extension.
        const command = openInEditor(editorChoice().chosen, action.path, editorPlace());
        if (command === null) {
          shell.showItemInFolder(action.path);
          return;
        }
        execFile(command.file, command.args, (error) => {
          if (error) {
            state.lastFailure = `Could not open a file: ${error.message}`;
            shell.showItemInFolder(action.path);
          }
        });
      } else if (action.kind === 'reveal') {
        shell.showItemInFolder(action.path);
      }
    });
  });
  // "Open in editor" from a chat or a diff: any file, in a code editor only.
  ipcMain.handle(CHANNELS.openInEditor, (event, path: unknown): Promise<OpenInEditorReply> | OpenInEditorReply => {
    if (!trusted(event)) return { ok: false, error: 'Harbor did not open the file.' };
    return openFileInEditor(path, {
      editor: editorChoice().chosen,
      place: editorPlace(),
      run: (file, args) => new Promise((done) => execFile(file, args, (error) => done(error))),
      reveal: (file) => shell.showItemInFolder(file),
    });
  });
  // "Open folder in editor" from a chat's header: the chat's folder, in a code editor only.
  ipcMain.handle(CHANNELS.openFolderInEditor, (event, path: unknown): Promise<OpenInEditorReply> | OpenInEditorReply => {
    if (!trusted(event)) return { ok: false, error: 'Harbor did not open the folder.' };
    return openFolderInEditor(path, {
      editor: editorChoice().chosen,
      place: editorPlace(),
      run: (file, args) => new Promise((done) => execFile(file, args, (error) => done(error))),
      reveal: (folder) => shell.showItemInFolder(folder),
    });
  });
  // A path in an agent's reply: a viewer's file (image, PDF, video, audio) in the
  // system's viewer, a folder in Finder, any other file in the code editor.
  ipcMain.handle(CHANNELS.openFile, (event, path: unknown): Promise<OpenFileReply> | OpenFileReply => {
    if (!trusted(event)) return { ok: false, error: 'Harbor did not open the file.' };
    return openFileByKind(path, {
      editor: {
        editor: editorChoice().chosen,
        place: editorPlace(),
        run: (file, args) => new Promise((done) => execFile(file, args, (error) => done(error))),
        reveal: (file) => shell.showItemInFolder(file),
      },
      openWithViewer: (file) => shell.openPath(file),
      reveal: (file) => shell.showItemInFolder(file),
    });
  });
  // A thumbnail of an image an agent named: PNG, JPEG, GIF or WebP, 8 MB at most.
  ipcMain.handle(CHANNELS.fileImage, (event, request: unknown): Promise<FileImageReply> | FileImageReply => {
    if (!trusted(event)) return { ok: false, error: 'Harbor did not read the image.' };
    return readImagePreview(request);
  });
  // A text file an agent named, for the in-app file view: a plain file, 2 MB at most, not binary.
  ipcMain.handle(CHANNELS.readTextFile, (event, request: unknown): Promise<TextFileReply> | TextFileReply => {
    if (!trusted(event)) return { ok: false, problem: 'unreadable', error: 'Harbor did not read the file.' };
    return readTextFile(request);
  });
  // The dock badge: the chats with an approval waiting on you.
  ipcMain.on(CHANNELS.setBadgeCount, (event, count: unknown) => {
    if (!trusted(event)) return;
    app.setBadgeCount(badgeCount(count));
  });
  ipcMain.on(CHANNELS.revealPath, (event, path: unknown) => {
    if (!trusted(event)) return;
    void openAction(path).then((action) => {
      if (action.kind !== 'none') shell.showItemInFolder(action.path);
    });
  });

  // A project's menu: its folder comes from the last scan, by id, never from the page.
  ipcMain.handle(CHANNELS.listedProjects, (event): ListedProject[] => (trusted(event) ? [...state.projects] : []));
  ipcMain.on(CHANNELS.openProject, (event, id: unknown, where: unknown) => {
    if (!trusted(event) || typeof id !== 'string') return;
    const project = state.projects.find((each) => each.id === id);
    if (project === undefined || !existsSync(project.path)) return;
    const editor = editorChoice().chosen;
    // A folder never opens in the text-only last resort (TextEdit, Notepad): with
    // no code editor here it is shown in the file manager.
    const command = where === 'editor' && editor !== lastResort(process.platform) ? openInEditor(editor, project.path, editorPlace()) : null;
    if (command === null) {
      shell.showItemInFolder(project.path);
      return;
    }
    execFile(command.file, command.args, (error) => {
      if (error) {
        state.lastFailure = `Could not open a project: ${error.message}`;
        shell.showItemInFolder(project.path);
      }
    });
  });

  const hideDeps: HideDeps = {
    hide: (path) => runHideProject(state.run, path),
    show: (path) => runShowProject(state.run, path),
    hidden: () => readHiddenProjects(state.run),
    scan: () => scan(),
    scanned: () => state.projects,
  };
  const noteProjectFailure = (reply: ProjectReply): ProjectReply => {
    if (!reply.ok) state.lastFailure = reply.error;
    return reply;
  };
  ipcMain.handle(CHANNELS.hideProject, async (event, id: unknown): Promise<ProjectReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can hide a project.' };
    return noteProjectFailure(await hideListedProject(id, hideDeps));
  });
  ipcMain.handle(CHANNELS.showProject, async (event, path: unknown): Promise<ProjectReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can bring a project back.',
      };
    return noteProjectFailure(await showHiddenProject(path, hideDeps));
  });
  // What this main process answers, for a page reloaded onto a newer preload.
  ipcMain.handle(CHANNELS.capabilities, (event): string[] => (trusted(event) ? mainCapabilities() : []));
  // First-open's "Check setup": reads only, so it needs no confirmation.
  ipcMain.handle(CHANNELS.doctor, async (event): Promise<SetupReport> => {
    if (!trusted(event)) {
      return {
        cli: { found: false, version: null },
        node: null,
        checks: null,
        error: 'Only the Harbor page can check the setup.',
      };
    }
    const report = await checkSetup(state.run, state.runNode);
    if (report.error !== null) state.lastFailure = report.error;
    return report;
  });
  ipcMain.handle(CHANNELS.runUpdate, async (event): Promise<UpdateReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can update Harbor.' };
    try {
      await runUpdate(state.run);
      return { ok: true };
    } catch (err) {
      state.lastFailure = messageOf(err);
      return { ok: false, error: messageOf(err) };
    }
  });
  // A chat's folder on Threads: is Harbor set up there for its agent, and the fixes.
  ipcMain.handle(CHANNELS.folderSetup, async (event, folder: unknown): Promise<FolderSetupReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can check a folder.' };
    return readFolderSetup(state.run, folder);
  });
  ipcMain.handle(CHANNELS.setHarborHere, async (event, folder: unknown, on: unknown): Promise<HarborHereReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can turn Harbor on or off.',
      };
    const reply = await setHarborHere(state.run, folder, on, {
      scanned: () => state.projects,
    });
    if (!reply.ok) state.lastFailure = reply.error;
    return reply;
  });
  ipcMain.handle(CHANNELS.connectAgent, async (event, vendor: unknown): Promise<ConnectAgentReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can connect an agent.',
      };
    const reply = await connectAgent(state.run, vendor);
    if (!reply.ok) state.lastFailure = reply.error;
    return reply;
  });
  // "Would this be stopped?": `harbor check` in the listed project, or in each. Reads only.
  ipcMain.handle(CHANNELS.checkCommand, async (event, command: unknown, id: unknown): Promise<CheckReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can check a command.',
      };
    const reply = await checkCommand(command, id, {
      check: (folder, asked) => runCommandCheck(state.run, folder, asked),
      scanned: () => state.projects,
    });
    if (!reply.ok) state.lastFailure = reply.error;
    return reply;
  });
  // "Allow once" on a call Harbor stopped in a chat: `harbor allow-once <code> --because`, the person's own verb.
  ipcMain.handle(CHANNELS.allowOnce, async (event, code: unknown, because: unknown): Promise<AllowOnceReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can let a call through.',
      };
    if (typeof code !== 'string' || typeof because !== 'string') return { ok: false, error: 'Name the code and say why.' };
    try {
      const allowed = await runAllowOnce(state.run, code, because);
      return { ok: true, ...allowed };
    } catch (err) {
      state.lastFailure = messageOf(err);
      return { ok: false, error: messageOf(err) };
    }
  });
  // Versions Harbor kept before changing a file (`harbor restore`): read, and put back.
  const versionDeps = {
    historyRow: async (id: string) => (state.apiUrl === null ? null : historyRow(state.apiUrl, id)),
  };
  ipcMain.handle(CHANNELS.fileVersions, async (event, query: unknown): Promise<VersionsReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can read kept versions.',
      };
    return versionsFor(query, versionDeps);
  });
  ipcMain.handle(CHANNELS.restoreVersions, async (event, ids: unknown, historyId: unknown): Promise<RestoreReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can restore files.' };
    const reply = await restoreFor(ids, historyId, {
      ...versionDeps,
      confirm: async (lines) => {
        const options = {
          type: 'question' as const,
          message: lines.length === 1 ? 'Restore this file?' : `Restore ${lines.length} files?`,
          detail: `${lines.join('\n')}\n\nWhat each file holds now is kept first, so you can take this back.`,
          buttons: ['Restore', 'Cancel'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        };
        const answer = state.window ? await dialog.showMessageBox(state.window, options) : await dialog.showMessageBox(options);
        return answer.response === 0;
      },
    });
    if (!reply.ok && !('cancelled' in reply)) state.lastFailure = reply.error;
    return reply;
  });
  // One MCP setup for every agent: each agent's MCP servers, "Add to the others", and Undo.
  const mcpDeps: McpSyncDeps = {
    options: machineMcpOptions,
    confirm: async (question) => {
      const options = {
        type: 'question' as const,
        message: question.message,
        detail: question.detail,
        buttons: [question.yes, 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      };
      const answer = state.window ? await dialog.showMessageBox(state.window, options) : await dialog.showMessageBox(options);
      return answer.response === 0;
    },
  };
  ipcMain.handle(CHANNELS.mcpServers, async (event): Promise<McpServersReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read your agents’ MCP servers.' };
    return mcpServersFor(mcpDeps);
  });
  ipcMain.handle(CHANNELS.addMcpServer, async (event, id: unknown): Promise<McpWriteReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can add an MCP server.' };
    const reply = await addMcpServerFor(id, mcpDeps);
    if (!reply.ok && !('cancelled' in reply)) state.lastFailure = reply.error;
    return reply;
  });
  ipcMain.handle(CHANNELS.undoMcpWrite, async (event): Promise<McpWriteReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can undo an MCP change.' };
    const reply = await undoMcpWriteFor(mcpDeps);
    if (!reply.ok && !('cancelled' in reply)) state.lastFailure = reply.error;
    return reply;
  });
  // Settings' usage-count switch: the CLI's own `harbor telemetry`, read and changed.
  const usageReply = async (action: 'status' | 'on' | 'off'): Promise<UsageReply> => {
    try {
      return { ok: true, usage: await runUsageCount(state.run, action) };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  };
  ipcMain.handle(CHANNELS.usageCount, async (event): Promise<UsageReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can read the usage count.',
      };
    return usageReply('status');
  });
  ipcMain.handle(CHANNELS.setUsageCount, async (event, on: unknown): Promise<UsageReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can change the usage count.',
      };
    if (typeof on !== 'boolean')
      return {
        ok: false,
        error: 'Harbor could not change the usage count: on or off was not given.',
      };
    return usageReply(on ? 'on' : 'off');
  });
  // The Threads page: `harbor threads --json`, the sessions this machine's hooks kept. Reads only.
  ipcMain.handle(CHANNELS.threads, async (event): Promise<ThreadsReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read the threads.' };
    try {
      return { ok: true, threads: await runThreads(state.run) };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  });
  // AI chat titles: the person's own agent names a chat once, on its cheapest model, with no
  // hooks, tools or saved session (chat-titles.ts). Kept in the app's own folder.
  const chatTitles = new ChatTitles({
    dir: app.getPath('userData'),
    env: invocation.env,
    writers: async () => {
      const { agents } = await agentCatalog.read();
      return agents.flatMap((entry): TitleWriter[] => {
        const vendor = TITLE_VENDORS.find((each) => each === entry.vendor);
        const binary = vendor === undefined || !entry.installed ? null : binaryOnPath(vendor, invocation.env);
        return vendor === undefined || binary === null ? [] : [{ vendor, binary, model: cheapModel(vendor, entry.models) }];
      });
    },
    // The chat read once, when its title is written: the agent's answer to the first ask.
    messages: async (id) => (await runThread(state.run, id)).messages,
    onTitle: (id, title) => {
      const page = state.window?.webContents;
      if (page !== undefined && !page.isDestroyed()) page.send(CHANNELS.chatTitle, { id, title });
    },
  });
  ipcMain.handle(CHANNELS.chatTitles, (event, request: unknown): ChatTitlesReply => {
    if (!trusted(event)) return { titles: {} };
    return { titles: chatTitles.request(titleRequests(request, isThreadId)) };
  });
  // One thread's whole chat: `harbor thread <id> --json`. Reads only. The id
  // reaches the CLI as one argument; it must still name a file and nothing else.
  ipcMain.handle(CHANNELS.thread, async (event, id: unknown, options: unknown): Promise<ThreadReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read a thread.' };
    if (!isThreadId(id))
      return {
        ok: false,
        error: 'Harbor could not open the thread: that is not a thread id.',
      };
    try {
      // With the tokens Harbor's own runs counted, where the agent's files keep none.
      // A second read after `learnedLate` waits for what Harbor learned.
      const waitLearned = typeof options === 'object' && options !== null && (options as { waitLearned?: unknown }).waitLearned === true;
      const thread = withRunUsage(await runThread(state.run, id, waitLearned), runUsage);
      // Only the images this answer listed can be fetched (`thread-image-view.ts`).
      sentImageRefs.remember(thread);
      return { ok: true, thread };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  });
  // One image a person put in a thread's message, by a ref the CLI listed for that thread.
  ipcMain.handle(
    CHANNELS.threadImage,
    (event, request: unknown): Promise<ThreadImageReply> =>
      trusted(event)
        ? readThreadImage(state.run, sentImageRefs, request)
        : Promise.resolve({
            ok: false,
            error: "Only the Harbor page can show a thread's images.",
          })
  );
  // The page each live run streams to, by run id: a page that reloads, or the window
  // opened again after you closed it, asks for its run again (`threadRunning`) and
  // becomes the one it streams to. A page that is gone does not stop its run: closing
  // the window on a Mac killed the agent mid-work, and the chat showed it stopped.
  interface RunPage {
    sender: WebContents;
    /** The turn's checkpoints: it sees every event, whichever page hears it. */
    turn: TurnRecorder | null;
  }
  const runPages = new Map<string, RunPage>();
  const sinkTo =
    (page: RunPage): ThreadEventSink =>
    (runEvent) => {
      const deliver = (): void => {
        if (runEvent.kind === 'done') runPages.delete(runEvent.runId);
        if (!page.sender.isDestroyed()) page.sender.send(CHANNELS.threadEvent, runEvent);
      };
      page.turn?.see(runEvent);
      // The tree after the turn is kept before the page hears it ended, so it can list the turn.
      // A turn is kept once: a turn the agent takes by itself after this end is not one of yours.
      const turn = runEvent.kind === 'done' ? page.turn : null;
      if (turn !== null) {
        page.turn = null;
        void turn.finish().finally(deliver);
      } else deliver();
    };
  const startingThreads = new Set<string>();
  // The box under a thread: send the words to the thread's agent, carrying on that chat,
  // and stream its reply to the page that asked, and to no other.
  ipcMain.handle(CHANNELS.threadSend, async (event, request: unknown): Promise<ThreadSendReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can write to a thread.',
      };
    const sendId = typeof request === 'object' && request !== null ? (request as { id?: unknown }).id : undefined;
    if (typeof sendId === 'string' && startingThreads.has(sendId)) {
      return { ok: false, error: 'A message is already starting in this chat.' };
    }
    if (typeof sendId === 'string') startingThreads.add(sendId);
    try {
      // "Send now" stops the run and sends at once: wait for the stopped agent to exit.
      await threadRuns.waitForExit(sendId);
      // The tree before the turn, unless a run is going in this chat (that send is turned away).
      const turn = typeof sendId === 'string' && threadRuns.isRunning(sendId) ? null : await threadCheckpoints.begin(request);
      const page: RunPage = { sender: event.sender, turn };
      const reply = threadRuns.send(request, sinkTo(page));
      if (reply.ok) {
        runPages.set(reply.runId, page);
      } else {
        void turn?.discard();
      }
      return reply;
    } finally {
      if (typeof sendId === 'string') startingThreads.delete(sendId);
    }
  });
  // A page that lost its run (a reload, a renderer that crashed) asks for it again: it
  // gets the run so far, and the run's further events go to it from now on.
  ipcMain.handle(CHANNELS.threadRunning, (event, threadId: unknown): ThreadRunning | null => {
    if (!trusted(event)) return null;
    const page: RunPage = { sender: event.sender, turn: null };
    const running = threadRuns.rejoin(threadId, sinkTo(page));
    if (running === null) return null;
    const before = runPages.get(running.runId);
    if (before !== undefined) {
      // Share the idempotent TurnRecorder so both an original draft sink and an
      // aliased session-id sink await the after-checkpoint before emitting `done`.
      page.turn = before.turn;
    }
    runPages.set(running.runId, page);
    return running;
  });
  // Every chat with an answer running, for a page that lost them: it asks for each (`threadRunning`).
  ipcMain.handle(CHANNELS.threadsRunning, (event): RunningThread[] => (trusted(event) ? threadRuns.running() : []));
  // Checkpoints of the turns Harbor ran: list them, a turn's diff, and revert with undo.
  const chatIdOf = (request: unknown): unknown =>
    typeof request === 'object' && request !== null ? (request as { threadId?: unknown }).threadId : undefined;
  ipcMain.handle(
    CHANNELS.threadTurns,
    (event, request: unknown): Promise<ThreadTurnsReply> =>
      trusted(event)
        ? threadCheckpoints.list(request)
        : Promise.resolve({
            ok: false,
            error: "Only the Harbor page can read a chat's turns.",
          })
  );
  ipcMain.handle(
    CHANNELS.threadTurnDiff,
    (event, request: unknown): Promise<TurnDiffReply> =>
      trusted(event)
        ? threadCheckpoints.turnDiff(request)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read a turn.',
          })
  );
  ipcMain.handle(
    CHANNELS.threadRevertPreview,
    (event, request: unknown): Promise<TurnDiffReply> =>
      trusted(event)
        ? threadCheckpoints.revertPreview(request)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read a turn.',
          })
  );
  ipcMain.handle(CHANNELS.threadRevert, async (event, request: unknown): Promise<TurnRevertReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can revert a turn.' };
    const id = chatIdOf(request);
    if (typeof id === 'string') {
      await threadRuns.waitForExit(id);
      if (threadRuns.isRunning(id)) {
        return {
          ok: false,
          error: 'The agent is still answering in this chat. Stop it first, then revert.',
        };
      }
    }
    return threadCheckpoints.revert(request);
  });
  ipcMain.handle(CHANNELS.threadUndoRevert, async (event, request: unknown): Promise<RevertUndoReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can undo a revert.' };
    const id = chatIdOf(request);
    if (typeof id === 'string') {
      await threadRuns.waitForExit(id);
      if (threadRuns.isRunning(id)) {
        return {
          ok: false,
          error: 'The agent is still answering in this chat. Stop it first, then undo.',
        };
      }
    }
    return threadCheckpoints.undoRevert(request);
  });
  ipcMain.handle(
    CHANNELS.agentCatalog,
    (event): Promise<AgentCatalog> => (trusted(event) ? agentCatalog.read() : Promise.resolve({ agents: [] }))
  );
  // The Changes tab: what is not committed yet in a chat's folder, as diffs. Reads only;
  // thread-changes.ts checks the folder is a full path that exists. Each file a live file
  // rule matches is flagged by the CLI's own matcher (`harbor check --files`).
  const flagChanges = ruleFlagger((root, targets) => runFileCheck(state.run, root, targets));
  ipcMain.handle(CHANNELS.threadChanges, async (event, request: unknown): Promise<ThreadChangesReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: "Only the Harbor page can read a folder's changes.",
      };
    const fields = typeof request === 'object' && request !== null ? (request as { cwd?: unknown; focus?: unknown }) : {};
    // `focus`: the chat's own files, given the 200 KB of diffs first (thread-changes.ts checks each).
    return flagChanges(await readThreadChanges(fields.cwd, invocation.env, undefined, fields.focus));
  });
  // The box's `@` and `/`: the folder's files (`git ls-files`) and Claude Code's own
  // custom commands. Both read only; thread-composer.ts checks the folder.
  ipcMain.handle(
    CHANNELS.threadFiles,
    (event, request: unknown): Promise<ThreadFilesReply> =>
      trusted(event)
        ? readThreadFiles(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: "Only the Harbor page can list a folder's files.",
          })
  );
  ipcMain.handle(
    CHANNELS.agentCommands,
    (event, request: unknown): Promise<AgentCommandsReply> =>
      trusted(event)
        ? readAgentCommands(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read the commands.',
          })
  );
  // A chat in its own worktree, and taking it away (thread-worktrees.ts): git by
  // argument arrays, beside the repo, never deleting the branch.
  ipcMain.handle(
    CHANNELS.createWorktree,
    (event, request: unknown): Promise<WorktreeCreateReply> =>
      trusted(event)
        ? createWorktree(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can make a worktree.',
          })
  );
  // A new chat in any folder the person picks, or in `~/Harbor Chats` with no project (chat-folders.ts).
  ipcMain.handle(CHANNELS.chatFolder, async (event, kind: unknown): Promise<ChatFolderReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can pick a folder for a chat.' };
    return chatFolder(kind, {
      home: homedir(),
      gitInit,
      pickFolder: async () => {
        const options = {
          title: 'Start a chat in a folder',
          message: 'Pick the folder the agent works in.',
          buttonLabel: 'Start chat here',
          properties: ['openDirectory' as const, 'createDirectory' as const],
        };
        const answer = state.window ? await dialog.showOpenDialog(state.window, options) : await dialog.showOpenDialog(options);
        return answer.canceled ? null : (answer.filePaths[0] ?? null);
      },
    });
  });
  ipcMain.handle(
    CHANNELS.removeWorktree,
    (event, request: unknown): Promise<WorktreeRemoveReply> =>
      trusted(event)
        ? removeWorktree(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can remove a worktree.',
          })
  );
  // The branches "In a new worktree" can start from. Reads only.
  ipcMain.handle(
    CHANNELS.worktreeBranches,
    (event, request: unknown): Promise<WorktreeBranchesReply> =>
      trusted(event)
        ? worktreeBranches(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can list branches.',
          })
  );
  // The Changes tab's git actions: commit the files shown, undo that commit, push, open
  // a pull request in the browser. git-actions.ts checks the folder and runs git by
  // argument arrays with a timeout; a commit or undo waits for the chat's agent to stop.
  ipcMain.handle(
    CHANNELS.gitStatus,
    (event, request: unknown): Promise<GitStatusReply> =>
      trusted(event)
        ? readGitStatus(typeof request === 'object' && request !== null ? (request as { cwd?: unknown }).cwd : undefined, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read the branch.',
          })
  );
  ipcMain.handle(CHANNELS.gitCommit, async (event, request: unknown): Promise<GitCommitReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can commit.' };
    const id = chatIdOf(request);
    if (typeof id === 'string') {
      await threadRuns.waitForExit(id);
      if (threadRuns.isRunning(id)) {
        return {
          ok: false,
          error: 'The agent is still answering in this chat. Stop it or let it finish, then commit.',
        };
      }
    }
    return commitFiles(request, invocation.env);
  });
  ipcMain.handle(CHANNELS.gitUndoCommit, async (event, request: unknown): Promise<GitUndoReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can undo a commit.' };
    const id = chatIdOf(request);
    if (typeof id === 'string') {
      await threadRuns.waitForExit(id);
      if (threadRuns.isRunning(id)) {
        return {
          ok: false,
          error: 'The agent is still answering in this chat. Stop it or let it finish, then undo.',
        };
      }
    }
    return undoCommit(request, invocation.env);
  });
  ipcMain.handle(
    CHANNELS.gitPush,
    (event, request: unknown): Promise<GitPushReply> =>
      trusted(event)
        ? pushBranch(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can push.',
          })
  );
  ipcMain.handle(
    CHANNELS.gitOpenPullRequest,
    (event, request: unknown): Promise<GitPullRequestReply> =>
      trusted(event)
        ? openPullRequest(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can open a pull request.',
          })
  );
  // The PR tab: reads GitHub through gh; its one write, the merge, is below.
  ipcMain.handle(
    CHANNELS.threadPullRequests,
    (event, request: unknown): Promise<ThreadPrsReply> =>
      trusted(event)
        ? readThreadPrs(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read pull requests.',
          })
  );
  ipcMain.handle(
    CHANNELS.threadPrChecks,
    (event, request: unknown): Promise<PrChecksReply> =>
      trusted(event)
        ? readPrChecks(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read checks.',
          })
  );
  ipcMain.handle(
    CHANNELS.threadPullRequest,
    (event, request: unknown): Promise<PullRequestReply> =>
      trusted(event)
        ? readPullRequest(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read pull requests.',
          })
  );
  ipcMain.handle(
    CHANNELS.threadCheckLog,
    (event, request: unknown): Promise<CheckLogReply> =>
      trusted(event)
        ? readCheckLog(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can read a check log.',
          })
  );
  // The PR tab's one write: the Merge button, after the person confirms.
  ipcMain.handle(
    CHANNELS.threadMergePullRequest,
    (event, request: unknown): Promise<MergePullRequestReply> =>
      trusted(event)
        ? mergePullRequest(request, invocation.env)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can merge a pull request.',
          })
  );
  ipcMain.handle(
    CHANNELS.threadAttach,
    (event, images: unknown): ThreadAttachReply =>
      trusted(event) ? threadImages.attach(images) : { ok: false, error: 'Only the Harbor page can attach images.' }
  );
  ipcMain.handle(CHANNELS.threadStop, (event, threadId: unknown): { ok: boolean } =>
    trusted(event) ? threadRuns.stop(threadId) : { ok: false }
  );
  // "Send now" while Claude Code answers: the words go to the running agent, without a stop.
  ipcMain.handle(
    CHANNELS.threadSteer,
    (event, request: unknown): ThreadSteerReply =>
      trusted(event)
        ? threadRuns.steer(request)
        : {
            ok: false,
            error: 'Only the Harbor page can write to a thread.',
            live: false,
          }
  );
  // The person's plan (sign-in, 5-hour and weekly limits) as the newest run reported it.
  // Codex: its own rollouts also carry its limits, so a Codex used only in a terminal has a
  // reading too. Only with no added Codex account: the accounts share one sessions folder,
  // and a rollout does not say which account wrote it. Antigravity's runs carry no limits:
  // `agy usage` says them (antigravity-usage.ts).
  ipcMain.handle(CHANNELS.agentPlan, async (event, vendor: unknown, account?: unknown): Promise<AgentPlanUsage | null> => {
    if (!trusted(event)) return null;
    if (vendor === 'antigravity') return antigravityUsage.read();
    const kept = threadRuns.agentPlan(vendor, account);
    const onDefault = account === undefined || account === null || account === DEFAULT_ACCOUNT;
    if (vendor !== 'codex' || !onDefault) return kept;
    if (agentAccounts.list().some((each) => each.vendor === 'codex' && !each.isDefault)) return kept;
    const home = defaultHome('codex', invocation.env);
    return home === null ? kept : newerPlan(kept, codexPlanFromDisk(home));
  });
  // The accounts of each agent that can have more than one, and adding, removing and signing in.
  ipcMain.handle(CHANNELS.agentAccounts, (event): AgentAccountsReply => ({ accounts: trusted(event) ? agentAccounts.list() : [] }));
  ipcMain.handle(CHANNELS.addAgentAccount, (event, request: unknown): AddAgentAccountReply =>
    trusted(event) ? agentAccounts.add(request, invocation.env) : { ok: false, error: 'Only the Harbor page can add an account.' }
  );
  ipcMain.handle(CHANNELS.removeAgentAccount, (event, request: unknown): { ok: true } | { ok: false; error: string } =>
    trusted(event) ? agentAccounts.remove(request) : { ok: false, error: 'Only the Harbor page can remove an account.' }
  );
  ipcMain.handle(CHANNELS.agentSignIn, (event, request: unknown): AgentSignInReply =>
    trusted(event) ? agentAccounts.signIn(request) : { ok: false, error: 'Only the Harbor page can sign in to an account.' }
  );
  // The person's answer to an approval card in the chat.
  ipcMain.handle(CHANNELS.threadApprove, (event, answer: unknown): { ok: boolean } =>
    trusted(event) ? threadRuns.answerApproval(answer) : { ok: false }
  );
  // "Ask next time" on a chat's "Harbor allowed" line: forget that chat's grant.
  ipcMain.handle(CHANNELS.threadForgetGrant, (event, request: unknown): { ok: boolean } =>
    trusted(event) ? threadRuns.forgetGrant(request) : { ok: false }
  );
  // A new chat's "Where you left off" card: the CLI reads this machine's snapshots.
  ipcMain.handle(CHANNELS.threadLeftOff, async (event, request: unknown): Promise<LeftOffReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read where you left off.' };
    const fields = typeof request === 'object' && request !== null ? (request as { cwd?: unknown; exclude?: unknown }) : {};
    const cwd = typeof request === 'string' ? request : fields.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
      return { ok: false, error: 'Harbor could not read where you left off: the folder is not a full path.' };
    }
    const exclude = Array.isArray(fields.exclude) ? fields.exclude.filter(isThreadId).slice(0, 20) : [];
    return { ok: true, ...(await runLeftOff(state.run, cwd, exclude)) };
  });
  // The turn check for Codex in the app, whose own Stop hook cannot send it back.
  ipcMain.handle(CHANNELS.threadTurnCheck, async (event, request: unknown): Promise<TurnCheckReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can check a turn.' };
    const fields = typeof request === 'object' && request !== null ? (request as { threadId?: unknown; cwd?: unknown }) : {};
    if (!isThreadId(fields.threadId) || typeof fields.cwd !== 'string' || !isAbsolute(fields.cwd)) {
      return {
        ok: false,
        error: 'Harbor could not check this turn: the chat or its folder is not one it knows.',
      };
    }
    const answer = await runTurnCheck(state.run, fields.cwd, fields.threadId);
    return answer === null ? { ok: false, error: 'Harbor could not check this turn.' } : { ok: true, ...answer };
  });
  // The Scripts tab. Only a script the folder lists runs, by name, never a command line.
  ipcMain.handle(
    CHANNELS.listScripts,
    (event, request: unknown): Promise<ScriptsListReply> =>
      trusted(event)
        ? projectScripts.list(request)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can list scripts.',
          })
  );
  ipcMain.handle(
    CHANNELS.runScript,
    (event, request: unknown): Promise<ScriptRunReply> =>
      trusted(event)
        ? projectScripts.run(request)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can run scripts.',
          })
  );
  ipcMain.handle(
    CHANNELS.stopScript,
    (event, runId: unknown): ScriptStopReply => (trusted(event) ? projectScripts.stop(runId) : { ok: false })
  );
  ipcMain.handle(
    CHANNELS.clearScriptRun,
    (event, runId: unknown): ScriptStopReply => (trusted(event) ? projectScripts.clear(runId) : { ok: false })
  );
  // A dev server's address: local addresses only, in the person's browser.
  ipcMain.handle(CHANNELS.openScriptUrl, async (event, url: unknown): Promise<{ ok: boolean }> => {
    if (!trusted(event) || !isLocalUrl(url)) return { ok: false };
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });
  // The terminal drawer. Keys and sizes come by `send`, so typing never waits on a reply.
  ipcMain.handle(
    CHANNELS.terminalOpen,
    (event, request: unknown): Promise<TerminalOpenReply> =>
      trusted(event)
        ? terminals.open(request)
        : Promise.resolve({
            ok: false,
            error: 'Only the Harbor page can open a terminal.',
          })
  );
  ipcMain.on(CHANNELS.terminalWrite, (event, id: unknown, data: unknown) => {
    if (trusted(event)) terminals.write(id, data);
  });
  ipcMain.on(CHANNELS.terminalResize, (event, id: unknown, cols: unknown, rows: unknown) => {
    if (trusted(event)) terminals.resize(id, cols, rows);
  });
  ipcMain.handle(
    CHANNELS.terminalClose,
    (event, id: unknown): TerminalCloseReply => (trusted(event) ? terminals.close(id) : { ok: false })
  );
  // Dictation: the page asks; only the Harbor page is answered.
  const dictate = dictationHandlers(dictation, trusted);
  ipcMain.handle(CHANNELS.dictationStatus, (event) => dictate.status(event));
  ipcMain.handle(CHANNELS.startDictation, (event, locale: unknown) => dictate.start(event, locale));
  ipcMain.handle(CHANNELS.stopDictation, (event) => dictate.stop(event));
  ipcMain.handle(CHANNELS.cancelDictation, (event) => dictate.cancel(event));
  ipcMain.handle(CHANNELS.hiddenProjects, async (event): Promise<HiddenReply> => {
    if (!trusted(event))
      return {
        ok: false,
        error: 'Only the Harbor page can list hidden projects.',
      };
    try {
      return { ok: true, projects: await readHiddenProjects(state.run) };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  });

  const reportProblem = (): void => {
    const failures = state.lastFailure === null ? [] : [{ name: 'last failure', message: state.lastFailure }];
    issueUrlFor('the Harbor app', failures)
      .then((url) => shell.openExternal(url))
      .catch((err: unknown) => {
        dialog.showErrorBox('Harbor could not open the report page', messageOf(err));
      });
  };

  const menu = (): Menu => {
    const harborItems: MenuItemConstructorOptions[] = [
      {
        label: 'Scan Now',
        accelerator: 'CmdOrCtrl+Shift+R',
        click: () => void scan().catch(() => undefined),
      },
      { label: 'Try Again', click: () => void connect() },
    ];
    const template: MenuItemConstructorOptions[] = [
      ...(process.platform === 'darwin'
        ? [
            {
              label: 'Harbor',
              submenu: [
                { role: 'about' as const },
                { type: 'separator' as const },
                ...harborItems,
                { type: 'separator' as const },
                { role: 'hide' as const },
                { role: 'hideOthers' as const },
                { type: 'separator' as const },
                { role: 'quit' as const },
              ],
            },
          ]
        : [
            {
              label: 'File',
              submenu: [...harborItems, { type: 'separator' as const }, { role: 'quit' as const }],
            },
          ]),
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      {
        role: 'help',
        submenu: [{ label: 'Report a problem', click: reportProblem }],
      },
    ];
    return Menu.buildFromTemplate(template);
  };

  const createWindow = (): BrowserWindow => {
    const win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
      title: 'Harbor',
      // The rail's paper (#080809), so no other grey shows while it loads.
      backgroundColor: '#080809',
      // On a Mac the page draws the whole window: no title bar strip, and the
      // traffic lights sit on the rail's 48px brand line, centred with the
      // page's title bar; the page leaves them room (`harbor-mac-app`).
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 27 } }
        : {}),
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    // Links that leave the local app open in the browser, never in this window.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (opensInBrowser(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    // The window stays on the local app: a link the page follows, and a redirect a
    // server answers with, both stop at its origin. (`will-navigate` alone misses
    // redirects, so the sign-in link's 303 could otherwise take the window anywhere.)
    const stayOnTheApp = (event: { preventDefault: () => void }, url: string): void => {
      let target: string;
      try {
        target = new URL(url).origin;
      } catch {
        event.preventDefault();
        return;
      }
      if (target === state.origin) return;
      event.preventDefault();
      if (opensInBrowser(url)) void shell.openExternal(url);
    };
    win.webContents.on('will-navigate', (event, url) => stayOnTheApp(event, url));
    win.webContents.on('will-redirect', (event, url) => stayOnTheApp(event, url));
    // Right-click: the Mac's own menu for a link, selected words or the box (page-menu.ts).
    win.webContents.on('context-menu', (_event, params) => {
      const items = pageMenu(
        params,
        {
          openLink: (url) => {
            void shell.openExternal(url);
          },
          copyText: (text) => {
            void clipboard.writeText(text);
          },
          lookUp: () => {
            void win.webContents.showDefinitionForSelection();
          },
        },
        process.platform
      );
      if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: win });
    });
    // A reload or a closed window never leaves the microphone on.
    win.webContents.on('did-navigate', () => dictation.cancel());
    win.webContents.on('render-process-gone', () => dictation.cancel());
    win.on('closed', () => {
      dictation.cancel();
      state.window = null;
    });
    state.window = win;
    return win;
  };

  const showWindow = (): void => {
    if (state.window === null) {
      createWindow();
      void connect();
      return;
    }
    state.window.show();
    state.window.focus();
  };

  app.on('second-instance', showWindow);

  app
    .whenReady()
    .then(() => {
      // The page may show notifications (an agent finished); nothing else (page-permissions.ts).
      session.defaultSession.setPermissionRequestHandler((_contents, permission, answer) => answer(pageMayHave(permission)));
      Menu.setApplicationMenu(menu());

      // A packaged app takes its Dock icon from icons/icon.icns; `electron .` would show
      // Electron's own, so it is set here (scripts/build-icons.sh draws both).
      if (process.platform === 'darwin' && !app.isPackaged) {
        app.dock?.setIcon(join(__dirname, '..', 'icons', 'icon.png'));
      }

      // macOS draws a black template glyph in the menu bar's own colour; a
      // Windows taskbar or Linux panel shows it as is, so there it is the
      // full-colour mark, which reads on dark and light panels alike.
      const icon = nativeImage.createFromPath(join(__dirname, '..', 'assets', trayIconFile(process.platform)));
      if (process.platform === 'darwin') icon.setTemplateImage(true);
      state.tray = new Tray(icon);
      state.tray.setToolTip('Harbor');
      state.tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Open Harbor', click: showWindow },
          {
            label: 'Scan Now',
            click: () => void scan().catch(() => undefined),
          },
          { type: 'separator' },
          { label: 'Quit Harbor', role: 'quit' },
        ])
      );
      state.countTimer = setInterval(() => void refreshCount(), COUNT_EVERY_MS);

      createWindow();
      return connect();
    })
    .catch((err: unknown) => {
      dialog.showErrorBox('Harbor could not start', messageOf(err));
      app.quit();
    });

  app.on('activate', showWindow);
  app.on('window-all-closed', () => {
    // On macOS the menu bar count stays until Quit; elsewhere closing the window quits.
    if (process.platform !== 'darwin') app.quit();
  });
  let stoppingScripts = false;
  app.on('before-quit', (event) => {
    // Scripts still running get SIGTERM, and SIGKILL after 3 seconds; then the quit goes on.
    if (projectScripts.hasRunning()) {
      event.preventDefault();
      if (!stoppingScripts) {
        stoppingScripts = true;
        void projectScripts.stopAll().finally(() => {
          stoppingScripts = false;
          app.quit();
        });
      }
      return;
    }
    watcher.close();
    sessions.close();
    threadRuns.stopAll();
    terminals.closeAll();
    dictation.close();
    approvals.close();
    if (state.countTimer !== null) clearInterval(state.countTimer);
  });
}

main();
