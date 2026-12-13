// "In a new worktree" from a branch the person picks. Real git in scratch repos.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import { createWorktree, worktreeBranches } from '../thread-worktrees.js';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
});

const run = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });

/** main with one commit, `feature` one commit ahead with its own file, and a remote `origin` holding main. */
function repo(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-wt-base-')));
  made.push(parent);
  const dir = join(parent, 'shop');
  mkdirSync(dir);
  run(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'main\n');
  run(dir, 'add', '.');
  run(dir, 'commit', '-q', '-m', 'first');
  run(dir, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(dir, 'feature.txt'), 'feature\n');
  run(dir, 'add', '.');
  run(dir, 'commit', '-q', '-m', 'feature work');
  run(dir, 'checkout', '-q', 'main');
  const remote = join(parent, 'remote.git');
  run(parent, 'init', '-q', '--bare', remote);
  run(dir, 'remote', 'add', 'origin', remote);
  run(dir, 'push', '-q', 'origin', 'main');
  return dir;
}

describe('the branches a worktree can start from', () => {
  it('lists local and remote branches, the current one named, a remote HEAD left out', async () => {
    const dir = repo();
    const reply = await worktreeBranches({ cwd: dir }, gitEnv());
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.current).toBe('main');
    expect(reply.branches).toEqual(
      expect.arrayContaining([
        { name: 'main', remote: false },
        { name: 'feature', remote: false },
        { name: 'origin/main', remote: true },
      ])
    );
    expect(reply.branches.some((branch) => branch.name.endsWith('/HEAD'))).toBe(false);
  });

  it('says so for a folder that is not a repo', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-wt-plain-')));
    made.push(dir);
    expect(await worktreeBranches({ cwd: dir }, gitEnv())).toEqual({ ok: false, error: 'This folder is not a git repo.' });
    expect(await worktreeBranches({ cwd: 'relative' }, gitEnv())).toMatchObject({ ok: false });
  });
});

describe('a worktree from a picked branch', () => {
  it('starts the new harbor/ branch from the picked branch, not the current commit', async () => {
    const dir = repo();
    const reply = await createWorktree({ cwd: dir, prompt: 'Polish the feature', base: 'feature' }, gitEnv(), () => 'aaa111');
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.branch).toBe('harbor/polish-the-feature');
    expect(readFileSync(join(reply.path, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(run(dir, 'rev-parse', 'harbor/polish-the-feature')).toBe(run(dir, 'rev-parse', 'feature'));
    // The repo itself stays on main.
    expect(run(dir, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main');
  });

  it("starts from a remote's branch", async () => {
    const dir = repo();
    const reply = await createWorktree({ cwd: dir, prompt: 'From origin', base: 'origin/main' }, gitEnv(), () => 'bbb222');
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(run(dir, 'rev-parse', reply.branch)).toBe(run(dir, 'rev-parse', 'origin/main'));
  });

  it('with no base, starts from the current commit as before', async () => {
    const dir = repo();
    const reply = await createWorktree({ cwd: dir, prompt: 'Plain', base: null }, gitEnv(), () => 'ccc333');
    expect(reply.ok && run(dir, 'rev-parse', reply.branch)).toBe(run(dir, 'rev-parse', 'main'));
  });

  it('refuses a branch that is not there, an option, or a revision expression', async () => {
    const dir = repo();
    for (const base of ['nope', '--orphan', 'main~1', 'main^', 'HEAD@{1}', 'a..b', 42]) {
      const reply = await createWorktree({ cwd: dir, prompt: 'x', base }, gitEnv(), () => 'ddd444');
      expect(reply, String(base)).toMatchObject({ ok: false });
      if (!reply.ok) expect(reply.error).toMatch(/there is no branch/);
    }
    expect(run(dir, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
  });

  it('has its channel in the bridge, answered by main', () => {
    expect(CHANNELS.worktreeBranches).toBe('harbor:worktree-branches');
    expect(mainCapabilities()).toContain('worktreeBranches');
  });
});
