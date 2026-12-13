/**
 * Where a chat works now (`thread-working.ts`): read on the edited-files pass from
 * synthetic transcripts over git layouts written straight to a temp folder (a main
 * checkout, a worktree of it, a second clone with the same origin, an unrelated repo).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { editedFromCodexLines, editedFromLines } from '../commands/thread.js';
import { branchHints, branchOnDisk, commandDirs, workTracker } from '../commands/thread-working.js';

let root: string;
let main: string;
let tree: string;
let clone: string;
let other: string;

/** A checkout with its own `.git` folder on `branch`, with `origin` when given. */
function checkout(dir: string, branch: string, origin?: string): void {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(dir, '.git', 'config'), origin === undefined ? '[core]\n' : `[core]\n[remote "origin"]\n\turl = ${origin}\n`);
}

/** A worktree of `main` at `dir` on `branch`, as `git worktree add` lays it out. */
function worktree(dir: string, name: string, branch: string): void {
  const own = join(main, '.git', 'worktrees', name);
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'HEAD'), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(own, 'commondir'), '../..\n');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.git'), `gitdir: ${own}\n`);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-working-')));
  main = join(root, 'app');
  tree = join(root, 'app-fix');
  clone = join(root, 'app-clone');
  other = join(root, 'elsewhere');
  checkout(main, 'feat/start', 'git@github.com:acme/app.git');
  worktree(tree, 'app-fix', 'fix/the-bug');
  checkout(clone, 'fix/in-clone', 'https://github.com/acme/app.git');
  checkout(other, 'main', 'git@github.com:acme/other.git');
  mkdirSync(join(main, 'src'), { recursive: true });
  mkdirSync(join(tree, 'src'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

let clock = 0;
/** A Claude Code assistant line with one tool call, a minute after the last. */
function call(name: string, input: Record<string, unknown>, cwd: string = main): string {
  clock += 1;
  const timestamp = new Date(Date.UTC(2026, 11, 12, 20, clock)).toISOString();
  return JSON.stringify({ type: 'assistant', cwd, timestamp, message: { content: [{ type: 'tool_use', id: `t${clock}`, name, input }] } });
}
const bash = (command: string, cwd?: string): string => call('Bash', { command }, cwd);
const edit = (path: string): string => call('Edit', { file_path: path, old_string: 'a', new_string: 'b' });
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 12, 20, minute)).toISOString();

async function workingIn(rows: string[]): Promise<ReturnType<ReturnType<typeof workTracker>['done']>> {
  const work = workTracker();
  await editedFromLines(rows, work);
  return work.done();
}

beforeEach(() => {
  clock = 0;
});

describe('where a Claude Code chat works now', () => {
  it('is null while the work stays in the folder it started in', async () => {
    expect(await workingIn([bash('npm test'), edit(join(main, 'src', 'a.ts')), bash(`cd ${main}/src && ls`)])).toBeNull();
  });

  it('follows `git worktree add` to the new worktree and its branch', async () => {
    const found = await workingIn([bash('npm test'), bash(`git worktree add ${tree} -b fix/the-bug`), bash(`cd ${tree} && npm test`)]);
    expect(found).toEqual({ cwd: tree, branch: 'fix/the-bug', since: at(2), how: 'worktree', kind: 'worktree' });
  });

  it('reads a relative worktree path from the folder the command ran in', async () => {
    const found = await workingIn([bash('git worktree add -b fix/the-bug ../app-fix origin/master')]);
    expect(found?.cwd).toBe(tree);
  });

  it('follows the folder of a leading `cd <dir> &&`, `~` and quotes included', async () => {
    const found = await workingIn([bash('git status'), bash(`cd "${tree}" && git log -3`), bash(`cd ${tree} && git push -u origin fix/the-bug`)]);
    expect(found).toEqual({ cwd: tree, branch: 'fix/the-bug', since: at(2), how: 'cd', kind: 'worktree' });
  });

  it('follows edits made by absolute path in another work tree', async () => {
    const found = await workingIn([edit(join(main, 'src', 'a.ts')), edit(join(tree, 'src', 'a.ts'))]);
    expect(found).toEqual({ cwd: tree, branch: 'fix/the-bug', since: at(2), how: 'edit', kind: 'worktree' });
  });

  it('counts a second clone with the same origin as the same repository', async () => {
    const found = await workingIn([bash(`cd ${clone} && gh pr checks 12 --watch`)]);
    expect(found).toEqual({ cwd: clone, branch: 'fix/in-clone', since: at(1), how: 'cd', kind: 'clone' });
  });

  it('leaves out a `cd` into an unrelated repo', async () => {
    expect(await workingIn([bash(`cd ${other} && git log`)])).toBeNull();
    clock = 0;
    const found = await workingIn([bash(`cd ${tree} && npm test`), bash(`cd ${other} && git log`), edit(join(other, 'x.ts'))]);
    expect(found?.cwd).toBe(tree);
  });

  it('is null again once the work returns to the folder it started in', async () => {
    expect(await workingIn([bash(`cd ${tree} && npm test`), bash(`cd ${main} && git pull`)])).toBeNull();
  });

  it('dates the move from the latest run of signs there', async () => {
    const found = await workingIn([bash(`cd ${tree} && a`), bash(`cd ${main} && b`), edit(join(tree, 'src', 'x.ts')), bash(`cd ${tree} && c`)]);
    expect(found).toEqual({ cwd: tree, branch: 'fix/the-bug', since: at(3), how: 'cd', kind: 'worktree' });
  });

  it('follows the folder Claude Code says a call ran in', async () => {
    const found = await workingIn([bash('ls'), bash('npm test', join(tree, 'src'))]);
    expect(found).toEqual({ cwd: tree, branch: 'fix/the-bug', since: at(2), how: 'cwd', kind: 'worktree' });
  });

  it("ignores a subagent's calls, and a folder that is gone", async () => {
    const side = JSON.stringify({ ...JSON.parse(bash(`cd ${tree} && npm test`)), isSidechain: true });
    expect(await workingIn([bash('ls'), side, bash(`cd ${join(root, 'gone')} && ls`)])).toBeNull();
  });

  it('keeps the branch of a worktree the agent added and then removed, marked gone', async () => {
    const removed = join(root, 'app-todo');
    const found = await workingIn([
      bash(`git worktree add ../app-todo -b fix/todo main`),
      bash(`cd ${removed} && npm test`),
      bash(`cd ${removed} && git push -u origin fix/todo`),
    ]);
    expect(found).toEqual({ cwd: removed, branch: 'fix/todo', since: at(1), how: 'worktree', kind: 'worktree', gone: true });
  });

  it('reads the branch a removed worktree was given by `git switch -c` or a push, newest wins', async () => {
    const removed = join(root, 'app-todo');
    const found = await workingIn([bash(`git worktree add --detach ${removed}`), bash(`cd ${removed} && git switch -c fix/one`), bash(`cd ${removed} && git push -u origin HEAD:fix/two`)]);
    expect(found).toMatchObject({ cwd: removed, branch: 'fix/two', gone: true });
  });

  it('leaves out a removed folder no worktree add of this repo made', async () => {
    const elsewhere = join(root, 'other-todo');
    expect(await workingIn([bash(`git -C ${other} worktree add ${elsewhere} -b x`), bash(`cd ${elsewhere} && ls`)])).toBeNull();
  });

  it('is null once the work is back home after the worktree was removed', async () => {
    const removed = join(root, 'app-todo');
    expect(await workingIn([bash(`git worktree add ${removed} -b fix/todo`), bash(`cd ${removed} && ls`), bash(`cd ${main} && git worktree remove ${removed}`)])).toBeNull();
  });

  it('still lists the edited files the same way', async () => {
    const work = workTracker();
    const edited = await editedFromLines([edit(join(tree, 'src', 'a.ts')), bash('ls')], work);
    expect(edited).toEqual([join(tree, 'src', 'a.ts')]);
  });
});

describe('where a Codex chat works now', () => {
  it("follows a shell call's workdir and its leading cd", async () => {
    const meta = JSON.stringify({ type: 'session_meta', timestamp: at(0), payload: { cwd: main } });
    const exec = (args: Record<string, unknown>, minute: number): string =>
      JSON.stringify({ type: 'response_item', timestamp: at(minute), payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify(args) } });
    const work = workTracker();
    await editedFromCodexLines([meta, exec({ cmd: 'ls', workdir: main }, 1), exec({ cmd: `cd ${tree} && cargo test`, workdir: main }, 2)], work);
    expect(work.done()).toEqual({ cwd: tree, branch: 'fix/the-bug', since: at(2), how: 'cd', kind: 'worktree' });
    const back = workTracker();
    await editedFromCodexLines([meta, exec({ cmd: 'ls', workdir: tree }, 1), exec({ cmd: ['bash', '-lc', 'git status'], workdir: main }, 2)], back);
    expect(back.done()?.cwd).toBe(tree);
  });
});

describe('reading a command and a HEAD', () => {
  it('names the folders a command works in', () => {
    expect(commandDirs('cd ~/x && git log', '/a')).toEqual([{ dir: join(process.env['HOME'] ?? '', 'x'), how: 'cd' }]);
    expect(commandDirs('git -C ../b status', '/a/c')).toEqual([{ dir: '/a/b', how: 'cd' }]);
    expect(commandDirs('cd /r && git worktree add --detach wt HEAD', '/a')).toEqual([
      { dir: '/r', how: 'cd' },
      { dir: '/r/wt', how: 'worktree' },
    ]);
    expect(commandDirs('echo cd /nowhere', '/a')).toEqual([]);
  });

  it('names the branches a command makes, checks out in a worktree, or pushes', () => {
    expect(branchHints('git worktree add -b feat/x ../wt main', '/r/app')).toEqual([{ dir: '/r/wt', branch: 'feat/x' }]);
    expect(branchHints('git worktree add ../wt feat/y', '/r/app')).toEqual([{ dir: '/r/wt', branch: 'feat/y' }]);
    expect(branchHints('git worktree add ../wt', '/r/app')).toEqual([{ dir: '/r/wt', branch: 'wt' }]);
    expect(branchHints('git worktree add ../wt origin/main', '/r/app')).toEqual([]);
    expect(branchHints('cd /r/wt && git checkout -b fix/z && git push -u origin fix/z', '/r/app')).toEqual([
      { dir: '/r/wt', branch: 'fix/z' },
      { dir: '/r/wt', branch: 'fix/z' },
    ]);
    expect(branchHints('git -C /r/wt switch -c fix/q', '/r/app')).toEqual([{ dir: '/r/wt', branch: 'fix/q' }]);
    expect(branchHints('git push origin fix/z', '/r/app')).toEqual([]);
  });

  it('reads the branch off HEAD, and null on a detached one', () => {
    expect(branchOnDisk(tree)).toBe('fix/the-bug');
    writeFileSync(join(main, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
    expect(branchOnDisk(main)).toBeNull();
  });
});
