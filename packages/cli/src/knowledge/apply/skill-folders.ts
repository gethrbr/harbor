// A Claude Code skill's whole folder: made, taken away or moved, and put back.
//
// The rules:
// - only a folder `<base>/.claude/skills/<name>/`, where `<base>` is the home
//   folder or a repo the last scan read; never a symlink, never a dot folder;
// - a new skill's name is lowercase letters, digits and hyphens, and its folder
//   must not exist yet; a moved folder keeps its name and goes where nothing is;
// - nothing is ever deleted: a removed folder is moved under Harbor's undo
//   folder, whole, and undo moves it back;
// - undo refuses when the folders changed since: a new skill whose SKILL.md was
//   edited or that gained files, a folder put back by hand, a moved one moved on.
// A SKILL.md edit is a plain `file-edit`; `isSkillFile` says which files those are.

import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';

import type { SkillFolderChange } from './changes.js';
import { isScannedRepo, scannedRepoPaths } from './skill-settings.js';
import { hasUnsafe, visible } from './visible.js';

/** A refusal in plain words; `stale` when the scan behind it is out of date. */
export class FolderRefusedError extends Error {
  constructor(
    message: string,
    readonly stale: boolean = false
  ) {
    super(message);
    this.name = 'FolderRefusedError';
  }
}

/** One folder change the person is asked about, read and checked. */
export interface PlannedFolder {
  readonly change: SkillFolderChange;
  /** The skill's folder: the one made, taken away or moved. */
  readonly dir: string;
  /** Where a moved folder goes; null otherwise. */
  readonly to: string | null;
  /** The skill's name, from its folder. */
  readonly name: string;
  /** How many files the folder holds now; 0 for a new skill. */
  readonly files: number;
}

/** What undo needs to put one folder back. */
export interface FolderRestore {
  readonly kind: 'created' | 'removed' | 'moved';
  /** The skill's folder where the person had it (or, for a new skill, where Harbor made it). */
  readonly dir: string;
  /** removed: where Harbor keeps the folder. moved: where it went. */
  readonly away?: string;
  /** created: sha256 of the SKILL.md Harbor wrote. */
  readonly sha?: string;
}

const NEW_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_BYTES = 1024 * 1024;

const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

function shortPath(path: string, home: string): string {
  return visible(home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false
  );

/** A path the change names: full and plain, so the sheet names the very folder written. */
function plainPath(path: unknown): string {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || hasUnsafe(path)) {
    throw new FolderRefusedError(`Harbor only changes a full, plain path, not "${visible(String(path))}".`);
  }
  return path;
}

/**
 * The folder of a skill's SKILL.md, checked: under `.claude/skills` in the home
 * folder or a scanned repo, with no symlink on the way. Throws `FolderRefusedError`.
 */
async function folderOf(skillMd: unknown, home: string, made: boolean): Promise<{ dir: string; name: string }> {
  const path = plainPath(skillMd);
  const dir = dirname(path);
  const skills = dirname(dir);
  const dotClaude = dirname(skills);
  const base = dirname(dotClaude);
  const name = basename(dir);
  if (basename(path) !== 'SKILL.md' || basename(skills) !== 'skills' || basename(dotClaude) !== '.claude' || name.startsWith('.')) {
    throw new FolderRefusedError(`${visible(path)} is not a skill in a .claude/skills folder, so Harbor will not change it.`);
  }
  if (made && (!NEW_NAME.test(name) || name.length > 64)) {
    throw new FolderRefusedError(`"${visible(name)}" is not a skill name. Use lowercase letters, digits and hyphens.`);
  }
  const realHome = await realpath(home).catch(() => home);
  if (base !== realHome && !isScannedRepo(base)) {
    throw new FolderRefusedError(
      `${visible(base)} was not in Harbor's last scan of this computer, so Harbor will not change its skills. Scan again, then try once more.`,
      true
    );
  }
  // Each folder on the way that is there must be the very folder named: a symlink
  // could otherwise send the change somewhere the sheet never named.
  for (const folder of [base, dotClaude, skills]) {
    if (!(await exists(folder))) break;
    if ((await realpath(folder)) !== folder) {
      throw new FolderRefusedError(`${visible(folder)} points somewhere else on this computer, so Harbor left it alone.`);
    }
  }
  return { dir, name };
}

/** How many files are under `dir`, links counted as files. */
async function countFiles(dir: string): Promise<number> {
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    count += entry.isDirectory() ? await countFiles(join(dir, entry.name)) : 1;
  }
  return count;
}

/** A skill folder that is there now: a real folder, not a link, holding its SKILL.md. */
async function presentFolder(dir: string, home: string): Promise<number> {
  const info = await lstat(dir).catch(() => null);
  if (info === null) {
    throw new FolderRefusedError(`${shortPath(dir, home)} is not there any more. Harbor scans again; try once more.`, true);
  }
  // A linked skill (as `npx skills` makes them) may be shared with other agents: moving
  // the link could break it, so Harbor edits its SKILL.md but never moves or removes it.
  if (info.isSymbolicLink()) {
    throw new FolderRefusedError(
      `${shortPath(dir, home)} is a link to a skill other agents can read too, so Harbor will not move or remove it. Remove it with the tool that added it.`
    );
  }
  if (!info.isDirectory() || !(await lstat(join(dir, 'SKILL.md')).then((f) => f.isFile(), () => false))) {
    throw new FolderRefusedError(`${shortPath(dir, home)} is not a skill folder with a SKILL.md, so Harbor left it alone.`);
  }
  return countFiles(dir);
}

async function refuseTaken(dir: string, home: string): Promise<void> {
  if (await exists(dir)) {
    throw new FolderRefusedError(`There is already a folder at ${shortPath(dir, home)}, so Harbor left it alone. Pick another name.`, true);
  }
}

/** Check one folder change before anything is written. Throws `FolderRefusedError`. */
export async function planFolder(change: SkillFolderChange, home: string): Promise<PlannedFolder> {
  if (change.type === 'skill-create') {
    const { dir, name } = await folderOf(change.path, home, true);
    if (typeof change.text !== 'string' || change.text === '' || Buffer.byteLength(change.text) > MAX_SKILL_BYTES) {
      throw new FolderRefusedError(`The text for the skill '${visible(name)}' is missing or too large.`);
    }
    await refuseTaken(dir, home);
    return { change, dir, to: null, name, files: 0 };
  }
  const { dir, name } = await folderOf(change.path, home, false);
  const files = await presentFolder(dir, home);
  if (change.type === 'skill-remove') return { change, dir, to: null, name, files };
  const target = await folderOf(change.to, home, false);
  if (target.name !== name) {
    throw new FolderRefusedError(`A moved skill keeps its name, so Harbor will not move '${visible(name)}' to '${visible(target.name)}'.`);
  }
  if (target.dir === dir) throw new FolderRefusedError(`The skill '${visible(name)}' is already there.`);
  await refuseTaken(target.dir, home);
  return { change, dir, to: target.dir, name, files };
}

/** What undo needs for a planned folder change. `away` is where a removed folder is kept. */
export function folderRestoreOf(planned: PlannedFolder, away: string): FolderRestore {
  switch (planned.change.type) {
    case 'skill-create':
      return { kind: 'created', dir: planned.dir, sha: sha256(planned.change.text) };
    case 'skill-remove':
      return { kind: 'removed', dir: planned.dir, away };
    case 'skill-move':
      return { kind: 'moved', dir: planned.dir, away: planned.to! };
  }
}

/** Move a folder whole; across disks, copy it and then remove the original. */
async function moveFolder(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    try {
      await cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    } catch (copyErr) {
      await rm(to, { recursive: true, force: true });
      throw copyErr;
    }
    await rm(from, { recursive: true });
  }
}

/** Make one checked folder change. `away` is where a removed folder goes. */
export async function writeFolder(planned: PlannedFolder, away: string): Promise<void> {
  const { change } = planned;
  if (change.type === 'skill-create') {
    await mkdir(dirname(planned.dir), { recursive: true });
    // Not recursive: a folder made since the plan is an error, never written into.
    await mkdir(planned.dir);
    try {
      await writeFile(join(planned.dir, 'SKILL.md'), change.text, { flag: 'wx', mode: 0o644 });
    } catch (err) {
      await rm(planned.dir, { recursive: true, force: true });
      throw err;
    }
    return;
  }
  await moveFolder(planned.dir, change.type === 'skill-remove' ? away : planned.to!);
}

/** Throws unless undo may put `entry` back: nothing changed in the folders since Harbor's change. */
export async function checkFolderRestorable(entry: FolderRestore, home: string): Promise<void> {
  const where = shortPath(entry.dir, home);
  if (entry.kind === 'created') {
    const info = await lstat(entry.dir).catch(() => null);
    // Gone already: nothing to take away.
    if (info === null) return;
    const names = info.isDirectory() && !info.isSymbolicLink() ? await readdir(entry.dir) : null;
    const text = names?.length === 1 && names[0] === 'SKILL.md' ? await readFile(join(entry.dir, 'SKILL.md')).catch(() => null) : null;
    if (text === null || sha256(text) !== entry.sha) {
      throw new FolderRefusedError(`The skill at ${where} was changed after Harbor made it, so undo would lose that change. Nothing was changed.`);
    }
    return;
  }
  if (await exists(entry.dir)) {
    throw new FolderRefusedError(`There is a folder at ${where} again, so undo would overwrite it. Nothing was changed.`);
  }
  if (!(await exists(entry.away!))) {
    throw new FolderRefusedError(
      entry.kind === 'removed'
        ? `Harbor no longer has its copy of ${where}, so it cannot put it back. Nothing was changed.`
        : `The skill moved from ${where} is not at ${shortPath(entry.away!, home)} any more, so Harbor cannot move it back. Nothing was changed.`
    );
  }
}

/** Put one folder back. Call `checkFolderRestorable` first. */
export async function restoreFolder(entry: FolderRestore): Promise<void> {
  if (entry.kind === 'created') {
    await rm(entry.dir, { recursive: true, force: true });
    return;
  }
  await moveFolder(entry.away!, entry.dir);
}

/** The sheet's lines for one folder change, in plain words. */
export function folderLine(planned: PlannedFolder, home: string): string {
  const name = `the skill '${visible(planned.name)}'`;
  const files = planned.files === 1 ? '1 file' : `${planned.files} files`;
  switch (planned.change.type) {
    case 'skill-create':
      return `Add ${name}\n    in ${shortPath(join(planned.dir, 'SKILL.md'), home)}`;
    case 'skill-remove':
      return `Remove ${name} and its folder (${files})\n    ${shortPath(planned.dir, home)}\n    Harbor keeps the folder so you can undo.`;
    case 'skill-move':
      return `Move ${name} with its folder (${files})\n    from ${shortPath(planned.dir, home)}\n    to ${shortPath(planned.to!, home)}`;
  }
}

/** True for `<base>/.claude/skills/<name>/SKILL.md` in the home folder or a scanned repo, by its real path. */
export function isSkillFile(realPath: string, realHome: string): boolean {
  const dir = dirname(realPath);
  const skills = dirname(dir);
  const dotClaude = dirname(skills);
  const base = dirname(dotClaude);
  return (
    basename(realPath) === 'SKILL.md' &&
    basename(skills) === 'skills' &&
    basename(dotClaude) === '.claude' &&
    !basename(dir).startsWith('.') &&
    (base === realHome || isScannedRepo(base))
  );
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * True when `realPath` is the real SKILL.md of a skill reached through a link:
 * some `<base>/.claude/skills/<name>/SKILL.md`, base the home folder or a
 * scanned repo, really is that file, and the file sits inside that base (as
 * the scan reads it). Claude Code loads it through the link, so a SKILL.md
 * edit may write it there; `npx skills` links `.claude/skills/<name>` to
 * `.agents/skills/<name>` this way. Moving or removing such a folder stays
 * refused (`presentFolder`): it would move or break the link.
 */
export async function isLinkedSkillFile(realPath: string, realHome: string): Promise<boolean> {
  if (basename(realPath) !== 'SKILL.md') return false;
  for (const base of [realHome, ...scannedRepoPaths()]) {
    const realBase = await realpath(base).catch(() => null);
    if (realBase === null || !isInside(realPath, realBase)) continue;
    const skills = join(base, '.claude', 'skills');
    const names = await readdir(skills).catch((): string[] => []);
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const real = await realpath(join(skills, name, 'SKILL.md')).catch(() => null);
      if (real === realPath) return true;
    }
  }
  return false;
}

/** Check that a value from the page is a well-formed skill folder change. */
export function asSkillFolder(change: Record<string, unknown>): SkillFolderChange | null {
  const { type, path, text, to } = change;
  if (typeof path !== 'string') return null;
  if (type === 'skill-create') return typeof text === 'string' ? { type, path, text } : null;
  if (type === 'skill-remove') return { type, path };
  if (type === 'skill-move') return typeof to === 'string' ? { type, path, to } : null;
  return null;
}
