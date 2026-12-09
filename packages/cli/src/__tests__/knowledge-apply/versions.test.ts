// The versions Harbor keeps before every change to an agent's file, and
// putting one back. Every test runs in a scratch folder with its own
// HARBOR_HOME, read at call time: the real home is never touched.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFileChanges, readRecords, recordsFor, undoRecord, wipeReason } from '../../knowledge/apply/apply.js';
import type { Change } from '../../knowledge/apply/changes.js';
import {
  keepVersion,
  listVersions,
  pruneVersions,
  restoreVersion,
  versionKey,
  versionsDir,
  versionsForChange,
  type Version,
} from '../../knowledge/versions.js';
import { renderRestore, runRestore, type RestoreDeps } from '../../commands/restore.js';

let scratch: string;
let repo: string;
let home: string;

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' });

const yes = async (): Promise<boolean> => true;

const RULES = '# Rules\n\n- Use npm.\n- Never push to main.\n- Run the tests before a commit.\n';

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-versions-')));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
  repo = join(scratch, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(join(repo, 'CLAUDE.md'), RULES);
  git('add', '.');
  git('commit', '-q', '-m', 'rules');
});

afterEach(() => {
  delete process.env['HARBOR_HOME'];
  delete process.env['HARBOR_VERSIONS_KEEP'];
  delete process.env['HARBOR_VERSIONS_DAYS'];
  rmSync(scratch, { recursive: true, force: true });
});

const claude = (): string => join(repo, 'CLAUDE.md');

const edit = (path: string, after: string): Change => ({ type: 'file-edit', path, before: readFileSync(path, 'utf8'), after });

const noDeps: RestoreDeps = { history: async () => null, show: () => undefined };

describe('the store', () => {
  it('lives under HARBOR_HOME, private to this user', async () => {
    await keepVersion(claude(), { reason: 'test' });
    expect(versionsDir()).toBe(join(scratch, 'harbor-home', 'versions'));
    expect(statSync(versionsDir()).mode & 0o777).toBe(0o700);
    const objects = readdirSync(join(versionsDir(), 'objects'));
    expect(objects).toHaveLength(1);
    expect(statSync(join(versionsDir(), 'objects', objects[0]!)).mode & 0o777).toBe(0o600);
  });

  it('keeps the same bytes once, however many versions name them', async () => {
    await keepVersion(claude(), { reason: 'one' });
    await keepVersion(claude(), { reason: 'two' });
    expect(await listVersions(claude())).toHaveLength(2);
    expect(readdirSync(join(versionsDir(), 'objects'))).toHaveLength(1);
  });

  it('groups Windows paths whatever their case and slashes, and keeps other paths as they are', () => {
    expect(versionKey('C:\\Users\\Me\\repo\\CLAUDE.md', 'win32')).toBe(versionKey('c:/users/me/repo/claude.md', 'win32'));
    expect(versionKey('/Users/me/CLAUDE.md', 'darwin')).not.toBe(versionKey('/Users/me/claude.md', 'darwin'));
  });
});

describe('a change keeps the file first', () => {
  it('keeps CLAUDE.md before an edit, linked to the change', async () => {
    const result = await applyFileChanges([edit(claude(), '# Rules\n\n- Use npm.\n- Never push to main.\n')], yes, home);
    expect(result.ok).toBe(true);
    const [record] = await readRecords();
    const kept = await versionsForChange(record!.id);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.path).toBe(claude());
    expect(kept[0]!.reason).toBe('before Harbor changed it');
  });

  it('a bug that empties CLAUDE.md after the change: restore brings back the exact bytes', async () => {
    const before = readFileSync(claude());
    await applyFileChanges([edit(claude(), '# Rules\n\n- Use npm.\n- Never push to main.\n')], yes, home);
    // The bug: the file is emptied outside any check.
    writeFileSync(claude(), '');
    const [record] = await readRecords();
    const [version] = await versionsForChange(record!.id);
    const done = await restoreVersion(version!, { sha: record!.restore[0]!.afterSha });
    expect(readFileSync(claude()).equals(before)).toBe(true);
    // The empty file was not what Harbor wrote: it is named as changed since.
    expect(done.changedSince).toBe(true);
  });

  it('refuses an edit that would wipe the file, and writes nothing', async () => {
    const result = await applyFileChanges([edit(claude(), '')], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/would leave .*CLAUDE\.md empty/);
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
  });

  it('refuses an edit that cuts a long file to a sliver', async () => {
    const long = `# Rules\n\n${Array.from({ length: 80 }, (_, i) => `- Rule number ${i} says something.`).join('\n')}\n`;
    writeFileSync(claude(), long);
    git('commit', '-qam', 'long');
    const result = await applyFileChanges([edit(claude(), '# Rules\n')], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/would cut/);
    expect(readFileSync(claude(), 'utf8')).toBe(long);
  });

  it('lets an edit remove the last rule of a short file', () => {
    expect(wipeReason('/x/CLAUDE.md', '- Use npm.\n', '')).toBeNull();
    expect(wipeReason('/x/CLAUDE.md', RULES, '# Rules\n\n- Use npm.\n')).toBeNull();
  });

  it('refuses to write when no copy can be kept first', async () => {
    // A file where the store's folder should be: nothing can be kept.
    mkdirSync(join(scratch, 'harbor-home'), { recursive: true });
    writeFileSync(join(scratch, 'harbor-home', 'versions'), 'not a folder');
    const result = await applyFileChanges([edit(claude(), '# Rules\n\n- Use npm.\n')], yes, home);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/could not keep a copy of .*CLAUDE\.md before changing it.*changed nothing/);
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
    // And no undo record is left behind for a change that never happened.
    expect(await readRecords()).toHaveLength(0);
  });

  it('undo keeps what the file held before putting it back', async () => {
    await applyFileChanges([edit(claude(), '# Rules\n\n- Use npm.\n- Never push to main.\n')], yes, home);
    const [record] = await readRecords();
    expect((await undoRecord(record!, home)).ok).toBe(true);
    const kept = await versionsForChange(record!.id);
    expect(kept.map((v) => v.reason).sort()).toEqual(['before Harbor changed it', 'before Harbor undid a change']);
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
  });

  it('finds the record of a History change by its changes', async () => {
    const change = edit(claude(), '# Rules\n\n- Use npm.\n- Never push to main.\n');
    await applyFileChanges([change], yes, home);
    expect(await recordsFor([change])).toHaveLength(1);
  });
});

describe('restore', () => {
  it('keeps the edit made since, so the restore can itself be taken back', async () => {
    await applyFileChanges([edit(claude(), '# Rules\n\n- Use npm.\n- Never push to main.\n')], yes, home);
    const mine = '# Rules\n\n- Use npm.\n- Never push to main.\n- My own new rule.\n';
    writeFileSync(claude(), mine);
    const [record] = await readRecords();
    const [version] = await versionsForChange(record!.id);
    const done = await restoreVersion(version!, { sha: record!.restore[0]!.afterSha });
    expect(done.changedSince).toBe(true);
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
    // Restore of the restore: the person's own edit comes back.
    await restoreVersion(done.previous);
    expect(readFileSync(claude(), 'utf8')).toBe(mine);
  });

  it('writes nothing when the file already holds the version', async () => {
    const version = await keepVersion(claude(), { reason: 'test' });
    const done = await restoreVersion(version);
    expect(done.alreadyThere).toBe(true);
    expect(await listVersions(claude())).toHaveLength(1);
  });

  it('puts a deleted skill folder back, every file and mode', async () => {
    const skill = join(home, '.claude', 'skills', 'cook');
    mkdirSync(join(skill, 'scripts'), { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: cook\n---\nCook things.\n');
    writeFileSync(join(skill, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const version = await keepVersion(skill, { reason: 'before Harbor changed it' });
    rmSync(skill, { recursive: true });
    await restoreVersion(version);
    expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).toBe('---\nname: cook\n---\nCook things.\n');
    expect(readFileSync(join(skill, 'scripts', 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho hi\n');
    expect(statSync(join(skill, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
  });

  it('takes a file Harbor made away again, keeping it first', async () => {
    const made = join(repo, 'NEW.md');
    const absent = await keepVersion(made, { reason: 'before Harbor changed it' });
    expect(absent.kind).toBe('absent');
    writeFileSync(made, 'made\n');
    const done = await restoreVersion(absent);
    expect(existsSync(made)).toBe(false);
    expect(done.previous.kind).toBe('file');
  });

  it('keeps unicode, right-to-left text and a large file byte for byte', async () => {
    const path = join(repo, 'AGENTS.md');
    const text = `# כללים\n\n- תמיד להריץ בדיקות 🚀\n- ${'é'.repeat(10)}\n${'x'.repeat(700_000)}\n`;
    writeFileSync(path, text);
    const version = await keepVersion(path, { reason: 'test' });
    writeFileSync(path, 'broken');
    await restoreVersion(version);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('keeps Windows line endings byte for byte through a change and a restore', async () => {
    const crlf = '# Rules\r\n\r\n- Use npm.\r\n- Never push to main.\r\n- Run the tests.\r\n';
    writeFileSync(claude(), crlf);
    git('commit', '-qam', 'crlf');
    await applyFileChanges([edit(claude(), '# Rules\r\n\r\n- Use npm.\r\n- Run the tests.\r\n')], yes, home);
    const [record] = await readRecords();
    const [version] = await versionsForChange(record!.id);
    await restoreVersion(version!);
    expect(readFileSync(claude()).equals(Buffer.from(crlf, 'utf8'))).toBe(true);
  });

  it('keeps binary bytes exactly', async () => {
    const path = join(repo, 'blob.bin');
    const bytes = randomBytes(1_500_000);
    writeFileSync(path, bytes);
    const version = await keepVersion(path, { reason: 'test' });
    writeFileSync(path, '');
    await restoreVersion(version);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it('refuses when the kept copy is damaged, and changes nothing', async () => {
    const version = await keepVersion(claude(), { reason: 'test' });
    writeFileSync(join(versionsDir(), 'objects', version.sha!), 'tampered');
    writeFileSync(claude(), 'now');
    await expect(restoreVersion(version)).rejects.toThrow(/missing or damaged/);
    expect(readFileSync(claude(), 'utf8')).toBe('now');
  });

  it('refuses when the folder the file was in is gone', async () => {
    const path = join(scratch, 'gone', 'CLAUDE.md');
    mkdirSync(join(scratch, 'gone'));
    writeFileSync(path, 'x\n');
    const version = await keepVersion(path, { reason: 'test' });
    rmSync(join(scratch, 'gone'), { recursive: true });
    await expect(restoreVersion(version)).rejects.toThrow(/is not there any more/);
  });
});

describe('retention', () => {
  const many = async (n: number): Promise<Version[]> => {
    const kept: Version[] = [];
    for (let i = 0; i < n; i += 1) {
      writeFileSync(claude(), `${RULES}- rule ${i}\n`);
      kept.push(await keepVersion(claude(), { reason: 'test' }));
      // Ids sort by the millisecond: keep them apart.
      await new Promise((done) => setTimeout(done, 2));
    }
    return kept;
  };

  it('keeps the newest N of a file and drops their unnamed copies', async () => {
    process.env['HARBOR_VERSIONS_KEEP'] = '2';
    await many(4);
    expect(await pruneVersions()).toBe(2);
    expect(await listVersions(claude())).toHaveLength(2);
    expect(readdirSync(join(versionsDir(), 'objects'))).toHaveLength(2);
  });

  it('drops old versions but never the newest one of a file', async () => {
    process.env['HARBOR_VERSIONS_DAYS'] = '1';
    const kept = await many(3);
    const later = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    await pruneVersions(later);
    const left = await listVersions(claude());
    expect(left).toHaveLength(1);
    expect(left[0]!.id).toBe(kept[2]!.id);
  });
});

describe('harbor restore', () => {
  const base = (): { file: undefined; at: undefined; all: false; yes: true; interactive: false; cwd: string; deps: RestoreDeps } =>
    ({ file: undefined, at: undefined, all: false, yes: true, interactive: false, cwd: repo, deps: noDeps });

  it('lists every version, newest first', async () => {
    await keepVersion(claude(), { reason: 'before Harbor changed it' });
    const result = await runRestore({ ...base(), args: [] });
    expect(result.action).toBe('list');
    expect(renderRestore(result)).toMatch(/1 version, newest first/);
  });

  it('restores a version by its short id', async () => {
    const version = await keepVersion(claude(), { reason: 'before Harbor changed it' });
    writeFileSync(claude(), '');
    const result = await runRestore({ ...base(), args: [version.id.slice(-8)] });
    expect(result.action === 'restore' && result.outcome).toBe('restored');
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
    expect(renderRestore(result)).toMatch(/To take this back: harbor restore [0-9a-f]{8}/);
  });

  it('restores every file of a change by the change id', async () => {
    await applyFileChanges([edit(claude(), '# Rules\n\n- Use npm.\n- Never push to main.\n')], yes, home);
    const [record] = await readRecords();
    writeFileSync(claude(), '');
    const result = await runRestore({ ...base(), args: [record!.id] });
    expect(result.action === 'restore' && result.outcome).toBe('restored');
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
  });

  it('restores a file as it was at a time, with --file and --at written apart', async () => {
    await keepVersion(claude(), { reason: 'before Harbor changed it' });
    const at = new Date().toISOString();
    await new Promise((done) => setTimeout(done, 5));
    writeFileSync(claude(), 'later\n');
    await keepVersion(claude(), { reason: 'before Harbor changed it' });
    writeFileSync(claude(), 'latest\n');
    const result = await runRestore({ ...base(), file: true, at: true, args: ['CLAUDE.md', at] });
    expect(result.action === 'restore' && result.outcome).toBe('restored');
    expect(readFileSync(claude(), 'utf8')).toBe(RULES);
  });

  it('asks nothing and changes nothing without a terminal or --yes', async () => {
    const version = await keepVersion(claude(), { reason: 'before Harbor changed it' });
    writeFileSync(claude(), 'now\n');
    const result = await runRestore({ ...base(), yes: false, args: [version.id] });
    expect(result.action === 'restore' && result.outcome).toBe('failed');
    expect(readFileSync(claude(), 'utf8')).toBe('now\n');
  });

  it('says plainly when nothing matches', async () => {
    await expect(runRestore({ ...base(), args: ['deadbeef'] })).rejects.toThrow(/No version or change deadbeef/);
  });
});
