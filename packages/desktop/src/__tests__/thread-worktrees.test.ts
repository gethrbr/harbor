// A chat in its own worktree. Scratch repos in the temp folder only, with a scratch
// HOME (`_isolate-home.ts`) and no system git config.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import { branchSlug, createWorktree, removeWorktree, worktreePlace } from '../thread-worktrees.js';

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

/** A repo with one commit, in its own scratch parent (where `.harbor-worktrees` lands). */
function repo(commit = true): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-worktrees-')));
  made.push(parent);
  const dir = join(parent, 'shop');
  mkdirSync(join(dir, 'web'), { recursive: true });
  run(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  writeFileSync(join(dir, 'web', 'app.ts'), 'x\n');
  if (commit) {
    run(dir, 'add', '.');
    run(dir, 'commit', '-q', '-m', 'first');
  }
  return dir;
}

describe('branch names and places', () => {
  it('makes a short slug from the first prompt', () => {
    expect(branchSlug('Fix the cart total when a coupon is applied')).toBe('fix-the-cart-total-when-a-coupon-is');
    expect(branchSlug('  Café: résumé!! ')).toBe('cafe-resume');
    expect(branchSlug('???')).toBe('chat');
    expect(branchSlug('x'.repeat(80))).toHaveLength(40);
  });

  it('puts the worktree beside the repo, never inside it', () => {
    expect(worktreePlace('/code/shop', 'a1b2c3')).toBe('/code/.harbor-worktrees/shop-a1b2c3');
  });
});

describe('createWorktree', () => {
  it('adds a worktree on a new branch from HEAD, beside the repo', async () => {
    const dir = repo();
    const reply = await createWorktree({ cwd: dir, prompt: 'Add a dark mode' }, gitEnv(), () => 'abc123');
    expect(reply).toMatchObject({ ok: true, branch: 'harbor/add-a-dark-mode' });
    if (!reply.ok) throw new Error(reply.error);
    expect(reply.path).toBe(join(dir, '..', '.harbor-worktrees', 'shop-abc123'));
    expect(run(reply.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('harbor/add-a-dark-mode');
    expect(run(reply.path, 'rev-parse', 'HEAD')).toBe(run(dir, 'rev-parse', 'HEAD'));
    // The repo itself is untouched: still on main, nothing new in its status.
    expect(run(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    expect(run(dir, 'status', '--porcelain')).toBe('');
  });

  it('keeps the subfolder the chat was pointed at', async () => {
    const dir = repo();
    const reply = await createWorktree({ cwd: join(dir, 'web'), prompt: 'tidy' }, gitEnv(), () => 'sub001');
    if (!reply.ok) throw new Error(reply.error);
    expect(reply.path).toBe(join(dir, '..', '.harbor-worktrees', 'shop-sub001', 'web'));
  });

  it('picks the next free branch name', async () => {
    const dir = repo();
    run(dir, 'branch', 'harbor/tidy');
    const reply = await createWorktree({ cwd: dir, prompt: 'tidy' }, gitEnv(), () => 'two002');
    expect(reply).toMatchObject({ ok: true, branch: 'harbor/tidy-2' });
  });

  it('refuses a folder that is not a repo, a repo with no commit, and a bad request', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-worktrees-plain-')));
    made.push(plain);
    expect(await createWorktree({ cwd: plain, prompt: 'x' }, gitEnv())).toMatchObject({ ok: false, error: expect.stringContaining('not a git repo') });
    expect(await createWorktree({ cwd: repo(false), prompt: 'x' }, gitEnv())).toMatchObject({ ok: false, error: expect.stringContaining('no commit') });
    expect(await createWorktree({ cwd: 'relative', prompt: 'x' }, gitEnv())).toMatchObject({ ok: false });
    expect(await createWorktree(null, gitEnv())).toMatchObject({ ok: false });
  });
});

describe('removeWorktree', () => {
  it('removes a clean worktree and keeps its branch', async () => {
    const dir = repo();
    const wt = await createWorktree({ cwd: dir, prompt: 'keep me' }, gitEnv(), () => 'cln001');
    if (!wt.ok) throw new Error(wt.error);
    expect(await removeWorktree({ path: wt.path }, gitEnv())).toEqual({ ok: true, branch: 'harbor/keep-me' });
    expect(existsSync(wt.path)).toBe(false);
    expect(run(dir, 'branch', '--list', 'harbor/keep-me').trim()).toBe('harbor/keep-me');
  });

  it('refuses a worktree with changes until confirmed, then removes it, branch kept', async () => {
    const dir = repo();
    const wt = await createWorktree({ cwd: dir, prompt: 'dirty' }, gitEnv(), () => 'drt001');
    if (!wt.ok) throw new Error(wt.error);
    writeFileSync(join(wt.path, 'README.md'), 'changed\n');
    writeFileSync(join(wt.path, 'new.txt'), 'new\n');
    expect(await removeWorktree({ path: wt.path }, gitEnv())).toMatchObject({ ok: false, dirty: true, files: 2 });
    expect(existsSync(wt.path)).toBe(true);
    expect(await removeWorktree({ path: wt.path, force: true }, gitEnv())).toMatchObject({ ok: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(run(dir, 'branch', '--list', 'harbor/dirty').trim()).toBe('harbor/dirty');
  });

  it('never removes the main repo or a worktree Harbor did not make', async () => {
    const dir = repo();
    expect(await removeWorktree({ path: dir, force: true }, gitEnv())).toMatchObject({ ok: false });
    const other = join(dir, '..', 'elsewhere');
    run(dir, 'worktree', 'add', '-q', '-b', 'mine', other);
    expect(await removeWorktree({ path: other, force: true }, gitEnv())).toMatchObject({ ok: false, error: expect.stringContaining('only removes') });
    expect(existsSync(other)).toBe(true);
    expect(await removeWorktree({ path: 'relative' }, gitEnv())).toMatchObject({ ok: false });
  });

  it('refuses a repo of its own placed in the worktrees folder', async () => {
    const dir = repo();
    const fake = join(dir, '..', '.harbor-worktrees', 'shop-fake');
    mkdirSync(fake, { recursive: true });
    run(fake, 'init', '-q');
    expect(await removeWorktree({ path: fake, force: true }, gitEnv())).toMatchObject({ ok: false, error: expect.stringContaining('repo of its own') });
    expect(existsSync(fake)).toBe(true);
  });
});

describe('bridge', () => {
  it('has the two calls, answered by main', () => {
    expect(CHANNELS.createWorktree).toBe('harbor:create-worktree');
    expect(CHANNELS.removeWorktree).toBe('harbor:remove-worktree');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['createWorktree', 'removeWorktree']));
  });
});
