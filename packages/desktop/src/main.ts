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
import { join } from 'node:path';

import {
  app,
  BrowserWindow,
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
  CHANNELS,
  type ApplyResult,
  type Change,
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
  type ThreadReply,
  type ThreadsReply,
  type UpdateReply,
  type UsageReply,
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
import { trayIconFile } from './platform.js';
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

  const invocation = cliInvocation(launch, process.env);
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

  const watcher = rulesWatcher(() => {
    scan().catch(() => undefined);
  });
  // A project first used today (a new Claude Code project folder, a Codex session in a
  // repo the scan does not list) is scanned today.
  const sessions = sessionsWatcher(transcriptRoots(process.env, homedir()), () => {
    scan().catch(() => undefined);
  });

  /** Record where the scan stands and tell the page. */
  const setScanState = (next: ScanStep): void => {
    state.scanState = { ...next, seq: state.scanState.seq + 1 };
    state.window?.webContents.send(CHANNELS.scanState, state.scanState);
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
    try {
      const { origin, apiUrl } = await appOrigin();
      state.origin = origin;
      state.apiUrl = apiUrl;
      if (!(await localAppAnswers(origin))) {
        await win.loadURL(statusPage('Starting Harbor', 'Harbor is starting on this computer. The first start can take a minute.'));
        await startLocalApp(state.run, origin);
      }
      const link = await signInLink(state.run);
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
      fail('Harbor did not open', err);
      return;
    }
    // A write the last run made but never reported goes into History now.
    const apiUrl = state.apiUrl;
    if (apiUrl !== null) {
      await reportLandedWrites({
        waiting: () => waitingEdits(apiUrl),
        reportWritten: (editId) => reportWritten(apiUrl, editId),
        readText: readTextOrNull,
        now: () => Date.now(),
      });
      await settleJournal({ journal: applyJournal(), report: reportFinding, readText: readTextOrNull, now: () => Date.now() });
    }
    await refreshCount();
    scan().catch(() => undefined);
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
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, javascript: false },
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
    const options = { type: 'warning' as const, message: 'Harbor could not undo this', detail: message, buttons: ['OK'] };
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
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can connect a project.' };
    return noteFailure(await connectProject(id, projectDeps));
  });

  ipcMain.handle(CHANNELS.bindProject, async (event, id: unknown, spaceId: unknown): Promise<ConnectReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can bind a project.' };
    return noteFailure(await bindProject(id, spaceId, projectDeps));
  });

  /** Show the diff and write the page's changes, after the same checks every write gets. */
  const writeFromPage = async (changes: Change[]): Promise<ApplyResult> => {
    // Harbor may have planned this from a newer scan than the app's own (a terminal
    // `harbor knowledge --send`, an undo that moved a skill back): read this Mac again
    // before calling a path unscanned, so the refusal is never only the app lagging.
    if (outsideScan(changes, state.scanned, state.makeable) !== null) await scan().catch(() => undefined);
    const { stale, ...result } = await writeChanges(changes, confirm, { files: state.scanned, makeable: state.makeable });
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
    if (changes === null) return { ok: false, error: 'Harbor could not read these changes, so nothing was written. Scan again.' };
    return writeFromPage(changes);
  });

  // A To fix choice: the app writes and reports, so the page leaving mid-way
  // never loses the Changes row (`finding-applies.ts`).
  ipcMain.handle(CHANNELS.applyFinding, async (event, findingId: unknown, raw: unknown): Promise<FindingApplyReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can change files.', applied: null };
    const changes = asFileChanges(raw);
    if (typeof findingId !== 'string' || findingId === '' || changes === null) {
      return { ok: false, error: 'Harbor could not read these changes, so nothing was written. Scan again.', applied: null };
    }
    return applyFinding(
      { journal: applyJournal(), write: writeFromPage, report: reportFinding, now: () => Date.now() },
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
    // Files first, the same steps `harbor history undo` takes.
    const result = await putFilesBack(row, confirm, async () => ({ files: state.scanned, makeable: state.makeable }));
    if (!result.ok) await showError(result.error ?? 'Nothing was changed.');
    return { ok: result.ok };
  });

  // "Open files in": the editors found now, and the saved choice while it is installed.
  const settingsDir = app.getPath('userData');
  const editorPlace = (): EditorPlace => ({ platform: process.platform, home: homedir(), env: process.env, exists: existsSync });
  const editorChoice = (): EditorChoice => {
    const place = editorPlace();
    const found = findEditors(place.home, place.exists, place.platform, place.env);
    return { found, chosen: chosenEditor(found, readSettings(settingsDir).editor) };
  };
  ipcMain.handle(CHANNELS.editors, (event): EditorChoice | null => (trusted(event) ? editorChoice() : null));
  ipcMain.handle(CHANNELS.setEditor, (event, name: unknown): EditorChoice | null => {
    if (!trusted(event)) return null;
    const now = editorChoice();
    if (typeof name !== 'string' || !now.found.includes(name)) return now;
    writeSettings(settingsDir, { ...readSettings(settingsDir), editor: name });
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
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can bring a project back.' };
    return noteProjectFailure(await showHiddenProject(path, hideDeps));
  });
  // What this main process answers, for a page reloaded onto a newer preload.
  ipcMain.handle(CHANNELS.capabilities, (event): string[] => (trusted(event) ? mainCapabilities() : []));
  // First-open's "Check setup": reads only, so it needs no confirmation.
  ipcMain.handle(CHANNELS.doctor, async (event): Promise<SetupReport> => {
    if (!trusted(event)) {
      return { cli: { found: false, version: null }, node: null, checks: null, error: 'Only the Harbor page can check the setup.' };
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
  // "Would this be stopped?": `harbor check` in the listed project, or in each. Reads only.
  ipcMain.handle(CHANNELS.checkCommand, async (event, command: unknown, id: unknown): Promise<CheckReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can check a command.' };
    const reply = await checkCommand(command, id, {
      check: (folder, asked) => runCommandCheck(state.run, folder, asked),
      scanned: () => state.projects,
    });
    if (!reply.ok) state.lastFailure = reply.error;
    return reply;
  });
  // Versions Harbor kept before changing a file (`harbor restore`): read, and put back.
  const versionDeps = {
    historyRow: async (id: string) => (state.apiUrl === null ? null : historyRow(state.apiUrl, id)),
  };
  ipcMain.handle(CHANNELS.fileVersions, async (event, query: unknown): Promise<VersionsReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read kept versions.' };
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
  // Settings' usage-count switch: the CLI's own `harbor telemetry`, read and changed.
  const usageReply = async (action: 'status' | 'on' | 'off'): Promise<UsageReply> => {
    try {
      return { ok: true, usage: await runUsageCount(state.run, action) };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  };
  ipcMain.handle(CHANNELS.usageCount, async (event): Promise<UsageReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read the usage count.' };
    return usageReply('status');
  });
  ipcMain.handle(CHANNELS.setUsageCount, async (event, on: unknown): Promise<UsageReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can change the usage count.' };
    if (typeof on !== 'boolean') return { ok: false, error: 'Harbor could not change the usage count: on or off was not given.' };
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
  // One thread's whole chat: `harbor thread <id> --json`. Reads only. The id
  // reaches the CLI as one argument; it must still name a file and nothing else.
  ipcMain.handle(CHANNELS.thread, async (event, id: unknown): Promise<ThreadReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can read a thread.' };
    if (!isThreadId(id)) return { ok: false, error: 'Harbor could not open the thread: that is not a thread id.' };
    try {
      return { ok: true, thread: await runThread(state.run, id) };
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  });
  ipcMain.handle(CHANNELS.hiddenProjects, async (event): Promise<HiddenReply> => {
    if (!trusted(event)) return { ok: false, error: 'Only the Harbor page can list hidden projects.' };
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
      { label: 'Scan Now', accelerator: 'CmdOrCtrl+Shift+R', click: () => void scan().catch(() => undefined) },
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
        : [{ label: 'File', submenu: [...harborItems, { type: 'separator' as const }, { role: 'quit' as const }] }]),
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      { role: 'help', submenu: [{ label: 'Report a problem', click: reportProblem }] },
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
      if (url.startsWith('https://')) void shell.openExternal(url);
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
      if (url.startsWith('https://')) void shell.openExternal(url);
    };
    win.webContents.on('will-navigate', (event, url) => stayOnTheApp(event, url));
    win.webContents.on('will-redirect', (event, url) => stayOnTheApp(event, url));
    win.on('closed', () => {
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
      // The page needs no camera, microphone, location or notifications.
      session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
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
          { label: 'Scan Now', click: () => void scan().catch(() => undefined) },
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
  app.on('before-quit', () => {
    watcher.close();
    sessions.close();
    if (state.countTimer !== null) clearInterval(state.countTimer);
  });
}

main();
