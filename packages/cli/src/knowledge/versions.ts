// Every earlier version of an agent's file that Harbor changed, kept on this Mac.
//
// Before Harbor writes, moves or deletes one of the agent's own files (a rules
// file, a memory note, a skill's folder, a settings file), it keeps the whole
// thing as it was here: the bytes, the mode and the time it last changed, and
// for a folder every file in it. A write it cannot keep a copy for first does
// not happen. Undo on History puts back one change while the file still holds
// what Harbor wrote; a version puts a file back whatever happened since (a bug
// that emptied it, an edit made later), and keeps what it held then as a
// version too, so a restore can itself be taken back.
//
// The store, under the Harbor data folder (`HARBOR_HOME` moves it, read at call
// time), private to this user:
//   versions/objects/<sha256>   one file's bytes, kept once however often it is named
//   versions/entries/<id>.json  one version: whose, when, why, and which objects
//
// `harbor restore` lists and restores them; the desktop app does the same
// through this module. Old versions go after 90 days or past the newest 50 of
// one file (`HARBOR_VERSIONS_DAYS`, `HARBOR_VERSIONS_KEEP`), and the newest
// version of every file is never dropped.

import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';

import { harborDir } from '../paths.js';

/** One file inside a kept folder. */
export interface VersionFile {
  /** Its path inside the folder, with `/` between parts. */
  readonly rel: string;
  readonly sha: string;
  readonly size: number;
  readonly mode: number;
}

/** What a path held at one moment: a file, a folder, or nothing. */
export type VersionKind = 'file' | 'folder' | 'absent';

/** One kept version of a file or folder. */
export interface Version {
  readonly id: string;
  /** When it was kept: the moment before the change. */
  readonly at: string;
  /** The path as Harbor wrote to it. */
  readonly path: string;
  /** The path as versions of one file are grouped (`versionKey`). */
  readonly key: string;
  readonly kind: VersionKind;
  /** A file's bytes, by their sha256. */
  readonly sha?: string;
  readonly size?: number;
  readonly mode?: number;
  /** When the file last changed before this version was kept. */
  readonly mtimeMs?: number;
  /** A folder's files. */
  readonly files?: readonly VersionFile[];
  /** Why it was kept, in plain words ("before Harbor changed it"). */
  readonly reason: string;
  /** The change it was kept for: the undo record's id, when there is one. */
  readonly changeId: string | null;
}

/** A version could not be kept or used. Its message says what went wrong and the way out. */
export class VersionStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VersionStoreError';
  }
}

/** The biggest folder kept whole: a skill is a few files, never this. */
const MAX_FOLDER_BYTES = 50 * 1024 * 1024;
/** The most files a kept folder may hold. */
const MAX_FOLDER_FILES = 5000;
const DEFAULT_KEEP = 50;
const DEFAULT_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** `~/.harbor/versions`, read at call time so a test's `HARBOR_HOME` moves it. */
export function versionsDir(): string {
  return join(harborDir(), 'versions');
}

const objectsDir = (): string => join(versionsDir(), 'objects');
const entriesDir = (): string => join(versionsDir(), 'entries');

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * The name versions of one file are grouped by. Windows paths are one file
 * whatever their case and slashes; elsewhere a path is itself (a Mac volume
 * can be case-sensitive, and two such files must not share their versions).
 */
export function versionKey(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return normalize(path);
  return path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** The time part of the last id this process made. */
let lastIdMs = 0;

/**
 * A version id: sortable by time, and unique. Two versions kept in the same
 * millisecond got the same time part, and the random part ordered them, so the
 * newer could sort as the older and be the one pruning dropped: within a
 * process each id's time part is now past the one before.
 */
function newId(): string {
  const ms = Math.max(Date.now(), lastIdMs + 1);
  lastIdMs = ms;
  return `${ms.toString().padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
}

const ID_PATTERN = /^[0-9]{13}-[0-9a-f]{8}$/;

async function ensureStore(): Promise<void> {
  for (const dir of [versionsDir(), objectsDir(), entriesDir()]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // `mkdir`'s mode applies only to a folder it makes: tighten one that was there.
    await chmod(dir, 0o700);
  }
}

/** Keep `bytes` once, by their hash. Checks what landed, so a full disk is not a silent half copy. */
async function putObject(bytes: Buffer): Promise<string> {
  const sha = sha256(bytes);
  const path = join(objectsDir(), sha);
  const there = await stat(path).then(
    (info) => info.size === bytes.length,
    () => false
  );
  if (there) return sha;
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  const landed = await readFile(path);
  if (sha256(landed) !== sha) throw new Error(`the copy of ${sha.slice(0, 12)} did not read back the same`);
  return sha;
}

async function readObject(sha: string): Promise<Buffer> {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new VersionStoreError('That version names a copy that is not a real one.');
  const bytes = await readFile(join(objectsDir(), sha)).catch(() => null);
  if (bytes === null || sha256(bytes) !== sha) {
    throw new VersionStoreError(
      `Harbor's copy for this version is missing or damaged (${join(objectsDir(), sha)}), so it changed nothing. Pick an older version with harbor restore --file <path>.`
    );
  }
  return bytes;
}

async function writeEntry(version: Version): Promise<void> {
  const path = join(entriesDir(), `${version.id}.json`);
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(version, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/** Every file under `dir`, with their sizes; links are not followed, and are refused. */
async function walk(dir: string): Promise<{ rel: string; path: string; size: number; mode: number }[]> {
  const found: { rel: string; path: string; size: number; mode: number }[] = [];
  let total = 0;
  const visit = async (here: string): Promise<void> => {
    for (const name of (await readdir(here)).sort()) {
      const path = join(here, name);
      const info = await lstat(path);
      if (info.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!info.isFile()) {
        throw new VersionStoreError(
          `${path} is a link or a special file, and Harbor keeps only plain files, so it changed nothing in ${dir}.`
        );
      }
      total += info.size;
      found.push({ rel: relative(dir, path).split(sep).join('/'), path, size: info.size, mode: info.mode & 0o777 });
      if (found.length > MAX_FOLDER_FILES || total > MAX_FOLDER_BYTES) {
        throw new VersionStoreError(
          `${dir} is too big for Harbor to keep a copy of first (over ${MAX_FOLDER_FILES} files or 50 MB), so it changed nothing.`
        );
      }
    }
  };
  await visit(dir);
  return found;
}

/** Why a version could not be kept, as the message a person reads. */
function keepFailed(path: string, err: unknown): VersionStoreError {
  if (err instanceof VersionStoreError) return err;
  return new VersionStoreError(
    `Harbor could not keep a copy of ${path} before changing it (${(err as Error).message}), so it changed nothing. ` +
      `Check that ${versionsDir()} can be written and the disk has room, then try again.`
  );
}

/**
 * Keep what `path` holds now: a file, a folder, or the fact that nothing is
 * there. Throws `VersionStoreError` when it cannot, and then the caller must
 * not write.
 */
export async function keepVersion(
  path: string,
  why: { readonly reason: string; readonly changeId?: string | null }
): Promise<Version> {
  if (!isAbsolute(path)) throw new VersionStoreError(`Harbor keeps versions of full paths only, not "${path}".`);
  try {
    await ensureStore();
    const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    const base = {
      id: newId(),
      at: new Date().toISOString(),
      path,
      key: versionKey(path),
      reason: why.reason,
      changeId: why.changeId ?? null,
    };
    let version: Version;
    if (info === null) {
      version = { ...base, kind: 'absent' };
    } else if (info.isDirectory()) {
      const files: VersionFile[] = [];
      for (const file of await walk(path)) {
        const sha = await putObject(await readFile(file.path));
        files.push({ rel: file.rel, sha, size: file.size, mode: file.mode });
      }
      version = { ...base, kind: 'folder', files, mtimeMs: info.mtimeMs };
    } else if (info.isFile()) {
      const bytes = await readFile(path);
      const sha = await putObject(bytes);
      version = { ...base, kind: 'file', sha, size: bytes.length, mode: info.mode & 0o777, mtimeMs: info.mtimeMs };
    } else {
      throw new VersionStoreError(`${path} is not a plain file or folder, so Harbor changed nothing.`);
    }
    await writeEntry(version);
    return version;
  } catch (err) {
    throw keepFailed(path, err);
  }
}

/** One version by its id, or null when there is none. */
export async function readVersion(id: string): Promise<Version | null> {
  if (!ID_PATTERN.test(id)) return null;
  try {
    return JSON.parse(await readFile(join(entriesDir(), `${id}.json`), 'utf8')) as Version;
  } catch {
    return null;
  }
}

/** Every version, newest first; only those of `path` when it is given. A damaged entry is skipped. */
export async function listVersions(path?: string): Promise<Version[]> {
  let names: string[];
  try {
    names = (await readdir(entriesDir())).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const key = path === undefined ? null : versionKey(path);
  const versions: Version[] = [];
  for (const name of names) {
    try {
      const version = JSON.parse(await readFile(join(entriesDir(), name), 'utf8')) as Version;
      if (key === null || version.key === key) versions.push(version);
    } catch {
      // A damaged entry cannot be restored; the others still can.
      continue;
    }
  }
  return versions.sort((a, b) => b.id.localeCompare(a.id));
}

/** The versions kept for one change, by the undo record's id. */
export async function versionsForChange(changeId: string): Promise<Version[]> {
  return (await listVersions()).filter((version) => version.changeId === changeId);
}

/** A version whose id starts with `prefix`; an error when none or several do. */
export async function findVersion(prefix: string): Promise<Version> {
  const wanted = prefix.trim();
  if (wanted.length < 4) throw new VersionStoreError('Give at least the first 4 characters of the version id.');
  const matches = (await listVersions()).filter((version) => version.id.startsWith(wanted) || version.id.endsWith(wanted));
  if (matches.length === 0) throw new VersionStoreError(`No version ${wanted}. See them with harbor restore --list.`);
  if (matches.length > 1) throw new VersionStoreError(`${wanted} names ${matches.length} versions. Give more of the id.`);
  return matches[0]!;
}

/** The version of `path` that was there at `when`: the newest kept at or before it. */
export async function versionAt(path: string, when: Date): Promise<Version | null> {
  const at = when.getTime();
  return (await listVersions(path)).find((version) => Date.parse(version.at) <= at) ?? null;
}

/** Whether what `path` holds now is what `version` kept. */
export async function sameAsNow(version: Version): Promise<boolean> {
  const info = await lstat(version.path).catch(() => null);
  if (version.kind === 'absent') return info === null;
  if (info === null) return false;
  if (version.kind === 'file') {
    if (!info.isFile()) return false;
    return sha256(await readFile(version.path)) === version.sha;
  }
  if (!info.isDirectory()) return false;
  const now = await walk(version.path).catch(() => null);
  if (now === null || now.length !== (version.files ?? []).length) return false;
  const kept = new Map((version.files ?? []).map((file) => [file.rel, file.sha]));
  for (const file of now) {
    if (kept.get(file.rel) !== sha256(await readFile(file.path))) return false;
  }
  return true;
}

/** Write `bytes` beside `path`, then rename over it, so a crash never leaves half a file. */
async function writeWhole(path: string, bytes: Buffer, mode: number): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.harbor-${randomBytes(4).toString('hex')}`);
  try {
    await writeFile(temp, bytes, { mode });
    await chmod(temp, mode);
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/** Build a kept folder beside `dir`, then swap it in, so a failure leaves the folder as it was. */
async function writeFolder(version: Version): Promise<void> {
  const dir = version.path;
  const temp = join(dirname(dir), `.${basename(dir)}.harbor-${randomBytes(4).toString('hex')}`);
  const old = `${temp}-old`;
  try {
    await mkdir(temp, { mode: 0o755 });
    for (const file of version.files ?? []) {
      const target = join(temp, ...file.rel.split('/'));
      if (relative(temp, target).startsWith('..')) throw new VersionStoreError(`A kept file names a path outside ${dir}.`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, await readObject(file.sha), { mode: file.mode });
      await chmod(target, file.mode);
    }
    const there = await lstat(dir).catch(() => null);
    if (there !== null) await rename(dir, old);
    await rename(temp, dir);
    await rm(old, { recursive: true, force: true });
  } catch (err) {
    // Put the folder that was there back, if it was moved aside.
    const moved = await lstat(old).catch(() => null);
    const present = await lstat(dir).catch(() => null);
    if (moved !== null && present === null) await rename(old, dir).catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
    throw err;
  }
}

/** How a restore went. */
export interface RestoreOutcome {
  /** The version now in place. */
  readonly restored: Version;
  /** What was there just before, kept so the restore can be taken back. */
  readonly previous: Version;
  /** The path held something else than right after the change (someone edited it since). */
  readonly changedSince: boolean;
  /** Nothing was written: the path already held this version. */
  readonly alreadyThere: boolean;
}

/**
 * Put `version` back at its path. What is there now is kept first, as a
 * version of its own, so this restore can be taken back with `harbor restore`
 * of that version. `after` is what Harbor wrote in the change (its sha, or
 * null), so a file edited since can be named; leave it out when unknown.
 */
export async function restoreVersion(version: Version, after?: { readonly sha: string | null }): Promise<RestoreOutcome> {
  if (!isAbsolute(version.path)) throw new VersionStoreError(`This version names "${version.path}", not a full path.`);
  // Read every kept byte before anything changes: a damaged copy refuses here.
  if (version.kind === 'file') await readObject(version.sha ?? '');
  for (const file of version.files ?? []) await readObject(file.sha);
  if (version.kind !== 'absent') {
    const parent = await stat(dirname(version.path)).catch(() => null);
    if (parent === null || !parent.isDirectory()) {
      throw new VersionStoreError(
        `The folder ${dirname(version.path)} is not there any more, so Harbor did not restore ${basename(version.path)}. Make the folder again first.`
      );
    }
  }
  if (await sameAsNow(version)) {
    const previous = (await listVersions(version.path))[0] ?? version;
    return { restored: version, previous, changedSince: false, alreadyThere: true };
  }
  let changedSince = false;
  if (after !== undefined) {
    const info = await lstat(version.path).catch(() => null);
    const nowSha = info?.isFile() === true ? sha256(await readFile(version.path)) : null;
    changedSince = nowSha !== after.sha;
  }
  const previous = await keepVersion(version.path, { reason: `before Harbor restored the version from ${version.at}` });
  if (version.kind === 'absent') {
    await rm(version.path, { recursive: true, force: true });
  } else if (version.kind === 'file') {
    const now = await lstat(version.path).catch(() => null);
    if (now?.isDirectory() === true) await rm(version.path, { recursive: true });
    await writeWhole(version.path, await readObject(version.sha!), version.mode ?? 0o644);
    if (version.mtimeMs !== undefined) await utimes(version.path, new Date(), new Date(version.mtimeMs));
  } else {
    await writeFolder(version);
  }
  if (!(await sameAsNow(version))) {
    throw new VersionStoreError(
      `${version.path} does not hold the restored version after writing it. What it held before is kept: harbor restore ${previous.id}`
    );
  }
  return { restored: version, previous, changedSince, alreadyThere: false };
}

/** How many versions of one file to keep, and for how many days, from the environment at call time. */
function retention(): { keep: number; days: number } {
  const read = (name: string, fallback: number): number => {
    const value = Number.parseInt(process.env[name] ?? '', 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return { keep: read('HARBOR_VERSIONS_KEEP', DEFAULT_KEEP), days: read('HARBOR_VERSIONS_DAYS', DEFAULT_DAYS) };
}

/**
 * Drop versions past the newest `keep` of a file or older than `days`, then
 * the copies no version names. The newest version of every file stays,
 * however old. Returns how many versions went.
 */
export async function pruneVersions(now: Date = new Date()): Promise<number> {
  const { keep, days } = retention();
  const cutoff = now.getTime() - days * DAY_MS;
  const byKey = new Map<string, Version[]>();
  for (const version of await listVersions()) {
    const list = byKey.get(version.key) ?? [];
    list.push(version);
    byKey.set(version.key, list);
  }
  let dropped = 0;
  const named = new Set<string>();
  for (const list of byKey.values()) {
    for (const [index, version] of list.entries()) {
      const old = Date.parse(version.at) < cutoff;
      if (index > 0 && (index >= keep || old)) {
        await rm(join(entriesDir(), `${version.id}.json`), { force: true });
        dropped += 1;
        continue;
      }
      if (version.sha) named.add(version.sha);
      for (const file of version.files ?? []) named.add(file.sha);
    }
  }
  const objects = await readdir(objectsDir()).catch(() => [] as string[]);
  for (const name of objects) {
    if (/^[0-9a-f]{64}$/.test(name) && !named.has(name)) await rm(join(objectsDir(), name), { force: true });
  }
  return dropped;
}
