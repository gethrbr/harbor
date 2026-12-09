// "Add a project" and "Connect" behind the bridge, with a fake folder picker, a fake
// `harbor bind` and a fake scan, and the session-folders watcher that finds a project
// first used today. Nothing is ever bound: `_isolate-home.ts` gives this file its own
// HOME, and the folders are scratch ones.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ListedProject } from '../bridge.js';
import { runBind, type CliResult, type RunCli } from '../harbor-cli.js';
import { addProject, bindProject, connectProject, type ProjectDeps } from '../projects.js';
import { sessionsWatcher, type SessionsWatcher } from '../watch.js';

let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-desktop-projects-')));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function gitRepo(name: string): string {
  const dir = join(scratch, 'code', name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
  return dir;
}

const listed = (path: string): ListedProject => ({ id: basename(path), name: basename(path), path });

/** Deps whose fake bind remembers the folder, and whose scan then lists every bound one. */
function fakeDeps(picked: string | null, found: readonly string[] = []) {
  let projects = found.map(listed);
  const deps = {
    bound: [] as string[],
    scans: 0,
    home: join(scratch, 'home'),
    pickFolder: vi.fn(async () => picked),
    spaces: [] as (string | undefined)[],
    bind: vi.fn(async (folder: string, spaceId?: string) => {
      deps.bound.push(folder);
      deps.spaces.push(spaceId);
    }),
    scan: async (): Promise<void> => {
      deps.scans += 1;
      projects = [...new Set([...found, ...deps.bound])].map(listed);
    },
    scanned: (): ListedProject[] => projects,
  };
  return deps satisfies ProjectDeps;
}

describe('Add a project', () => {
  it('binds the repo the picked folder is in, scans, and names the project the scan lists', async () => {
    const repo = gitRepo('billing');
    const sub = join(repo, 'packages', 'api');
    mkdirSync(sub, { recursive: true });
    const deps = fakeDeps(sub);
    const reply = await addProject(deps);
    expect(deps.pickFolder).toHaveBeenCalledTimes(1);
    expect(deps.bound).toEqual([repo]);
    expect(deps.scans).toBe(1);
    expect(reply).toEqual({ ok: true, project: listed(repo) });
  });

  it('does nothing on Cancel', async () => {
    const deps = fakeDeps(null);
    expect(await addProject(deps)).toEqual({ ok: false, cancelled: true });
    expect(deps.bind).not.toHaveBeenCalled();
    expect(deps.scans).toBe(0);
  });

  it('says plainly why a folder git does not track is refused, and binds nothing', async () => {
    const plain = join(scratch, 'photos');
    mkdirSync(plain);
    const deps = fakeDeps(plain);
    expect(await addProject(deps)).toEqual({
      ok: false,
      error: 'photos is not a project Harbor can connect: it is not tracked by git, or it is gone. Pick the folder you run git in.',
    });
    expect(deps.bind).not.toHaveBeenCalled();
  });

  it('refuses the home folder even when git tracks it', async () => {
    const home = gitRepo('home');
    const deps = { ...fakeDeps(home), home };
    expect(await addProject(deps)).toEqual({
      ok: false,
      error: 'That is your home folder, not a project. Pick the folder of one project.',
    });
    expect(deps.bind).not.toHaveBeenCalled();
  });

  it('passes on what bind said when it stops, and does not scan', async () => {
    const repo = gitRepo('billing');
    const deps = fakeDeps(repo);
    deps.bind.mockRejectedValueOnce(new Error('Harbor could not connect billing: the app did not answer'));
    expect(await addProject(deps)).toEqual({ ok: false, error: 'Harbor could not connect billing: the app did not answer' });
    expect(deps.scans).toBe(0);
  });
});

describe('Connect', () => {
  it('binds a found project by its id, in its own folder, then scans', async () => {
    const repo = gitRepo('shop');
    const deps = fakeDeps(null, [repo]);
    await deps.scan();
    expect(await connectProject('shop', deps)).toEqual({ ok: true, project: listed(repo) });
    expect(deps.bound).toEqual([repo]);
    expect(deps.pickFolder).not.toHaveBeenCalled();
  });

  it('binds into the Space the page named, and refuses anything that is not a Space id', async () => {
    const repo = gitRepo('shop');
    const deps = fakeDeps(null, [repo]);
    await deps.scan();
    expect(await connectProject('shop', deps, 'cmspace_01')).toEqual({ ok: true, project: listed(repo) });
    expect(deps.spaces).toEqual(['cmspace_01']);
    const refused = { ok: false, error: 'That is not a Space Harbor knows. Reload the page and pick the Space again.' };
    expect(await connectProject('shop', deps, '--yes')).toEqual(refused);
    expect(await connectProject('shop', deps, 42)).toEqual(refused);
    expect(await addProject(deps, 'a b')).toEqual(refused);
    expect(deps.bind).toHaveBeenCalledTimes(1);
    expect(deps.pickFolder).not.toHaveBeenCalled();
  });

  it('Bind into a Space needs the Space, and takes a found project or a picked folder', async () => {
    const repo = gitRepo('docs');
    const deps = fakeDeps(repo);
    expect(await bindProject(null, undefined, deps)).toEqual({ ok: false, error: 'Pick the Space to bind this project into.' });
    expect(await bindProject(null, 'cmspace_02', deps)).toEqual({ ok: true, project: listed(repo) });
    expect(deps.pickFolder).toHaveBeenCalledTimes(1);
    expect(await bindProject('docs', 'cmspace_03', deps)).toEqual({ ok: true, project: listed(repo) });
    expect(deps.spaces).toEqual(['cmspace_02', 'cmspace_03']);
  });

  it('refuses an id the last scan did not list, or no id', async () => {
    const deps = fakeDeps(null);
    const refused = {
      ok: false,
      error: 'Harbor could not find this project in its last scan. Scan again, then try once more.',
    };
    expect(await connectProject('nope', deps)).toEqual(refused);
    expect(await connectProject(42, deps)).toEqual(refused);
    expect(deps.bind).not.toHaveBeenCalled();
  });
});

describe('runBind', () => {
  const said =
    (code: number, stderr = ''): RunCli & { calls: unknown[][] } => {
      const calls: unknown[][] = [];
      const run = (async (...args: unknown[]): Promise<CliResult> => {
        calls.push(args);
        return { code, stdout: '', stderr };
      }) as RunCli & { calls: unknown[][] };
      run.calls = calls;
      return run;
    };

  it('runs the unchanged harbor bind in the folder, never asking and sending no rules', async () => {
    const run = said(0);
    await runBind(run, '/u/me/billing');
    expect(run.calls).toEqual([[['bind', '--json', '--no-import-rules'], 120_000, {}, '/u/me/billing']]);
  });

  it('names the Space with --space, which binds into it or moves the repo there', async () => {
    const run = said(0);
    await runBind(run, '/u/me/billing', 'cmspace_01');
    expect(run.calls[0]![0]).toEqual(['bind', '--space', 'cmspace_01', '--json', '--no-import-rules']);
  });

  it('says in plain words what to do when there are several Spaces, or bind stops', async () => {
    const several =
      'harbor: Harbor was not turned on in github.com/me/billing: this workspace has 2 Spaces, and there was no terminal to ask which one this repo belongs to.\n' +
      'Your Spaces: "A", "B".\nRun it again with the right one: harbor bind --space "<Space>"\n';
    await expect(runBind(said(1, several), '/u/me/billing')).rejects.toThrow(
      'Harbor has more than one Space, so it needs to know which one billing belongs to. Open a terminal in billing and run harbor bind to pick it.'
    );
    await expect(runBind(said(1, 'harbor: the app did not answer\n'), '/u/me/billing')).rejects.toThrow(
      'Harbor could not connect billing: the app did not answer'
    );
    await expect(runBind(said(127), '/u/me/billing')).rejects.toThrow(/could not find the harbor command/);
  });
});


describe('finding a project first used today', () => {
  let watcher: SessionsWatcher | null = null;
  afterEach(() => {
    watcher?.close();
    watcher = null;
  });

  const waitFor = async (check: () => boolean, ms = 4000): Promise<void> => {
    const until = Date.now() + ms;
    while (!check() && Date.now() < until) await new Promise((done) => setTimeout(done, 25));
  };

  it('scans when a new Claude Code project folder appears, not for a known repo', async () => {
    const projects = join(scratch, 'claude-projects');
    mkdirSync(join(projects, '-old-project'), { recursive: true });
    const onNew = vi.fn();
    watcher = sessionsWatcher({ claude: projects, codex: join(scratch, 'no-codex') }, onNew, 50);
    watcher.setKnown(['/Users/me/code/shop']);
    // Let the native watch start before the folder appears.
    await new Promise((done) => setTimeout(done, 100));

    mkdirSync(join(projects, '-Users-me-code-shop'));
    await new Promise((done) => setTimeout(done, 400));
    expect(onNew).not.toHaveBeenCalled();

    mkdirSync(join(projects, '-Users-me-code-billing'));
    await waitFor(() => onNew.mock.calls.length > 0);
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it('scans for a new Codex session only when its repo is not listed yet', async () => {
    const codex = join(scratch, 'codex-sessions');
    const day = join(codex, '2026', '12', '07');
    mkdirSync(day, { recursive: true });
    const repoOf = vi.fn(async (file: string) => (file.includes('billing') ? '/code/billing' : '/code/shop'));
    const onNew = vi.fn();
    watcher = sessionsWatcher({ claude: join(scratch, 'no-claude'), codex }, onNew, 50, repoOf);
    watcher.setKnown(['/code/shop']);
    await new Promise((done) => setTimeout(done, 100));

    writeFileSync(join(day, 'rollout-shop.jsonl'), '{}\n');
    await waitFor(() => repoOf.mock.calls.length > 0);
    await new Promise((done) => setTimeout(done, 200));
    expect(onNew).not.toHaveBeenCalled();

    writeFileSync(join(day, 'rollout-billing.jsonl'), '{}\n');
    await waitFor(() => onNew.mock.calls.length > 0);
    expect(onNew).toHaveBeenCalledTimes(1);
  });
});
