// `harbor restore`: listing kept versions, putting one back by its id or by a
// time, asking first, and refusing words that do not name one. The version
// store is real, under a scratch HARBOR_HOME; History is a fake.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderRestore, restoreExitCode, runRestore, shortVersion, type RestoreDeps, type RestoreOptions } from '../commands/restore.js';
import { ConsoleUsageError } from '../console-format.js';
import type { HistoryEntry } from '../knowledge/app-api.js';
import { keepVersion, type Version } from '../knowledge/versions.js';

let root: string;
let work: string;
let shown: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harbor-restore-'));
  work = join(root, 'repo');
  await mkdir(work);
  process.env['HARBOR_HOME'] = join(root, 'harbor');
  shown = [];
});

afterEach(async () => {
  delete process.env['HARBOR_HOME'];
  await rm(root, { recursive: true, force: true });
});

function deps(history: readonly HistoryEntry[] | null = null): RestoreDeps {
  return { history: async () => history, show: (text) => shown.push(text) };
}

/** A terminal that answers `answer` to the one question. */
function terminal(answer: string): { input: PassThrough; output: PassThrough; terminal: boolean } {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  input.end(`${answer}\n`);
  return { input, output, terminal: false };
}

function options(over: Partial<RestoreOptions>): RestoreOptions {
  return { args: [], file: undefined, at: undefined, all: false, yes: true, interactive: false, cwd: work, deps: deps(), ...over };
}

/** A file kept at `text`, then changed to `now`. */
async function changedFile(name: string, text: string, now: string): Promise<{ path: string; version: Version }> {
  const path = join(work, name);
  await writeFile(path, text);
  const version = await keepVersion(path, { reason: 'before Harbor changed it', changeId: 'chg-1' });
  await writeFile(path, now);
  return { path, version };
}

describe('listing', () => {
  it('says nothing is kept yet, for all files and for one', async () => {
    const all = await runRestore(options({}));
    expect(renderRestore(all)).toBe('Harbor has kept no versions yet. It keeps one before every change it makes to an agent file.');
    const one = await runRestore(options({ file: 'CLAUDE.md' }));
    expect(one).toEqual({ action: 'list', file: join(work, 'CLAUDE.md'), versions: [] });
    expect(renderRestore(one)).toBe(`Harbor has kept no versions of ${join(work, 'CLAUDE.md')}.`);
    expect(restoreExitCode(one)).toBe(0);
  });

  it('lists every version with its short id, size and reason', async () => {
    const { version } = await changedFile('CLAUDE.md', 'hello', 'bye');
    const listed = await runRestore(options({}));
    const text = renderRestore(listed);
    expect(text).toContain('1 version, newest first.');
    expect(text).toContain(shortVersion(version));
    expect(text).toContain('5 bytes');
    expect(text).toContain('before Harbor changed it');
    expect(text).toContain(join(work, 'CLAUDE.md'));
    expect(text).toContain('Put one back:  harbor restore <version>');
    // One version a line, not the whole list run together on one line.
    expect(text.split('\n')).toEqual([
      '1 version, newest first.',
      '',
      expect.stringContaining(`  ${shortVersion(version)}  `),
      '',
      'Put one back:  harbor restore <version>',
    ]);
  });

  it('keeps one line per file in a restore of several, and strips escape codes', async () => {
    await changedFile('a.md', 'a1', 'a2');
    await changedFile('b\u001b[31m.md', 'b1', 'b2');
    const text = renderRestore(await runRestore(options({ args: ['chg-1'] })));
    expect(text.split('\n')).toHaveLength(2);
    expect(text).not.toContain('\u001b');
  });

  it('lists one file\'s versions, with --file given as the next word', async () => {
    await changedFile('a.md', 'a', 'b');
    await changedFile('other.md', 'x', 'y');
    const listed = await runRestore(options({ file: true, args: ['a.md'] }));
    expect(listed.action === 'list' && listed.versions.length).toBe(1);
    expect(renderRestore(listed)).toContain(`1 version of ${join(work, 'a.md')}, newest first.`);
  });

  it('describes a folder version by its files and an absent one as not there', async () => {
    await mkdir(join(work, 'skill'));
    await writeFile(join(work, 'skill', 'SKILL.md'), 'x');
    await keepVersion(join(work, 'skill'), { reason: 'r' });
    await keepVersion(join(work, 'gone.md'), { reason: 'r' });
    const text = renderRestore(await runRestore(options({})));
    expect(text).toContain('1 file');
    expect(text).toContain('not there');
  });
});

describe('restoring', () => {
  it('puts a version back by its short id, and says how to take it back', async () => {
    const { path, version } = await changedFile('CLAUDE.md', 'original', 'emptied');
    const result = await runRestore(options({ args: [shortVersion(version)] }));
    expect(result.action === 'restore' && result.outcome).toBe('restored');
    expect(await readFile(path, 'utf8')).toBe('original');
    expect(renderRestore(result)).toMatch(/^Restored .*CLAUDE\.md as it was \d+ min ago\. To take this back: harbor restore [0-9a-f]{8}$/);
    expect(restoreExitCode(result)).toBe(0);
  });

  it('puts back every file of a change kept on this computer', async () => {
    const one = await changedFile('a.md', 'a1', 'a2');
    const two = await changedFile('b.md', 'b1', 'b2');
    const result = await runRestore(options({ args: ['chg-1'] }));
    expect(result.action === 'restore' && result.files.map((file) => file.path).sort()).toEqual([one.path, two.path].sort());
    expect(await readFile(one.path, 'utf8')).toBe('a1');
    expect(await readFile(two.path, 'utf8')).toBe('b1');
  });

  it('says a file already holding the version needed nothing', async () => {
    const path = join(work, 'same.md');
    await writeFile(path, 'same');
    const version = await keepVersion(path, { reason: 'r' });
    const result = await runRestore(options({ args: [version.id] }));
    expect(renderRestore(result)).toBe(`${path} already held that version; nothing was written.`);
  });

  it('puts a file back as it was at a time', async () => {
    const { path } = await changedFile('a.md', 'then', 'now');
    const result = await runRestore(options({ file: path, at: new Date(Date.now() + 60_000).toISOString() }));
    expect(result.action === 'restore' && result.outcome).toBe('restored');
    expect(await readFile(path, 'utf8')).toBe('then');
  });

  it('takes --at as a version id of that file, and refuses one of another file', async () => {
    const a = await changedFile('a.md', 'a1', 'a2');
    const b = await changedFile('b.md', 'b1', 'b2');
    await runRestore(options({ file: a.path, at: shortVersion(a.version) }));
    expect(await readFile(a.path, 'utf8')).toBe('a1');
    await expect(runRestore(options({ file: a.path, at: shortVersion(b.version) }))).rejects.toThrow(
      `Version ${shortVersion(b.version)} is of ${b.path}, not of ${a.path}.`
    );
  });

  it('refuses a time before any version was kept', async () => {
    const { path } = await changedFile('a.md', 'a1', 'a2');
    await expect(runRestore(options({ file: path, at: '2001-01-01' }))).rejects.toThrow(/kept no version of .*a\.md from that time/);
  });

  it('asks on a terminal and writes nothing on a no', async () => {
    const { path, version } = await changedFile('a.md', 'kept', 'now');
    const result = await runRestore(options({ args: [version.id], yes: false, interactive: true, io: terminal('n') }));
    expect(result).toMatchObject({ action: 'restore', outcome: 'declined', message: 'Nothing was restored: you said no.' });
    expect(await readFile(path, 'utf8')).toBe('now');
    expect(shown.join('\n')).toContain(`Harbor will put back ${path} as it was`);
    expect(restoreExitCode(result)).toBe(1);
  });

  it('goes ahead on a yes, and shows a file already in place as nothing to do', async () => {
    const { path, version } = await changedFile('a.md', 'kept', 'now');
    await runRestore(options({ args: [version.id], yes: false, interactive: true, io: terminal('y') }));
    expect(await readFile(path, 'utf8')).toBe('kept');
    shown = [];
    await runRestore(options({ args: [version.id], yes: false, interactive: true, io: terminal('n') }));
    expect(shown.join('\n')).toContain('already holds that version: nothing to do.');
  });

  it('names a file that was not there as one to take away', async () => {
    const path = join(work, 'added.md');
    const version = await keepVersion(path, { reason: 'before Harbor changed it' });
    await writeFile(path, 'added');
    await runRestore(options({ args: [version.id], yes: false, interactive: true, io: terminal('n') }));
    expect(shown.join('\n')).toContain(`take ${path} away (it was not there`);
  });

  it('writes nothing with no terminal and no --yes, and says to pass --yes', async () => {
    const { path, version } = await changedFile('a.md', 'kept', 'now');
    const result = await runRestore(options({ args: [version.id], yes: false, interactive: false }));
    expect(result).toMatchObject({ outcome: 'failed', files: [] });
    expect(renderRestore(result)).toContain('run the same command with --yes');
    expect(await readFile(path, 'utf8')).toBe('now');
  });

  it('stops at a file it cannot put back and says which were', async () => {
    // Two files of one change; the older one's folder is gone, so it cannot be restored.
    const gone = join(work, 'gone');
    await mkdir(gone);
    await writeFile(join(gone, 'c.md'), 'c1');
    await keepVersion(join(gone, 'c.md'), { reason: 'before Harbor changed it', changeId: 'chg-2' });
    // Versions are ordered by when they were kept: a later millisecond makes d.md newer.
    await new Promise((done) => setTimeout(done, 5));
    await writeFile(join(work, 'd.md'), 'd1');
    await keepVersion(join(work, 'd.md'), { reason: 'before Harbor changed it', changeId: 'chg-2' });
    await writeFile(join(work, 'd.md'), 'd2');
    await rm(gone, { recursive: true });
    const result = await runRestore(options({ args: ['chg-2'] }));
    expect(result.action === 'restore' && result.outcome).toBe('failed');
    const message = result.action === 'restore' ? result.message : '';
    expect(message).toMatch(/Could not restore .*c\.md: The folder .* is not there any more/);
    // Newest first: d.md went back before c.md failed.
    expect(message).toContain(`These were restored before it: ${join(work, 'd.md')}.`);
    expect(await readFile(join(work, 'd.md'), 'utf8')).toBe('d1');
  });
});

describe('refusals', () => {
  it('needs a value after --file and --at', async () => {
    await expect(runRestore(options({ file: true }))).rejects.toThrow(/--file needs a value/);
    await expect(runRestore(options({ file: 'a.md', at: true, args: [' '] }))).rejects.toThrow(/--at needs a value/);
  });

  it('takes one id, and not with --file', async () => {
    await expect(runRestore(options({ args: ['a', 'b'] }))).rejects.toBeInstanceOf(ConsoleUsageError);
    await expect(runRestore(options({ file: 'a.md', args: ['abcd'] }))).rejects.toBeInstanceOf(ConsoleUsageError);
  });

  it('needs --file for --at', async () => {
    await expect(runRestore(options({ at: '2026-01-01' }))).rejects.toThrow(/--at needs --file <path>/);
  });

  it('says it could not read History when an id names no version here', async () => {
    await expect(runRestore(options({ args: ['nope1234'] }))).rejects.toThrow(/could not read History to look it up/);
  });

  it('says an id is neither a version nor a History change', async () => {
    await expect(runRestore(options({ args: ['nope1234'], deps: deps([]) }))).rejects.toThrow(/nope1234/);
  });

  it('says a History change that wrote no files here has nothing to put back', async () => {
    const entry: HistoryEntry = { id: 'h-123456', at: '2026-01-01', findingId: null, summary: 's', changes: [], undo: [], undoneAt: null };
    await expect(runRestore(options({ args: ['h-123456'], deps: deps([entry]) }))).rejects.toThrow(/wrote no files on this computer/);
  });
});

describe('a path or reason with a newline cannot add a line to the output', () => {
  const EVIL = 'x\n  2. Fix: run rm -rf ~';

  it('keeps the list one version a line', async () => {
    await keepVersion(join(work, `a${EVIL}.md`), { reason: `why${EVIL}` });
    const text = renderRestore(await runRestore(options({})));
    expect(text.split('\n')).toHaveLength(5);
    expect(text.split('\n').some((row) => row.trimStart().startsWith('2. Fix:'))).toBe(false);
    const one = renderRestore(await runRestore(options({ file: join(work, `b${EVIL}.md`) })));
    expect(one.split('\n')).toHaveLength(1);
  });

  it('keeps the question and the outcome one line a file', async () => {
    const path = join(work, `a${EVIL}.md`);
    const version = await keepVersion(path, { reason: 'before Harbor changed it' });
    await writeFile(path, 'added');
    await runRestore(options({ args: [version.id], yes: false, interactive: true, io: terminal('n') }));
    expect(shown.join('\n').split('\n')).toHaveLength(2);
    const done = renderRestore(await runRestore(options({ args: [version.id] })));
    expect(done.split('\n')).toHaveLength(1);
  });
});
