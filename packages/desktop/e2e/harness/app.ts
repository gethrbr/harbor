/**
 * The desktop app as a person runs it, in the scratch account: the real
 * Electron main process (dist/main.cjs), its real bridge, and this checkout's
 * pages from the rig's dev server. Plus the `harbor` CLI in the same account,
 * to check what the app did from the CLI's side.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';

import { DESKTOP_DIR, workDir } from './paths';

const run = promisify(execFile);

export interface RigEnv {
  readonly work: string;
  readonly home: string;
  readonly harborHome: string;
  readonly port: number;
  readonly webOrigin: string;
  readonly path: string;
  readonly userData: string;
  readonly repos: { readonly api: string; readonly web: string; readonly empty: string };
}

export function rig(): RigEnv {
  return JSON.parse(readFileSync(join(workDir(), 'env.json'), 'utf8')) as RigEnv;
}

/**
 * The agents' own folder overrides: each would point Harbor at the person's
 * real folder instead of the scratch account's.
 */
const AGENT_HOMES = new Set([
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'GEMINI_CLI_HOME',
  'CODEX_HOME',
  'COPILOT_HOME',
]);

/** The environment both the app and the CLI run in: the scratch account only. */
export function rigEnv(env: RigEnv = rig()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('HARBOR_') && !AGENT_HOMES.has(key)) out[key] = value;
  }
  return {
    ...out,
    HOME: env.home,
    HARBOR_HOME: env.harborHome,
    HARBOR_LOCAL_PORT: String(env.port),
    // No usage-count question in a test run, and nothing sent from one.
    HARBOR_TELEMETRY: '0',
    PATH: env.path,
    NO_COLOR: '1',
  };
}

export interface RunningApp {
  readonly app: ElectronApplication;
  readonly page: Page;
  readonly env: RigEnv;
  close(): Promise<void>;
}

/** Starts the app and waits until its window shows this checkout's pages, signed in. */
export async function launchApp(): Promise<RunningApp> {
  const env = rig();
  const scansBefore = scanCount(env);
  const app = await electron.launch({
    args: [DESKTOP_DIR],
    cwd: DESKTOP_DIR,
    env: {
      ...rigEnv(env),
      HARBOR_DESKTOP_DEV_ORIGIN: env.webOrigin,
      HARBOR_DESKTOP_USER_DATA: env.userData,
    },
    timeout: 60_000,
  });
  await stubSheets(app);
  const page = await app.firstWindow();
  await page.waitForURL((url) => url.origin === env.webOrigin && !url.pathname.startsWith('/auth'), {
    timeout: 60_000,
  });
  await page.waitForLoadState('domcontentloaded');
  // A fresh profile has never seen First look, so the app would open on it, and
  // First look takes the whole window (sidebar included) by design. The rig's
  // account is already set up: mark it seen, as Get started would, and open Home.
  await page.evaluate(() => window.localStorage.setItem('harbor.km.first-look-seen', '1'));
  await page.goto(`${env.webOrigin}/`);
  await page.waitForLoadState('domcontentloaded');
  // The app scans this Mac once signed in; the lists are right after that.
  await waitForScanAfter(scansBefore);
  return {
    app,
    page,
    env,
    close: async () => {
      await app.close().catch(() => undefined);
    },
  };
}

/** A native sheet the app showed: its question and the detail under it. */
export interface Sheet {
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
}

interface SheetHook {
  answers: string[];
  shown: Sheet[];
}

/**
 * Native sheets (the "Apply / Cancel" before every write) are drawn by macOS,
 * out of Playwright's reach, and would sit on the person's screen. The test
 * answers them instead: each sheet takes the next queued answer by button
 * name ("Apply" when none is queued) and is recorded for the test to read.
 */
async function stubSheets(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog }) => {
    const hook: SheetHook = { answers: [], shown: [] };
    (globalThis as unknown as { e2eSheets: SheetHook }).e2eSheets = hook;
    const answer = (options: Electron.MessageBoxOptions): Electron.MessageBoxReturnValue => {
      const buttons = options.buttons ?? ['OK'];
      hook.shown.push({ message: options.message, detail: options.detail ?? '', buttons });
      const wanted = hook.answers.shift() ?? 'Apply';
      const index = buttons.indexOf(wanted);
      return { response: index === -1 ? 0 : index, checkboxChecked: false };
    };
    const show = async (
      first: Electron.BaseWindow | Electron.MessageBoxOptions,
      second?: Electron.MessageBoxOptions,
    ): Promise<Electron.MessageBoxReturnValue> =>
      answer((second ?? first) as Electron.MessageBoxOptions);
    Object.assign(dialog, {
      showMessageBox: show,
      showMessageBoxSync: (first: Electron.BaseWindow | Electron.MessageBoxOptions, second?: Electron.MessageBoxOptions) =>
        answer((second ?? first) as Electron.MessageBoxOptions).response,
      showErrorBox: (title: string, content: string) => {
        hook.shown.push({ message: title, detail: content, buttons: [] });
      },
    });
  });
}

/** Queues answers ("Apply", "Cancel") for the next native sheets. */
export async function answerSheets(running: RunningApp, ...answers: string[]): Promise<void> {
  await running.app.evaluate((_electron, queued) => {
    (globalThis as unknown as { e2eSheets: SheetHook }).e2eSheets.answers.push(...queued);
  }, answers);
}

/** Every native sheet shown since the last call, oldest first; clears the list. */
export async function takeSheets(running: RunningApp): Promise<Sheet[]> {
  return running.app.evaluate(() => {
    const hook = (globalThis as unknown as { e2eSheets: SheetHook }).e2eSheets;
    return hook.shown.splice(0);
  });
}

/** Runs the scratch account's `harbor` with these arguments; JSON out when asked. */
export async function harbor(args: readonly string[], cwd?: string): Promise<string> {
  const env = rig();
  const { stdout } = await run(join(env.work, 'bin', 'harbor'), [...args], {
    cwd: cwd ?? env.repos.api,
    env: rigEnv(env),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  return stdout;
}

/** How many scans the app has sent to its Harbor app so far (its server log). */
export function scanCount(env: RigEnv = rig()): number {
  try {
    const log = readFileSync(join(env.harborHome, 'local', 'server.log'), 'utf8');
    return log.split('POST /v1/knowledge/snapshot').length - 1;
  } catch {
    return 0;
  }
}

/** Waits until a scan newer than `since` (a `scanCount()` taken before) has arrived. */
export async function waitForScanAfter(since: number): Promise<void> {
  await expect.poll(() => scanCount(), { timeout: 60_000 }).toBeGreaterThan(since);
}

/** Waits until no "reading this Mac" line shows on the page. */
export async function waitForScan(page: Page): Promise<void> {
  await expect(page.getByText(/Reading this (Mac|computer)|Looking at this (Mac|computer)/i)).toHaveCount(0, { timeout: 60_000 });
}

/**
 * Puts every fixture repo back to its committed state (whatever a test changed
 * in them) and sends a fresh scan, so the next test starts from the fixtures.
 * Tests change files only inside the fixture repos.
 */
export async function resetFixtures(): Promise<void> {
  const env = rig();
  let changed = false;
  for (const repo of Object.values(env.repos)) {
    const { stdout } = await run('git', ['status', '--porcelain'], { cwd: repo });
    if (stdout.trim() === '') continue;
    changed = true;
    // The index and the files: a test may have staged a file, or stopped
    // tracking one. Not `git checkout -- .`, which fails in a repo with no
    // tracked file (empty-repo) once a test has added one there.
    await run('git', ['reset', '--hard', '-q'], { cwd: repo });
    await run('git', ['clean', '-fdq'], { cwd: repo });
  }
  // The agents' folders in HOME (notes, personal skills, settings) from the
  // clean copy setup.sh took.
  for (const dir of ['.claude', '.codex', '.cursor', '.gemini', join('.config', 'opencode')]) {
    const pristine = join(env.work, 'pristine', dir);
    if (!existsSync(pristine)) continue;
    const same = await run('diff', ['-rq', pristine, join(env.home, dir)]).then(
      () => true,
      () => false,
    );
    if (same) continue;
    changed = true;
    await run('rsync', ['-a', '--delete', `${pristine}/`, `${join(env.home, dir)}/`]);
  }
  if (!changed) return;
  const since = scanCount(env);
  await harbor(['knowledge', '--send', '--json']);
  await waitForScanAfter(since);
}

/** A file's text, read fresh. */
export function fileText(path: string): string {
  return readFileSync(path, 'utf8');
}

/** Opens a sidebar page by its name. */
export async function openPage(page: Page, name: string | RegExp): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name }).first().click();
}

export interface CliItem {
  readonly id: string;
  readonly text: string;
  readonly source: { readonly kind: string; readonly path: string; readonly line?: number };
  readonly repoId: string | null;
  readonly loadedBy: readonly string[];
}

/** Every rule and note the CLI finds on the scratch account, read fresh from disk. */
export async function cliItems(): Promise<CliItem[]> {
  const out = JSON.parse(await harbor(['knowledge', '--json'])) as { items: CliItem[] };
  return out.items;
}

/** Where on disk the CLI finds this exact text: one path per place. */
export async function cliPlacesOf(text: string): Promise<string[]> {
  return (await cliItems()).filter((item) => item.text === text).map((item) => item.source.path).sort();
}

/** The open side pane. */
export function sidePane(page: Page): ReturnType<Page['getByRole']> {
  return page.getByRole('complementary');
}

/** A rule's row button in the list. */
/**
 * Knowledge's list on whichever tab is open (Learnings, Rules files, Agent
 * memory): the region is named for its tab, so tests find it by its hook.
 */
export function knowledgeList(page: Page): ReturnType<Page['locator']> {
  return page.locator('section[data-knowledge-list]');
}

export function ruleRow(page: Page, text: string): ReturnType<Page['getByRole']> {
  return knowledgeList(page).getByRole('button', { name: text, exact: true });
}

/**
 * How many writes the app has reported to its Harbor app so far: each
 * `POST .../applied` answered 2xx in the server log. A write reaches Changes
 * only with that report, which the page sends after the file is on disk.
 */
export function appliedCount(env: RigEnv = rig()): number {
  try {
    const log = readFileSync(join(env.harborHome, 'local', 'server.log'), 'utf8');
    return log.match(/POST \/v1\/knowledge\/\S+\/applied - \S+ - 2\d\d /g)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Opens Changes once `writes` writes since `since` (an `appliedCount()` taken
 * before them) have been reported. A file changes on disk before its report
 * is sent, so opening Changes the moment the file changes could reload the
 * page before the report left, and the change would never be listed.
 */
export async function openChanges(page: Page, since: number, writes = 1): Promise<void> {
  await expect.poll(() => appliedCount(), { timeout: 30_000 }).toBeGreaterThanOrEqual(since + writes);
  await page.goto(`${rig().webOrigin}/changes`);
}

/**
 * Presses the newest `count` Undo buttons on Changes (the list is newest
 * first), one at a time, each time waiting for its row to say Undone.
 */
export async function undoNewest(page: Page, count: number): Promise<void> {
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  // The list loads after the page: wait until this many changes are listed.
  await expect.poll(() => undo.count()).toBeGreaterThanOrEqual(count);
  for (let done = 0; done < count; done += 1) {
    const left = await undo.count();
    await undo.first().click();
    await expect(undo).toHaveCount(left - 1);
  }
}

