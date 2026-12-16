// The version store under ~/.harbor/versions: what Harbor keeps before it
// changes one of an agent's files, and how a kept version is put back. Every
// test runs in its own scratch folder, with HARBOR_HOME pointed inside it.

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  findVersion,
  keepVersion,
  listVersions,
  pruneVersions,
  readVersion,
  restoreVersion,
  sameAsNow,
  versionAt,
  versionKey,
  versionsDir,
  versionsForChange,
  VersionStoreError,
  type Version,
} from '../knowledge/versions.js';

let root: string;
let work: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harbor-versions-'));
  work = join(root, 'work');
  await mkdir(work);
  process.env['HARBOR_HOME'] = join(root, 'harbor');
  delete process.env['HARBOR_VERSIONS_KEEP'];
  delete process.env['HARBOR_VERSIONS_DAYS'];
});

afterEach(async () => {
  delete process.env['HARBOR_HOME'];
  delete process.env['HARBOR_VERSIONS_KEEP'];
  delete process.env['HARBOR_VERSIONS_DAYS'];
  await rm(root, { recursive: true, force: true });
});

const objectsDir = (): string => join(versionsDir(), 'objects');
const entriesDir = (): string => join(versionsDir(), 'entries');

/** A version entry written straight to the store, for dates a test controls. */
async function plantEntry(version: Version): Promise<void> {
  await mkdir(entriesDir(), { recursive: true });
  await writeFile(join(entriesDir(), `${version.id}.json`), JSON.stringify(version));
}

describe('versionKey', () => {
  it('keeps a POSIX path as itself, case and all', () => {
    expect(versionKey('/Users/a/CLAUDE.md', 'darwin')).toBe('/Users/a/CLAUDE.md');
    expect(versionKey('/a//b/../c.md', 'linux')).toBe('/a/c.md');
  });

  it('folds a Windows path to one key whatever its case and slashes', () => {
    expect(versionKey('C:/Users/A/Rules.md', 'win32')).toBe('c:\\users\\a\\rules.md');
    expect(versionKey('c:\\users\\a\\RULES.md\\', 'win32')).toBe('c:\\users\\a\\rules.md');
  });
});

describe('keepVersion', () => {
  it('refuses a relative path', async () => {
    await expect(keepVersion('rules.md', { reason: 'x' })).rejects.toThrow(/full paths only/);
  });

  it('keeps a file: its bytes once by hash, its mode, and an entry that reads back', async () => {
    const file = join(work, 'CLAUDE.md');
    await writeFile(file, 'be kind\n');
    await chmod(file, 0o640);
    const version = await keepVersion(file, { reason: 'before Harbor changed it', changeId: 'c1' });

    expect(version.kind).toBe('file');
    expect(version.size).toBe(8);
    expect(version.mode).toBe(0o640);
    expect(version.changeId).toBe('c1');
    expect(version.id).toMatch(/^[0-9]{13}-[0-9a-f]{8}$/);
    expect(await readFile(join(objectsDir(), version.sha!), 'utf8')).toBe('be kind\n');
    expect(await readVersion(version.id)).toEqual(version);

    // The store is private to this user.
    expect((await stat(versionsDir())).mode & 0o777).toBe(0o700);

    // The same bytes again share one object.
    await keepVersion(file, { reason: 'again' });
    expect(await readdir(objectsDir())).toHaveLength(1);
  });

  it('keeps the fact that nothing is there', async () => {
    const version = await keepVersion(join(work, 'missing.md'), { reason: 'x' });
    expect(version.kind).toBe('absent');
    expect(version.changeId).toBeNull();
    expect(await sameAsNow(version)).toBe(true);
  });

  it('keeps a folder with every file in it, by path inside it', async () => {
    const skill = join(work, 'skill');
    await mkdir(join(skill, 'refs'), { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), 'top');
    await writeFile(join(skill, 'refs', 'a.md'), 'nested');
    const version = await keepVersion(skill, { reason: 'x' });
    expect(version.kind).toBe('folder');
    expect(version.files?.map((file) => file.rel)).toEqual(['SKILL.md', 'refs/a.md']);
    expect(await sameAsNow(version)).toBe(true);
  });

  it('refuses a folder holding a link, and writes no entry', async () => {
    const skill = join(work, 'skill');
    await mkdir(skill);
    await writeFile(join(work, 'target.md'), 'x');
    await symlink(join(work, 'target.md'), join(skill, 'link.md'));
    await expect(keepVersion(skill, { reason: 'x' })).rejects.toThrow(/link or a special file/);
    expect(await listVersions()).toEqual([]);
  });

  it('refuses a link at the path itself', async () => {
    await writeFile(join(work, 'target.md'), 'x');
    await symlink(join(work, 'target.md'), join(work, 'link.md'));
    await expect(keepVersion(join(work, 'link.md'), { reason: 'x' })).rejects.toThrow(/not a plain file or folder/);
  });

  it('says what went wrong and the way out when the store cannot be written', async () => {
    // A plain file where the store's folder should be.
    await mkdir(join(root, 'harbor'), { recursive: true });
    await writeFile(versionsDir(), 'not a folder');
    await writeFile(join(work, 'a.md'), 'x');
    const failure = await keepVersion(join(work, 'a.md'), { reason: 'x' }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(VersionStoreError);
    expect((failure as Error).message).toMatch(/could not keep a copy of .*a\.md.*so it changed nothing/);
    expect((failure as Error).message).toContain(versionsDir());
  });
});

describe('reading the store', () => {
  it('reads nothing from a store that does not exist yet', async () => {
    expect(await listVersions()).toEqual([]);
    expect(await readVersion('0000000000001-aaaaaaaa')).toBeNull();
  });

  it('returns null for an id that is not one, without touching the disk', async () => {
    expect(await readVersion('../../etc/passwd')).toBeNull();
  });

  it('lists newest first, filters by path, and skips a damaged entry', async () => {
    const one = join(work, 'one.md');
    const two = join(work, 'two.md');
    await writeFile(one, '1');
    await writeFile(two, '2');
    const first = await keepVersion(one, { reason: 'a', changeId: 'change-a' });
    const second = await keepVersion(two, { reason: 'b', changeId: 'change-b' });
    const third = await keepVersion(one, { reason: 'c', changeId: 'change-a' });
    await writeFile(join(entriesDir(), '0000000000000-deadbeef.json'), '{not json');

    const all = await listVersions();
    expect(all.map((version) => version.id)).toEqual([third.id, second.id, first.id].sort().reverse());
    expect((await listVersions(one)).map((version) => version.reason).sort()).toEqual(['a', 'c']);
    expect((await versionsForChange('change-a')).map((version) => version.id).sort()).toEqual([first.id, third.id].sort());
  });

  it('finds a version by the start or the end of its id', async () => {
    await writeFile(join(work, 'a.md'), 'x');
    const version = await keepVersion(join(work, 'a.md'), { reason: 'x' });
    expect((await findVersion(version.id.slice(0, 15))).id).toBe(version.id);
    expect((await findVersion(version.id.slice(-8))).id).toBe(version.id);
  });

  it('refuses a short, unknown or ambiguous id', async () => {
    await expect(findVersion(' ab ')).rejects.toThrow(/at least the first 4/);
    await expect(findVersion('zzzzzz')).rejects.toThrow(/No version zzzzzz/);
    await plantEntry({ id: '1700000000000-aaaaaaa1', at: '2023-11-14T22:13:20.000Z', path: '/x', key: '/x', kind: 'absent', reason: 'r', changeId: null });
    await plantEntry({ id: '1700000000000-aaaaaaa2', at: '2023-11-14T22:13:20.000Z', path: '/x', key: '/x', kind: 'absent', reason: 'r', changeId: null });
    await expect(findVersion('1700000000000')).rejects.toThrow(/names 2 versions/);
  });

  it('picks the newest version kept at or before a moment', async () => {
    const base = { path: '/p.md', key: versionKey('/p.md'), kind: 'absent' as const, reason: 'r', changeId: null };
    await plantEntry({ ...base, id: '1700000000000-00000001', at: '2026-01-01T00:00:00.000Z' });
    await plantEntry({ ...base, id: '1700000000001-00000002', at: '2026-02-01T00:00:00.000Z' });
    expect((await versionAt('/p.md', new Date('2026-01-15T00:00:00Z')))?.id).toBe('1700000000000-00000001');
    expect((await versionAt('/p.md', new Date('2026-03-01T00:00:00Z')))?.id).toBe('1700000000001-00000002');
    expect(await versionAt('/p.md', new Date('2025-12-01T00:00:00Z'))).toBeNull();
  });
});

describe('sameAsNow', () => {
  it('tells a changed file, a file that became a folder, and a deleted file apart', async () => {
    const file = join(work, 'a.md');
    await writeFile(file, 'one');
    const version = await keepVersion(file, { reason: 'x' });
    expect(await sameAsNow(version)).toBe(true);
    await writeFile(file, 'two');
    expect(await sameAsNow(version)).toBe(false);
    await rm(file);
    expect(await sameAsNow(version)).toBe(false);
    await mkdir(file);
    expect(await sameAsNow(version)).toBe(false);
  });

  it('sees a folder change by a file added, edited, or the folder becoming a file', async () => {
    const dir = join(work, 'skill');
    await mkdir(dir);
    await writeFile(join(dir, 'a.md'), 'a');
    const version = await keepVersion(dir, { reason: 'x' });
    await writeFile(join(dir, 'a.md'), 'edited');
    expect(await sameAsNow(version)).toBe(false);
    await writeFile(join(dir, 'a.md'), 'a');
    await writeFile(join(dir, 'b.md'), 'b');
    expect(await sameAsNow(version)).toBe(false);
    await rm(dir, { recursive: true });
    await writeFile(dir, 'now a file');
    expect(await sameAsNow(version)).toBe(false);
  });

  it('says an absent version no longer matches once something is there', async () => {
    const version = await keepVersion(join(work, 'a.md'), { reason: 'x' });
    await writeFile(join(work, 'a.md'), 'x');
    expect(await sameAsNow(version)).toBe(false);
  });
});

describe('restoreVersion', () => {
  it('puts a file back with its mode and time, and keeps what it held first so the restore can be undone', async () => {
    const file = join(work, 'CLAUDE.md');
    await writeFile(file, 'original');
    await chmod(file, 0o600);
    const kept = await keepVersion(file, { reason: 'before' });
    await writeFile(file, 'broken');
    await chmod(file, 0o644);

    const outcome = await restoreVersion(kept);
    expect(outcome.alreadyThere).toBe(false);
    expect(outcome.changedSince).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('original');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // utimes takes seconds as a float, so the time comes back within a
    // millisecond, not to it: CI saw 1797032239034 for 1797032239035.
    expect(Math.abs((await stat(file)).mtimeMs - kept.mtimeMs!)).toBeLessThanOrEqual(1);
    expect(outcome.previous.reason).toMatch(/before Harbor restored the version from/);

    // Taking the restore back.
    await restoreVersion(outcome.previous);
    expect(await readFile(file, 'utf8')).toBe('broken');
  });

  it('writes nothing when the file already holds the version', async () => {
    const file = join(work, 'a.md');
    await writeFile(file, 'same');
    const kept = await keepVersion(file, { reason: 'x' });
    const before = (await listVersions()).length;
    const outcome = await restoreVersion(kept);
    expect(outcome.alreadyThere).toBe(true);
    expect(outcome.previous.id).toBe(kept.id);
    expect(await listVersions()).toHaveLength(before);
  });

  it('names a file edited since Harbor wrote it', async () => {
    const file = join(work, 'a.md');
    await writeFile(file, 'before');
    const kept = await keepVersion(file, { reason: 'x' });
    await writeFile(file, 'edited by hand');
    expect((await restoreVersion(kept, { sha: 'f'.repeat(64) })).changedSince).toBe(true);
  });

  it('says not changed since when the file still holds what Harbor wrote', async () => {
    const file = join(work, 'a.md');
    await writeFile(file, 'before');
    const kept = await keepVersion(file, { reason: 'x' });
    await writeFile(file, 'harbor wrote this');
    const after = await keepVersion(file, { reason: 'probe' });
    expect((await restoreVersion(kept, { sha: after.sha! })).changedSince).toBe(false);
  });

  it('removes a file that was not there before the change', async () => {
    const file = join(work, 'new.md');
    const kept = await keepVersion(file, { reason: 'x' });
    await writeFile(file, 'added by Harbor');
    await restoreVersion(kept);
    await expect(stat(file)).rejects.toThrow();
  });

  it('replaces a folder at the path with the kept file', async () => {
    const path = join(work, 'thing');
    await writeFile(path, 'a file');
    const kept = await keepVersion(path, { reason: 'x' });
    await rm(path);
    await mkdir(path);
    await writeFile(join(path, 'inner.md'), 'x');
    await restoreVersion(kept);
    expect(await readFile(path, 'utf8')).toBe('a file');
  });

  it('puts a whole folder back, dropping files added since', async () => {
    const dir = join(work, 'skill');
    await mkdir(join(dir, 'refs'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), 'v1');
    await writeFile(join(dir, 'refs', 'r.md'), 'ref');
    const kept = await keepVersion(dir, { reason: 'x' });
    await writeFile(join(dir, 'SKILL.md'), 'v2');
    await writeFile(join(dir, 'extra.md'), 'new');

    await restoreVersion(kept);
    expect((await readdir(dir)).sort()).toEqual(['SKILL.md', 'refs']);
    expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe('v1');
    expect(await readFile(join(dir, 'refs', 'r.md'), 'utf8')).toBe('ref');
    // No temp folders are left beside it.
    expect(await readdir(work)).toEqual(['skill']);
  });

  it('puts a deleted folder back', async () => {
    const dir = join(work, 'skill');
    await mkdir(dir);
    await writeFile(join(dir, 'SKILL.md'), 'v1');
    const kept = await keepVersion(dir, { reason: 'x' });
    await rm(dir, { recursive: true });
    await restoreVersion(kept);
    expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe('v1');
  });

  it('refuses a version whose copy is damaged, and changes nothing', async () => {
    const file = join(work, 'a.md');
    await writeFile(file, 'kept');
    const kept = await keepVersion(file, { reason: 'x' });
    await writeFile(join(objectsDir(), kept.sha!), 'tampered');
    await writeFile(file, 'now');
    await expect(restoreVersion(kept)).rejects.toThrow(/missing or damaged/);
    expect(await readFile(file, 'utf8')).toBe('now');
  });

  it('refuses a version that names a copy with a bad hash', async () => {
    const version: Version = { id: '1700000000000-00000001', at: 'x', path: join(work, 'a.md'), key: 'k', kind: 'file', sha: '../x', reason: 'r', changeId: null };
    await expect(restoreVersion(version)).rejects.toThrow(/not a real one/);
  });

  it('refuses a relative path', async () => {
    const version: Version = { id: '1700000000000-00000001', at: 'x', path: 'a.md', key: 'a.md', kind: 'absent', reason: 'r', changeId: null };
    await expect(restoreVersion(version)).rejects.toThrow(/not a full path/);
  });

  it('refuses when the parent folder is gone, and says to make it first', async () => {
    const dir = join(work, 'gone');
    await mkdir(dir);
    await writeFile(join(dir, 'a.md'), 'x');
    const kept = await keepVersion(join(dir, 'a.md'), { reason: 'x' });
    await rm(dir, { recursive: true });
    await expect(restoreVersion(kept)).rejects.toThrow(/is not there any more.*Make the folder again first/);
  });

  it('refuses a folder version naming a file outside the folder, and leaves the folder as it was', async () => {
    const dir = join(work, 'skill');
    await mkdir(dir);
    await writeFile(join(dir, 'a.md'), 'x');
    const kept = await keepVersion(dir, { reason: 'x' });
    const evil: Version = { ...kept, files: [{ ...kept.files![0]!, rel: '../../escaped.md' }] };
    await expect(restoreVersion(evil)).rejects.toThrow(/outside/);
    expect(await readFile(join(dir, 'a.md'), 'utf8')).toBe('x');
    await expect(stat(join(root, 'escaped.md'))).rejects.toThrow();
    expect(await readdir(work)).toEqual(['skill']);
  });
});

describe('pruneVersions', () => {
  const base = { path: '/p.md', key: versionKey('/p.md'), kind: 'absent' as const, reason: 'r', changeId: null };

  it('drops versions past the newest KEEP of a file and their unnamed copies', async () => {
    process.env['HARBOR_VERSIONS_KEEP'] = '2';
    const file = join(work, 'a.md');
    for (const text of ['one', 'two', 'three']) {
      await writeFile(file, text);
      await keepVersion(file, { reason: text });
    }
    expect(await readdir(objectsDir())).toHaveLength(3);
    expect(await pruneVersions()).toBe(1);
    expect((await listVersions(file)).map((version) => version.reason)).toEqual(['three', 'two']);
    expect(await readdir(objectsDir())).toHaveLength(2);
  });

  it('keeps the newest when every version was kept in the same millisecond', async () => {
    // CI met this: the same time part, and the random part put "one" after "two".
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-16T19:29:00.000Z'));
    try {
      process.env['HARBOR_VERSIONS_KEEP'] = '2';
      const file = join(work, 'a.md');
      for (const text of ['one', 'two', 'three']) {
        await writeFile(file, text);
        await keepVersion(file, { reason: text });
      }
      expect((await listVersions(file)).map((version) => version.reason)).toEqual(['three', 'two', 'one']);
      expect(await pruneVersions()).toBe(1);
      expect((await listVersions(file)).map((version) => version.reason)).toEqual(['three', 'two']);
    } finally {
      now.mockRestore();
    }
  });

  it('drops versions older than DAYS but never the newest of a file', async () => {
    process.env['HARBOR_VERSIONS_DAYS'] = '10';
    await plantEntry({ ...base, id: '1600000000000-00000001', at: '2026-01-01T00:00:00.000Z' });
    await plantEntry({ ...base, id: '1600000000001-00000002', at: '2026-01-02T00:00:00.000Z' });
    await plantEntry({ ...base, path: '/q.md', key: versionKey('/q.md'), id: '1600000000002-00000003', at: '2026-01-01T00:00:00.000Z' });
    const dropped = await pruneVersions(new Date('2026-06-01T00:00:00Z'));
    expect(dropped).toBe(1);
    expect((await listVersions()).map((version) => version.id).sort()).toEqual(['1600000000001-00000002', '1600000000002-00000003']);
  });

  it('ignores a retention setting that is not a positive number', async () => {
    process.env['HARBOR_VERSIONS_KEEP'] = '-3';
    process.env['HARBOR_VERSIONS_DAYS'] = 'soon';
    await plantEntry({ ...base, id: '1600000000000-00000001', at: '2026-05-30T00:00:00.000Z' });
    await plantEntry({ ...base, id: '1600000000001-00000002', at: '2026-05-31T00:00:00.000Z' });
    expect(await pruneVersions(new Date('2026-06-01T00:00:00Z'))).toBe(0);
  });

  it('is a no-op on an empty store', async () => {
    expect(await pruneVersions()).toBe(0);
  });
});
