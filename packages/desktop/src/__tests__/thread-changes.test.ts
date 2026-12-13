import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import {
  addedFilePatch,
  CHANGES_LIMITS,
  parseRawNumstat,
  patchPath,
  readThreadChanges,
  splitPatches,
  type ChangedFile,
  type ThreadChangesReply,
} from '../thread-changes.js';

const made: string[] = [];

/** A scratch folder, removed after each test. */
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-changes-')));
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

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'ignore' });
}

/** A repo with one commit holding these files, on `main`. */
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

function repoReply(reply: ThreadChangesReply): Extract<ThreadChangesReply, { state: 'repo' }> {
  if (!reply.ok || reply.state !== 'repo') throw new Error(`not a repo reply: ${JSON.stringify(reply)}`);
  return reply;
}

function byPath(files: ChangedFile[], path: string): ChangedFile {
  const found = files.find((file) => file.path === path);
  if (!found) throw new Error(`no ${path} in ${files.map((file) => file.path).join(', ')}`);
  return found;
}

const lines = (count: number, word = 'line'): string =>
  Array.from({ length: count }, (_, at) => `${word} ${at + 1}`).join('\n') + '\n';

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the Changes channel', () => {
  it('is a channel main answers', () => {
    expect(CHANNELS.threadChanges).toBe('harbor:thread-changes');
    expect(mainCapabilities()).toContain('threadChanges');
  });
});

describe('reading what changed in a folder', () => {
  it('lists modified, added, deleted and renamed files with their counts and patches', async () => {
    const dir = repo({
      'src/app.ts': lines(5),
      'gone.txt': 'bye\n',
      'old-name.md': lines(20, 'keep'),
    });
    writeFileSync(join(dir, 'src/app.ts'), lines(5).replace('line 3\n', 'line three\nline 3b\n'));
    writeFileSync(join(dir, 'staged.ts'), 'export const x = 1;\n');
    git(dir, 'add', 'staged.ts');
    rmSync(join(dir, 'gone.txt'));
    git(dir, 'mv', 'old-name.md', 'new-name.md');

    const reply = repoReply(await readThreadChanges(dir, GIT_ENV));
    expect(reply.root).toBe(dir);
    expect(reply.branch).toBe('main');
    expect(reply.base?.ref).toBe('main');
    expect(reply.truncated).toBe(false);

    const modified = byPath(reply.files, 'src/app.ts');
    expect(modified).toMatchObject({ status: 'modified', additions: 2, deletions: 1, untracked: false, skipped: null });
    expect(modified.patch).toMatch(/^diff --git a\/src\/app\.ts b\/src\/app\.ts\n/);
    expect(modified.patch).toContain('-line 3\n+line three\n+line 3b\n');

    expect(byPath(reply.files, 'staged.ts')).toMatchObject({ status: 'added', additions: 1, deletions: 0 });
    expect(byPath(reply.files, 'gone.txt')).toMatchObject({ status: 'deleted', additions: 0, deletions: 1 });
    const renamed = byPath(reply.files, 'new-name.md');
    expect(renamed).toMatchObject({ status: 'renamed', oldPath: 'old-name.md', additions: 0, deletions: 0 });
    expect(renamed.patch).toContain('rename from old-name.md');
  });

  it('shows untracked files as added, and skips binaries and ignored files', async () => {
    const dir = repo({ '.gitignore': 'build/\n', 'README.md': 'hi\n' });
    writeFileSync(join(dir, 'notes.txt'), 'one\ntwo');
    writeFileSync(join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    mkdirSync(join(dir, 'build'));
    writeFileSync(join(dir, 'build', 'out.js'), 'ignored\n');

    const reply = repoReply(await readThreadChanges(dir, GIT_ENV));
    expect(reply.files.map((file) => file.path).sort()).toEqual(['logo.png', 'notes.txt']);
    const notes = byPath(reply.files, 'notes.txt');
    expect(notes).toMatchObject({ status: 'added', untracked: true, additions: 2, skipped: null });
    expect(notes.patch).toContain('@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n');
    expect(byPath(reply.files, 'logo.png')).toMatchObject({ status: 'added', untracked: true, patch: null, skipped: 'binary' });
  });

  it('marks a changed tracked binary as binary, with no patch', async () => {
    const dir = repo({ 'icon.bin': Buffer.from([0, 1, 2, 3]) });
    writeFileSync(join(dir, 'icon.bin'), Buffer.from([0, 9, 9, 9, 9]));
    const reply = repoReply(await readThreadChanges(dir, GIT_ENV));
    expect(byPath(reply.files, 'icon.bin')).toMatchObject({ status: 'modified', patch: null, skipped: 'binary', additions: 0 });
  });

  it('caps the patches: cuts the file the cap falls in at a line, and leaves out the rest', async () => {
    const dir = repo({ 'a.txt': '', 'b.txt': '', 'c.txt': '' });
    writeFileSync(join(dir, 'a.txt'), lines(200));
    writeFileSync(join(dir, 'b.txt'), lines(2000));
    writeFileSync(join(dir, 'c.txt'), lines(200));
    const limits = { ...CHANGES_LIMITS, patchBytes: 8 * 1024 };

    const reply = repoReply(await readThreadChanges(dir, GIT_ENV, limits));
    expect(reply.truncated).toBe(true);
    const total = reply.files.reduce((sum, file) => sum + Buffer.byteLength(file.patch ?? ''), 0);
    expect(total).toBeLessThanOrEqual(limits.patchBytes);
    expect(byPath(reply.files, 'a.txt')).toMatchObject({ cut: false, additions: 200 });
    const cut = byPath(reply.files, 'b.txt');
    expect(cut.cut).toBe(true);
    expect(cut.additions).toBe(2000);
    expect(cut.patch?.endsWith('\n')).toBe(true);
    expect(byPath(reply.files, 'c.txt')).toMatchObject({ patch: null, skipped: 'limit', additions: 200 });
  });

  it("gives the chat's own files the cap first: a big folder never leaves them out", async () => {
    // The bug: the whole folder's changes (46 files) filled the 200 KB before the one file
    // this chat changed, so "This chat" listed it with "Left out" and no diff.
    const dir = repo({ 'a.txt': '', 'b.txt': '', 'src/zz-mine.ts': '' });
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'a.txt'), lines(2000));
    writeFileSync(join(dir, 'b.txt'), lines(2000));
    writeFileSync(join(dir, 'src/zz-mine.ts'), lines(69));
    writeFileSync(join(dir, 'zz-new.ts'), lines(10));
    const limits = { ...CHANGES_LIMITS, patchBytes: 8 * 1024 };

    const before = repoReply(await readThreadChanges(dir, GIT_ENV, limits));
    expect(byPath(before.files, 'src/zz-mine.ts')).toMatchObject({ patch: null, skipped: 'limit' });

    // One path absolute, one from a subfolder the chat ran in, one outside the repo (ignored).
    const reply = repoReply(
      await readThreadChanges(join(dir, 'sub'), GIT_ENV, limits, [join(dir, 'src/zz-mine.ts'), '../zz-new.ts', '/etc/hosts'])
    );
    const mine = byPath(reply.files, 'src/zz-mine.ts');
    expect(mine).toMatchObject({ skipped: null, cut: false, additions: 69 });
    expect(mine.patch).toContain('+line 69');
    expect(byPath(reply.files, 'zz-new.ts')).toMatchObject({ skipped: null, cut: false, untracked: true });
    // The list keeps git's order, and the cap still holds for everything together.
    expect(reply.files.map((file) => file.path)).toEqual(before.files.map((file) => file.path));
    const total = reply.files.reduce((sum, file) => sum + Buffer.byteLength(file.patch ?? ''), 0);
    expect(total).toBeLessThanOrEqual(limits.patchBytes);
    expect(reply.truncated).toBe(true);
  });

  it('names the file of a one-file patch from its header', () => {
    expect(patchPath('diff --git a/x y.ts b/x y.ts\nindex 1..2 100644\n--- a/x y.ts\n+++ b/x y.ts\n@@ -1 +1 @@\n')).toBe('x y.ts');
    expect(patchPath('diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n')).toBe('gone.ts');
    expect(patchPath('diff --git a/old.md b/new.md\nsimilarity index 100%\nrename from old.md\nrename to new.md\n')).toBe('new.md');
  });

  it('lists a too-big untracked file with no patch', async () => {
    const dir = repo({ 'keep.txt': 'x\n' });
    writeFileSync(join(dir, 'huge.log'), lines(500));
    const reply = repoReply(await readThreadChanges(dir, GIT_ENV, { ...CHANGES_LIMITS, untrackedBytes: 1024 }));
    expect(byPath(reply.files, 'huge.log')).toMatchObject({ untracked: true, patch: null, skipped: 'large' });
  });

  it('answers an empty list for a clean repo, and reads from a subfolder at the top', async () => {
    const dir = repo({ 'src/deep/file.ts': 'x\n' });
    const reply = repoReply(await readThreadChanges(join(dir, 'src', 'deep'), GIT_ENV));
    expect(reply.root).toBe(dir);
    expect(reply.files).toEqual([]);
  });

  it('reads a repo with no commit yet against the empty tree', async () => {
    const dir = scratch();
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'first.ts'), 'a\n');
    git(dir, 'add', 'first.ts');
    writeFileSync(join(dir, 'loose.ts'), 'b\n');
    const reply = repoReply(await readThreadChanges(dir, GIT_ENV));
    expect(reply.base).toBeNull();
    expect(reply.files.map((file) => [file.path, file.status, file.untracked])).toEqual([
      ['first.ts', 'added', false],
      ['loose.ts', 'added', true],
    ]);
  });

  it('says plainly when the folder is not a git repo', async () => {
    const dir = scratch();
    expect(await readThreadChanges(dir, { ...GIT_ENV, GIT_CEILING_DIRECTORIES: dir })).toEqual({ ok: true, state: 'not-a-repo' });
  });

  it('refuses a folder that is not a full path, or is gone', async () => {
    for (const cwd of ['relative/path', '', 42, null, '/no/such/folder/anywhere']) {
      const reply = await readThreadChanges(cwd, GIT_ENV);
      expect(reply.ok).toBe(false);
    }
  });

  it('never writes to the repo', async () => {
    const dir = repo({ 'a.txt': 'one\n' });
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    const status = (): string => execFileSync('git', ['status', '--porcelain'], { cwd: dir, env: GIT_ENV }).toString();
    const before = status();
    await readThreadChanges(dir, GIT_ENV);
    expect(status()).toBe(before);
  });
});

describe('the parsers', () => {
  it('pairs raw records with their counts, renames included', () => {
    const text = [
      ':100644 100644 aaa bbb M', 'src/a.ts',
      ':100644 100644 ccc ddd R087', 'old.ts', 'new.ts',
      ':000000 100644 000 eee A', 'img.png',
      '3\t1\tsrc/a.ts',
      '2\t2\t', 'old.ts', 'new.ts',
      '-\t-\timg.png',
      '',
    ].join('\0');
    expect(parseRawNumstat(text)).toEqual([
      { status: 'modified', path: 'src/a.ts', oldPath: null, additions: 3, deletions: 1, binary: false },
      { status: 'renamed', path: 'new.ts', oldPath: 'old.ts', additions: 2, deletions: 2, binary: false },
      { status: 'added', path: 'img.png', oldPath: null, additions: 0, deletions: 0, binary: true },
    ]);
  });

  it('splits a diff into one patch per file', () => {
    const one = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+diff --git not a header\n';
    const two = 'diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-b\n+c\n';
    expect(splitPatches(one + two)).toEqual([one, two]);
    expect(splitPatches('')).toEqual([]);
  });

  it('writes an empty untracked file as a header with no hunk', () => {
    expect(addedFilePatch('e.txt', '')).toEqual({
      patch: 'diff --git a/e.txt b/e.txt\nnew file mode 100644\n--- /dev/null\n+++ b/e.txt\n',
      additions: 0,
    });
  });
});
