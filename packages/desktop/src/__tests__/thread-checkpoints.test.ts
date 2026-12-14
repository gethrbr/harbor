import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import { ThreadCheckpoints, threadKey, type CheckpointTurn, type TurnRecorder } from '../thread-checkpoints.js';

const made: string[] = [];

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-checkpoints-')));
  made.push(dir);
  return dir;
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
}

function repo(files: Record<string, string | Buffer>): string {
  const dir = scratch();
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  return dir;
}

const THREAD = '0b6f1c1e-7d39-4b9e-9f53-0e4a7c2d1a11';

/** What the person's repo looks like to git: branch, index, stash, status. */
function userState(dir: string): string {
  return [
    git(dir, 'rev-parse', 'HEAD'),
    git(dir, 'symbolic-ref', 'HEAD'),
    git(dir, 'ls-files', '-s'),
    git(dir, 'stash', 'list'),
    git(dir, 'branch', '-a'),
    git(dir, 'status', '--porcelain=v1', '-uall'),
  ].join('\n--\n');
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runTurn(
  checkpoints: ThreadCheckpoints,
  dir: string,
  work: () => void,
  text = 'do the thing'
): Promise<TurnRecorder> {
  const turn = await checkpoints.begin({ id: THREAD, cwd: dir, text });
  if (turn === null) throw new Error('no checkpoint');
  work();
  await turn.finish();
  return turn;
}

async function turnsOf(checkpoints: ThreadCheckpoints, dir: string): Promise<CheckpointTurn[]> {
  const reply = await checkpoints.list({ threadId: THREAD, cwd: dir });
  if (!reply.ok) throw new Error(reply.error);
  return reply.turns;
}

describe('the checkpoint channels', () => {
  it('are channels main answers', () => {
    for (const name of ['threadTurns', 'threadTurnDiff', 'threadRevertPreview', 'threadRevert', 'threadUndoRevert'] as const) {
      expect(CHANNELS[name]).toMatch(/^harbor:/);
      expect(mainCapabilities()).toContain(name);
    }
  });
});

describe('a ref-safe thread key', () => {
  it('keeps a plain id and hashes anything else', () => {
    expect(threadKey(THREAD)).toBe(THREAD);
    expect(threadKey('a b:c..d')).toMatch(/^h[0-9a-f]{40}$/);
  });
});

describe('checkpoints around a turn', () => {
  it('records a turn: created, edited, deleted, untracked and binary files, with counts and a diff', async () => {
    const dir = repo({ 'a.txt': 'one\ntwo\n', 'gone.txt': 'bye\n', '.gitignore': 'ignored.log\n', 'img.bin': Buffer.from([0, 1, 2]) });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => {
      writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n');
      unlinkSync(join(dir, 'gone.txt'));
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src', 'new.ts'), 'export {};\n');
      writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 9, 9, 9]));
      writeFileSync(join(dir, 'ignored.log'), 'noise\n');
    });
    const [turn] = await turnsOf(checkpoints, dir);
    expect(turn).toMatchObject({ turn: 1, prompt: 'do the thing', files: 4 });
    expect(turn?.endedAt).not.toBeNull();

    const diff = await checkpoints.turnDiff({ threadId: THREAD, cwd: dir, turn: 1 });
    if (!diff.ok) throw new Error(diff.error);
    const byPath = Object.fromEntries(diff.files.map((file) => [file.path, file]));
    expect(Object.keys(byPath).sort()).toEqual(['a.txt', 'gone.txt', 'img.bin', 'src/new.ts']);
    expect(byPath['a.txt']).toMatchObject({ status: 'modified', additions: 2, deletions: 1 });
    expect(byPath['a.txt']?.patch).toContain('+TWO');
    expect(byPath['gone.txt']?.status).toBe('deleted');
    expect(byPath['src/new.ts']?.status).toBe('added');
    expect(byPath['img.bin']?.skipped).toBe('binary');
  });

  it('a second finish waits for the after checkpoint the first is taking', async () => {
    // Both pages hear a new Codex chat's end (its New chat page, and the chat under
    // Codex's id), and each lists the turn once it has heard.
    const dir = repo({ 'a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    const turn = await checkpoints.begin({ id: THREAD, cwd: dir, text: 'x' });
    if (turn === null) throw new Error('no checkpoint');
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    const first = turn.finish();
    await turn.finish();
    const [listed] = await turnsOf(checkpoints, dir);
    expect(listed).toMatchObject({ turn: 1, files: 1 });
    expect(listed?.endedAt).not.toBeNull();
    await first;
  });

  it('never moves the branch, the index or the stash, and lists in no branch', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
    // A dirty tree before the turn: one change staged, one not, one untracked.
    writeFileSync(join(dir, 'a.txt'), 'staged\n');
    git(dir, 'add', 'a.txt');
    writeFileSync(join(dir, 'b.txt'), 'unstaged\n');
    writeFileSync(join(dir, 'loose.txt'), 'untracked\n');
    const before = userState(dir);
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    const turn = await checkpoints.begin({ id: THREAD, cwd: dir, text: 'x' });
    expect(turn).not.toBeNull();
    await turn?.finish();
    expect(userState(dir)).toBe(before);
    expect(git(dir, 'for-each-ref', '--format=%(refname)')).toContain(`refs/harbor/checkpoints/${THREAD}/1/before`);
    expect(git(dir, 'log', '--oneline').trim().split('\n')).toHaveLength(1);
  });

  it('only counts what the turn changed when the tree was dirty before it', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
    writeFileSync(join(dir, 'b.txt'), 'mine, from before\n');
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'a.txt'), 'agent\n'));
    const diff = await checkpoints.turnDiff({ threadId: THREAD, cwd: dir, turn: 1 });
    if (!diff.ok) throw new Error(diff.error);
    expect(diff.files.map((file) => file.path)).toEqual(['a.txt']);
  });

  it('works in a repo with no commit yet', async () => {
    const dir = scratch();
    git(dir, 'init', '-q', '-b', 'main');
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'first.txt'), 'hi\n'));
    expect((await turnsOf(checkpoints, dir))[0]?.files).toBe(1);
  });

  it('takes no checkpoint outside a git repo, and lists nothing there', async () => {
    const dir = scratch();
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    expect(await checkpoints.begin({ id: THREAD, cwd: dir, text: 'x' })).toBeNull();
    expect(await checkpoints.list({ threadId: THREAD, cwd: dir })).toEqual({ ok: true, turns: [], reverts: [] });
  });

  it('forgets a turn whose send did not start', async () => {
    const dir = repo({ 'a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    const turn = await checkpoints.begin({ id: THREAD, cwd: dir, text: 'x' });
    await turn?.discard();
    expect(await turnsOf(checkpoints, dir)).toEqual([]);
  });

  it('keeps the last turns only', async () => {
    const dir = repo({ 'a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env, keepTurns: 3 });
    for (let at = 1; at <= 5; at += 1) await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'a.txt'), `v${at}\n`), `turn ${at}`);
    expect((await turnsOf(checkpoints, dir)).map((turn) => turn.turn)).toEqual([3, 4, 5]);
  });

  it('moves a new chat to the id its agent names', async () => {
    const dir = repo({ 'a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    const turn = await checkpoints.begin({ id: THREAD, cwd: dir, text: 'x' });
    turn?.see({ runId: 'r', threadId: THREAD, kind: 'session', sessionId: 'codex-own-id' });
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    await turn?.finish();
    expect(await turnsOf(checkpoints, dir)).toEqual([]);
    const moved = await checkpoints.list({ threadId: 'codex-own-id', cwd: dir });
    expect(moved.ok && moved.turns.map((each) => each.files)).toEqual([1]);
  });
});

describe('revert and undo', () => {
  it('puts the files back as they were before the turn, and Undo brings the turn back', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'gone.txt': 'bye\n', 'img.bin': Buffer.from([0, 1, 2]), 'run.sh': '#!/bin/sh\n' });
    // Mine, from before any turn: must survive the revert.
    writeFileSync(join(dir, 'mine.txt'), 'my own untracked\n');
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => {
      writeFileSync(join(dir, 'a.txt'), 'agent\n');
      unlinkSync(join(dir, 'gone.txt'));
      mkdirSync(join(dir, 'deep', 'er'), { recursive: true });
      writeFileSync(join(dir, 'deep', 'er', 'new.txt'), 'new\n');
      writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 7, 7]));
    });
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'a.txt'), 'agent again\n'), 'second');
    git(dir, 'update-index', '--chmod=+x', 'run.sh');
    const index = git(dir, 'ls-files', '-s');
    const after = { a: readFileSync(join(dir, 'a.txt'), 'utf8') };

    const preview = await checkpoints.revertPreview({ threadId: THREAD, cwd: dir, turn: 1 });
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.files.map((file) => file.path).sort()).toEqual(['a.txt', 'deep/er/new.txt', 'gone.txt', 'img.bin']);
    // The preview writes nothing.
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe(after.a);

    const reverted = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 1 });
    if (!reverted.ok) throw new Error(reverted.error);
    expect(reverted.failed).toEqual([]);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(dir, 'gone.txt'), 'utf8')).toBe('bye\n');
    expect([...readFileSync(join(dir, 'img.bin'))]).toEqual([0, 1, 2]);
    expect(existsSync(join(dir, 'deep'))).toBe(false);
    expect(readFileSync(join(dir, 'mine.txt'), 'utf8')).toBe('my own untracked\n');
    // The index is the person's: the revert wrote files, not the index.
    expect(git(dir, 'ls-files', '-s')).toBe(index);
    const listed = await checkpoints.list({ threadId: THREAD, cwd: dir });
    expect(listed.ok && listed.reverts).toEqual([expect.objectContaining({ id: reverted.revertId, turn: 1, files: 4 })]);

    const undone = await checkpoints.undoRevert({ threadId: THREAD, cwd: dir, revertId: reverted.revertId });
    if (!undone.ok) throw new Error(undone.error);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('agent again\n');
    expect(existsSync(join(dir, 'gone.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'deep', 'er', 'new.txt'), 'utf8')).toBe('new\n');
    expect([...readFileSync(join(dir, 'img.bin'))]).toEqual([0, 7, 7]);
    const relisted = await checkpoints.list({ threadId: THREAD, cwd: dir });
    expect(relisted.ok && relisted.reverts).toEqual([]);
  });

  it('reverts a later turn only, leaving the earlier one', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'a.txt'), 'turn one\n'));
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'b.txt'), 'turn two\n'));
    const reverted = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 2 });
    expect(reverted.ok).toBe(true);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('turn one\n');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b\n');
  });

  it('keeps the file mode and a link as they were', async () => {
    const dir = repo({ 'run.sh': '#!/bin/sh\n', 'target.txt': 't\n' });
    execFileSync('chmod', ['+x', join(dir, 'run.sh')]);
    symlinkSync('target.txt', join(dir, 'link'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'mode and link');
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => {
      unlinkSync(join(dir, 'run.sh'));
      writeFileSync(join(dir, 'run.sh'), 'changed\n');
      unlinkSync(join(dir, 'link'));
      writeFileSync(join(dir, 'link'), 'now a file\n');
    });
    const reverted = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 1 });
    expect(reverted.ok && reverted.failed).toEqual([]);
    expect(statSync(join(dir, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(dir, 'link'), 'utf8')).toBe('t\n');
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a path whose folder leads out of the repo', async () => {
    const outside = scratch();
    const dir = repo({ 'sub/a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'sub', 'a.txt'), 'two\n'));
    // The folder is swapped for a link out of the repo after the turn.
    rmSync(join(dir, 'sub'), { recursive: true });
    symlinkSync(outside, join(dir, 'sub'));
    const reverted = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 1 });
    expect(reverted.ok && reverted.failed.map((each) => each.path)).toEqual(['sub/a.txt']);
    expect(existsSync(join(outside, 'a.txt'))).toBe(false);
  });

  it('keeps a revert whose Undo could not write every file back, so Undo can be tried again', async () => {
    const outside = scratch();
    const dir = repo({ 'sub/a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => writeFileSync(join(dir, 'sub', 'a.txt'), 'two\n'));
    const reverted = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 1 });
    if (!reverted.ok) throw new Error(reverted.error);
    // The folder is swapped for a link out of the repo before the Undo.
    rmSync(join(dir, 'sub'), { recursive: true });
    symlinkSync(outside, join(dir, 'sub'));
    const undone = await checkpoints.undoRevert({ threadId: THREAD, cwd: dir, revertId: reverted.revertId });
    expect(undone.ok && undone.failed.map((each) => each.path)).toEqual(['sub/a.txt']);
    const listed = await checkpoints.list({ threadId: THREAD, cwd: dir });
    expect(listed.ok && listed.reverts).toEqual([expect.objectContaining({ id: reverted.revertId })]);

    // With the folder back, the same Undo goes through and the revert is gone.
    unlinkSync(join(dir, 'sub'));
    mkdirSync(join(dir, 'sub'));
    const again = await checkpoints.undoRevert({ threadId: THREAD, cwd: dir, revertId: reverted.revertId });
    expect(again.ok && again.failed).toEqual([]);
    expect(readFileSync(join(dir, 'sub', 'a.txt'), 'utf8')).toBe('two\n');
    const relisted = await checkpoints.list({ threadId: THREAD, cwd: dir });
    expect(relisted.ok && relisted.reverts).toEqual([]);
  });

  it('says plainly when there is nothing to revert, or no such turn', async () => {
    const dir = repo({ 'a.txt': 'one\n' });
    const checkpoints = new ThreadCheckpoints({ env: process.env });
    await runTurn(checkpoints, dir, () => undefined);
    const nothing = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 1 });
    expect(nothing).toEqual({ ok: false, error: expect.stringMatching(/^Nothing to revert/) });
    const missing = await checkpoints.revert({ threadId: THREAD, cwd: dir, turn: 9 });
    expect(missing.ok).toBe(false);
    const bad = await checkpoints.revert({ threadId: '../x', cwd: dir, turn: 1 });
    expect(bad.ok).toBe(false);
    const badUndo = await checkpoints.undoRevert({ threadId: THREAD, cwd: dir, revertId: '../../HEAD' });
    expect(badUndo.ok).toBe(false);
  });
});
