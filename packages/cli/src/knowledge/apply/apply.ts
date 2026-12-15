// Writing an approved change to a file on this Mac, and taking it back.
//
// The rules (plan section 9, "A write damages a user's file"):
// - in a repo, only rules files (the scanner's patterns) that git tracks, or a
//   CLAUDE.md, AGENTS.md or GEMINI.md at its top that git does not track yet (one Give
//   made); never `.git` itself, never a commit;
// - outside git, only each agent's rules file for every project (the global CLAUDE.md,
//   Codex's, Gemini CLI's and OpenCode's), Codex's AGENTS.override.md, and memory notes
//   (`isMachineFile`), with a full copy kept for undo;
// - main also refuses any file the last scan of this Mac did not read;
// - text that is not UTF-8 is never edited; applies and undos run one at a time;
// - a delete is only ever of a Claude memory note (`~/.claude/projects/*/memory/*.md`),
//   the only file the contract lets Harbor delete, which no repo tracks, and only while it exists;
// - a new file is only ever a rules file an agent reads where nothing is yet (`planCreate`):
//   a CLAUDE.md, AGENTS.md or GEMINI.md at a repo's top, a CLAUDE.md beside an AGENTS.md
//   git tracks, or an agent's file for every project; its undo takes it away again, only
//   while it still holds what Harbor wrote;
// - an edit's `before` comes from the scan and can be out of date: the file is read and
//   compared to it exactly, and a file that differs is never written (the caller scans again);
// - the person sees the diff and says yes first;
// - what each file held before is saved under the Harbor data dir, so undo can put it back.
// A `skill-setting` or `plugin-setting` change moves one key in a Claude Code
// settings file; their own rules are in skill-settings.ts. A skill's folder is made, taken away or moved by
// `skill-create`, `skill-remove` and `skill-move`; their rules are in skill-folders.ts.
// A skill's SKILL.md is edited like a global file: in git or not, with a copy kept.
//
// Nothing here imports Electron: the confirm step is passed in, so the tests run in Node.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';

import { GEMINI_DEFAULT_CONTEXT } from '../agent-settings.js';
import { ANTIGRAVITY_RULE_NAMES, CODEX_OVERRIDE } from '../loads.js';
import { antigravityRulesDir, CODEX_MEMORY_HANDBOOK, CODEX_MEMORY_SUMMARY, repoKind } from '../sources.js';
import { resolveCodexPaths } from '../../providers/codex.js';
import { resolveGeminiPaths } from '../../providers/gemini-paths.js';
import { resolveOpenCodePaths } from '../../providers/opencode-paths.js';
import { harborDir } from '../../paths.js';
import { keepVersion, pruneVersions, restoreVersion, VersionStoreError, type RestoreOutcome, type Version } from '../versions.js';
import type { ApplyResult, Change, SettingChange, SkillFolderChange } from './changes.js';
import { hasUnsafe, visible } from './visible.js';
import {
  asSkillFolder,
  checkFolderRestorable,
  FolderRefusedError,
  folderRestoreOf,
  isLinkedSkillFile,
  isSkillFile,
  planFolder,
  restoreFolder,
  writeFolder,
  type FolderRestore,
  type PlannedFolder,
} from './skill-folders.js';
import {
  asPluginSetting,
  asSkillSetting,
  planSetting,
  checkRestorable,
  restoreOf,
  restoreSetting,
  restoreWords,
  SettingRefusedError,
  writeSetting,
  type PlannedSetting,
  type SettingRestore,
} from './skill-settings.js';

export type FileChange = Extract<Change, { type: 'file-edit' | 'file-delete' | 'file-create' }>;
/** A change this app makes on the Mac: the rest are made by Harbor's server. */
export type LocalChange = FileChange | SettingChange | SkillFolderChange;

const FOLDER_TYPES: ReadonlySet<string> = new Set(['skill-create', 'skill-remove', 'skill-move']);

export function isFolderChange(change: Change): change is SkillFolderChange {
  return FOLDER_TYPES.has(change.type);
}

/** One file the person is asked about, read and checked. */
export interface PlannedWrite {
  readonly change: FileChange;
  /** The real path (symlinks resolved) that will be written. */
  readonly path: string;
  /** What the file holds now. */
  readonly current: string;
  readonly mode: number;
  /** When the file last changed, so undo can give it that time back. Absent for a file Harbor makes. */
  readonly mtimeMs?: number;
  /**
   * False for a file on this Mac outside git (the global files, memory notes):
   * the sheet says so, and undo has only the copy Harbor keeps.
   */
  readonly inGit: boolean;
}

/** What undo needs to put one file back. */
export interface RestoreEntry {
  readonly path: string;
  /** What the file held, as text. Undo writes `bytes` instead when it is there. */
  readonly content: string;
  /** What the file held, byte for byte, in base64. Absent on older records. */
  readonly bytes?: string;
  readonly mode: number;
  /**
   * When the file last changed before Harbor wrote it. Undo gives it back with the content, so
   * a note put back still reads as "not changed in 90 days". Absent on older records.
   */
  readonly mtimeMs?: number;
  /** sha256 of what Harbor wrote, or null for a delete. Undo refuses if the file moved on since. */
  readonly afterSha: string | null;
  /** Harbor made the file: undo takes it away rather than writing `content` back. */
  readonly created?: true;
}

export interface UndoRecord {
  readonly id: string;
  readonly at: string;
  readonly changes: LocalChange[];
  readonly restore: RestoreEntry[];
  /** Settings to put back; absent on records written before skill settings existed. */
  readonly settings?: SettingRestore[];
  /** Skill folders to put back; absent on records written before skill folders existed. */
  readonly folders?: FolderRestore[];
  readonly undoneAt: string | null;
}

/** A change Harbor will not make, with the reason in plain words. */
export class ApplyRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApplyRefusedError';
  }
}

/** The scan is out of date for this file: nothing was written, and a new scan is due. */
export class StaleFileError extends ApplyRefusedError {
  constructor(message: string) {
    super(message);
    this.name = 'StaleFileError';
  }
}

/** `ApplyResult`, plus whether the refusal came from an out-of-date scan. Main strips `stale`. */
export interface ApplyOutcome extends ApplyResult {
  stale?: boolean;
}

/** The biggest file Harbor writes: rules files are a few KB. */
const MAX_FILE_BYTES = 1024 * 1024;

/** `~/.harbor/app/undo`, read at call time so a test's `HARBOR_HOME` moves it. */
export function undoDir(): string {
  return join(harborDir(), 'app', 'undo');
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function git(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    execFile('git', [...args], { cwd, encoding: 'utf8', timeout: 10_000 }, (err, stdout) => {
      const code = err === null ? 0 : typeof err.code === 'number' ? err.code : 1;
      done({ code, stdout: stdout ?? '' });
    });
  });
}

export function isFileChange(change: Change): change is FileChange {
  return change.type === 'file-edit' || change.type === 'file-delete' || change.type === 'file-create';
}

export function isLocalChange(change: Change): change is LocalChange {
  return isFileChange(change) || isSettingChange(change) || isFolderChange(change);
}

export function isSettingChange(change: Change): change is SettingChange {
  return change.type === 'skill-setting' || change.type === 'plugin-setting';
}

/**
 * Most changes one write may carry. The server sends up to 500 rules a bulk
 * request (`ITEM_BULK_MAX`), and a finding may name up to 5,000 rules
 * (`itemIds`): deleting 500 notes is 500 file deletes plus an index edit per
 * memory folder. It was 100, so every Remove of more than 100 notes, and
 * "Delete the notes" on more than 100 unlisted ones, wrote nothing.
 */
export const MAX_CHANGES = 5000;

/**
 * The page's argument, checked at the IPC boundary: the page is trusted code,
 * but a value from another process is still read as unknown. Returns only the
 * changes this app makes; null when any entry is malformed.
 */
export function asFileChanges(value: unknown): LocalChange[] | null {
  if (!Array.isArray(value) || value.length > MAX_CHANGES) return null;
  const local: LocalChange[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return null;
    const change = entry as Record<string, unknown>;
    if (change['type'] === 'file-edit') {
      const { path, before, after } = change;
      if (typeof path !== 'string' || typeof before !== 'string' || typeof after !== 'string') return null;
      local.push({ type: 'file-edit', path, before, after });
    } else if (change['type'] === 'file-delete') {
      if (typeof change['path'] !== 'string') return null;
      local.push({ type: 'file-delete', path: change['path'] });
    } else if (change['type'] === 'file-create') {
      const { path, text } = change;
      if (typeof path !== 'string' || typeof text !== 'string') return null;
      local.push({ type: 'file-create', path, text });
    } else if (change['type'] === 'skill-setting') {
      const setting = asSkillSetting(change);
      if (setting === null) return null;
      local.push(setting);
    } else if (change['type'] === 'plugin-setting') {
      const setting = asPluginSetting(change);
      if (setting === null) return null;
      local.push(setting);
    } else if (FOLDER_TYPES.has(String(change['type']))) {
      const folder = asSkillFolder(change);
      if (folder === null) return null;
      local.push(folder);
    } else if (!['harbor-rule', 'guardrail', 'none'].includes(String(change['type']))) {
      return null;
    }
  }
  return local;
}

/**
 * The rules file each agent reads in every project, by real path: the global
 * CLAUDE.md, Codex's AGENTS.md, Gemini CLI's GEMINI.md and OpenCode's
 * AGENTS.md. Harbor edits them, and makes one that is not there yet when a
 * rule is given to that agent for every project.
 */
export function globalRulesFiles(realHome: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    join(realHome, '.claude', 'CLAUDE.md'),
    join(resolveCodexPaths(realHome).codexDir, 'AGENTS.md'),
    join(resolveGeminiPaths(realHome, env).geminiDir, GEMINI_DEFAULT_CONTEXT),
    // Gemini CLI reads this one instead when its `context.fileName` names AGENTS.md.
    join(resolveGeminiPaths(realHome, env).geminiDir, 'AGENTS.md'),
    resolveOpenCodePaths(realHome, env).globalAgentsMd,
    // Antigravity's, always under the home folder: the same files when `GEMINI_CLI_HOME` is not set.
    ...ANTIGRAVITY_RULE_NAMES.map((name) => join(antigravityRulesDir(realHome), name)),
  ];
}

/**
 * The files outside git that Harbor may edit, by real path: each agent's
 * global rules file (`globalRulesFiles`), Codex's AGENTS.override.md, Claude
 * memory notes and Codex's memory. Every other file must be a rules file in
 * a git repo.
 */
export function isMachineFile(realPath: string, realHome: string): boolean {
  const codexDir = resolveCodexPaths(realHome).codexDir;
  const fixed = [
    ...globalRulesFiles(realHome),
    join(codexDir, CODEX_OVERRIDE),
    join(codexDir, 'memories', CODEX_MEMORY_SUMMARY),
    join(codexDir, 'memories', CODEX_MEMORY_HANDBOOK),
  ];
  return fixed.includes(realPath) || isClaudeMemoryNote(realPath, realHome);
}

/** True for `<home>/.claude/projects/<project>/memory/<note>.md`, by its real path. */
export function isClaudeMemoryNote(realPath: string, home: string): boolean {
  const rel = relative(join(home, '.claude', 'projects'), realPath);
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return parts.length === 3 && parts[1] === 'memory' && parts[2] !== undefined && parts[2].endsWith('.md');
}

async function realPathOf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    throw new StaleFileError(`${path} is not there any more. Harbor scans again; try once more.`);
  }
}

/**
 * Refuse unless `path` is in a git working tree, outside `.git`, and git
 * tracks it. Returns its path in the repo, and whether git tracks it. With
 * `untracked`, a file git does not track yet passes too: a rules file Harbor
 * made there (Give), whose way back is the copy Harbor keeps.
 */
async function inRepo(path: string, untracked = false): Promise<{ rel: string; tracked: boolean }> {
  const dir = dirname(path);
  const top = await git(dir, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) {
    throw new ApplyRefusedError(
      `${path} is not in a git repository, so Harbor will not change it: only files git tracks can be put back for certain.`
    );
  }
  const root = await realpath(top.stdout.trim());
  const rel = relative(root, path);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ApplyRefusedError(`${path} points somewhere else on this computer, so Harbor left it alone.`);
  }
  if (rel.split(sep).includes('.git')) {
    throw new ApplyRefusedError(`${path} is inside git's own folder, so Harbor will not change it.`);
  }
  const tracked = (await git(root, ['ls-files', '--error-unmatch', '--', rel])).code === 0;
  if (!tracked && !untracked) {
    throw new ApplyRefusedError(
      `${path} is not tracked by git, so Harbor will not change it. Commit it first if you want Harbor to edit it.`
    );
  }
  return { rel: rel.split(sep).join('/'), tracked };
}

/** Refuse unless `path` is a file git tracks in a working tree, outside `.git`. Returns its path in the repo. */
async function assertTracked(path: string): Promise<string> {
  return (await inRepo(path)).rel;
}

/** The files Harbor makes: the rules file an agent reads at a repo's root, or in every project. */
const CREATED_NAMES: readonly string[] = ['CLAUDE.md', 'AGENTS.md', GEMINI_DEFAULT_CONTEXT];

/** The top folder of the git repo `dir` is in, by real path; null outside git. */
async function repoTop(dir: string): Promise<string | null> {
  const top = await git(dir, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return null;
  return realpath(top.stdout.trim()).catch(() => null);
}

/**
 * Check a new rules file, so it can only land where an agent reads it: a
 * CLAUDE.md, AGENTS.md or GEMINI.md at the top of a git repo, a CLAUDE.md
 * beside an AGENTS.md git tracks, or an agent's file for every project
 * (`globalRulesFiles`). Nothing may be at its path yet, and its folder must
 * really be that folder (no link on the way).
 */
async function planCreate(change: Extract<FileChange, { type: 'file-create' }>, home: string): Promise<PlannedWrite> {
  const name = basename(change.path);
  if (!CREATED_NAMES.includes(name)) {
    throw new ApplyRefusedError(`Harbor only makes ${CREATED_NAMES.join(', ')}, not ${change.path}.`);
  }
  if (typeof change.text !== 'string' || change.text.length === 0 || Buffer.byteLength(change.text) > MAX_FILE_BYTES) {
    throw new ApplyRefusedError(`The text for ${change.path} is missing or too large.`);
  }
  const there = await lstat(change.path).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  );
  if (there) throw new StaleFileError(`${change.path} is there now. Harbor scans again; try once more.`);
  const dir = dirname(change.path);
  const realDir = await realpath(dir).catch(() => null);
  if (realDir !== dir) {
    throw new ApplyRefusedError(`${dir} is not there, or points somewhere else on this computer, so Harbor left it alone.`);
  }
  const realHome = await realpath(home).catch(() => home);
  // An agent's file for every project: outside git, its way back is the copy Harbor keeps.
  if (globalRulesFiles(realHome).includes(change.path)) {
    return { change, path: change.path, current: '', mode: 0o644, inGit: false };
  }
  if ((await repoTop(dir)) === dir) {
    return { change, path: change.path, current: '', mode: 0o644, inGit: false };
  }
  const agents = join(dir, 'AGENTS.md');
  if (name !== 'CLAUDE.md' || (await realpath(agents).catch(() => null)) === null) {
    throw new ApplyRefusedError(
      `${change.path} is not where an agent reads rules (the top of a git repo, or an agent's own folder), so Harbor did not make it.`
    );
  }
  if ((await realPathOf(agents)) !== agents) {
    throw new ApplyRefusedError(`${agents} points somewhere else on this computer, so Harbor left the folder alone.`);
  }
  const rel = await assertTracked(agents);
  if (repoKind(rel) !== 'agents-md') {
    throw new ApplyRefusedError(`${agents} is not a rules file, so Harbor will not add a ${name} beside it.`);
  }
  return { change, path: change.path, current: '', mode: 0o644, inGit: true };
}

/** Lines that hold something, so blank lines and trailing spaces do not count as content. */
function contentLines(text: string): number {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').length;
}

/**
 * Why an edit looks like it would wipe a file rather than take a rule out of it,
 * or null when it looks like an edit. A rule is a line or a short block; an edit
 * that empties a file of several lines, or cuts a file of more than 1 KB to under
 * a tenth, is far more than a rule, and the bug that would write it is the one
 * thing undo might not catch in time. Harbor refuses it, and the person can still
 * make that edit themselves.
 */
export function wipeReason(path: string, before: string, after: string): string | null {
  const lines = contentLines(before);
  if (after.trim() === '' && before.trim() !== '' && lines >= 3) {
    return `This change would leave ${path} empty, though it holds ${lines} lines, which is much more than one rule. Harbor changed nothing. If you mean to clear the file, edit it yourself.`;
  }
  if (before.length >= 1024 && after.length < before.length / 10) {
    return `This change would cut ${path} from ${before.length.toLocaleString('en-US')} to ${after.length.toLocaleString('en-US')} characters, which is much more than one rule. Harbor changed nothing. If you mean it, edit the file yourself.`;
  }
  return null;
}

/** Read and check every change before anything is written. Throws `ApplyRefusedError`. */
export async function planWrites(changes: readonly FileChange[], home: string = homedir()): Promise<PlannedWrite[]> {
  const seen = new Set<string>();
  /** Rules files git does not track yet: like the global files, undo has only Harbor's copy. */
  const untracked = new Set<string>();
  const planned: PlannedWrite[] = [];
  for (const change of changes) {
    // A control or bidi character in a path could make the sheet name another file.
    if (typeof change.path !== 'string' || !isAbsolute(change.path) || normalize(change.path) !== change.path || hasUnsafe(change.path)) {
      throw new ApplyRefusedError(`Harbor only writes to a full, plain path, not "${visible(String(change.path))}".`);
    }
    if (change.type === 'file-create') {
      if (seen.has(change.path)) throw new ApplyRefusedError(`${change.path} is changed twice in one step. Scan again and retry.`);
      seen.add(change.path);
      planned.push(await planCreate(change, home));
      continue;
    }
    const path = await realPathOf(change.path);
    // The sheet names the path the change asks for, so what is written must be that very
    // file: a symlink (or a symlinked folder) could otherwise send the write somewhere unseen.
    if (path !== change.path) {
      throw new ApplyRefusedError(`${change.path} points somewhere else on this computer, so Harbor left it alone.`);
    }
    if (seen.has(path)) throw new ApplyRefusedError(`${change.path} is changed twice in one step. Scan again and retry.`);
    seen.add(path);
    const info = await lstat(path);
    if (!info.isFile()) throw new ApplyRefusedError(`${change.path} is not a plain file, so Harbor will not change it.`);
    if (info.size > MAX_FILE_BYTES) throw new ApplyRefusedError(`${change.path} is larger than a rules file, so Harbor will not change it.`);
    // Harbor writes by renaming a new copy over the file, which works even on a file
    // marked read-only: so the mark is checked here, as an editor would honour it.
    if (change.type === 'file-edit' && (info.mode & 0o200) === 0) {
      throw new ApplyRefusedError(
        `${change.path} is read-only, so Harbor will not change it. Make it writable (chmod u+w) if you want Harbor to edit it.`
      );
    }

    const realHome = await realpath(home).catch(() => home);
    // A skill's SKILL.md, in or out of git: a new skill is not tracked yet, so the
    // copy Harbor keeps is its way back, as for the global files. A skill reached
    // through a link is edited at the shared file it links to, which the sheet names.
    const onThisMac =
      isMachineFile(path, realHome) ||
      (change.type === 'file-edit' && (isSkillFile(path, realHome) || (await isLinkedSkillFile(path, realHome))));
    if (change.type === 'file-delete') {
      if (!isClaudeMemoryNote(path, realHome)) {
        throw new ApplyRefusedError(`${change.path} is not a Claude memory note, and Harbor deletes nothing else.`);
      }
    } else if (!onThisMac) {
      const { rel, tracked } = await inRepo(path, true);
      // Untracked, only a file Harbor could have made there (Give): an agent's
      // rules file at the repo's top, put back from the copy Harbor keeps.
      if (!tracked && (rel.includes('/') || !CREATED_NAMES.includes(rel))) {
        throw new ApplyRefusedError(
          `${change.path} is not tracked by git, so Harbor will not change it. Commit it first if you want Harbor to edit it.`
        );
      }
      // Only a rules file, by the scanner's own patterns: never package.json, a
      // script, or a dotfile a home-folder repo happens to track.
      if (repoKind(rel) === null) {
        throw new ApplyRefusedError(`${change.path} is not a rules file, so Harbor will not change it.`);
      }
      if (!tracked) untracked.add(path);
    }

    const raw = await readFile(path);
    const current = raw.toString('utf8');
    // Text that is not UTF-8 would come back changed after a decode and encode, in
    // lines the edit never meant to touch: such a file is left alone.
    if (!Buffer.from(current, 'utf8').equals(raw)) {
      throw new ApplyRefusedError(
        `Harbor can't safely edit ${change.path} because of its text encoding, so it left the file alone.`
      );
    }
    if (change.type === 'file-edit') {
      if (typeof change.after !== 'string' || Buffer.byteLength(change.after) > MAX_FILE_BYTES) {
        throw new ApplyRefusedError(`The new text for ${change.path} is missing or too large.`);
      }
      if (current !== change.before) {
        throw new StaleFileError(`${change.path} changed since Harbor read it. Harbor scans again; try once more.`);
      }
      // A memory index loses a line per note when notes are deleted with it in one
      // step ("Delete the notes"): emptying it then is the point, not a wipe.
      const notesGoToo = changes.some((other) => other.type === 'file-delete' && dirname(other.path) === dirname(path));
      const wipe = notesGoToo ? null : wipeReason(change.path, current, change.after);
      if (wipe !== null) throw new ApplyRefusedError(wipe);
    }
    planned.push({ change, path, current, mode: info.mode & 0o777, mtimeMs: info.mtimeMs, inGit: !onThisMac && !untracked.has(path) });
  }
  return planned;
}

/** Write `text` beside `path`, then rename over it, so a crash never leaves half a file. */
async function writeWhole(path: string, text: string | Buffer, mode: number): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.harbor-${randomBytes(4).toString('hex')}`);
  try {
    await writeFile(temp, text, { mode });
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

async function saveRecord(record: UndoRecord): Promise<void> {
  await mkdir(undoDir(), { recursive: true, mode: 0o700 });
  await writeWhole(join(undoDir(), `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

/** What a file held before Harbor wrote it, byte for byte. */
function restoreBytes(entry: RestoreEntry): Buffer {
  return entry.bytes === undefined ? Buffer.from(entry.content, 'utf8') : Buffer.from(entry.bytes, 'base64');
}

/** Put back what `restore` held, newest write first. Errors are collected, not thrown. */
async function putBack(restore: readonly RestoreEntry[]): Promise<string[]> {
  const failed: string[] = [];
  for (const entry of [...restore].reverse()) {
    try {
      if (entry.created === true) {
        await rm(entry.path, { force: true });
        continue;
      }
      await writeWhole(entry.path, restoreBytes(entry), entry.mode);
      if (entry.mtimeMs !== undefined) await utimes(entry.path, new Date(), new Date(entry.mtimeMs));
    } catch (err) {
      failed.push(`${entry.path} (${(err as Error).message})`);
    }
  }
  return failed;
}

/**
 * Applies and undos run one at a time. Two at once could both read a file
 * before either writes it, and both would pass the `before` check; in turn,
 * the second sees the first one's write and is refused as out of date.
 */
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

/** Keep a version of each path, once each. Throws `VersionStoreError`: the caller writes nothing. */
async function keepAll(paths: readonly string[], reason: string, changeId: string | null): Promise<Version[]> {
  const kept: Version[] = [];
  for (const path of [...new Set(paths)]) kept.push(await keepVersion(path, { reason, changeId }));
  return kept;
}

/**
 * Drop versions past their time. A change that was made must not fail because
 * tidying the store did: the versions it needs were kept before it wrote, and
 * the next change tries the tidy again.
 */
async function pruneQuietly(): Promise<void> {
  try {
    await pruneVersions();
  } catch {
    // Tidying is retried on the next write; nothing the person did depends on it.
  }
}

/**
 * Put one kept version back, one at a time with applies and undos. What is
 * there now is kept first, so the restore can be taken back.
 */
export function restoreKept(version: Version, after?: { readonly sha: string | null }): Promise<RestoreOutcome> {
  return oneAtATime(() => restoreVersion(version, after));
}

export { VersionStoreError };

/** What the person is asked about in one step: file writes, skill folders, then settings. */
export interface ConfirmPlan {
  readonly files: readonly PlannedWrite[];
  readonly settings: readonly PlannedSetting[];
  readonly folders: readonly PlannedFolder[];
}

/** The confirm step: answers whether the person said yes to the checked plan. */
export type Confirm = (
  plan: readonly PlannedWrite[],
  settings: readonly PlannedSetting[],
  folders: readonly PlannedFolder[]
) => Promise<boolean>;

async function planAll(
  files: readonly FileChange[],
  settings: readonly SettingChange[],
  folderChanges: readonly SkillFolderChange[],
  home: string
): Promise<ConfirmPlan> {
  const seen = new Set<string>();
  const planned: PlannedSetting[] = [];
  for (const change of settings) {
    const key = change.type === 'plugin-setting' ? `${change.path}\nplugin\n${change.plugin}` : `${change.path}\n${change.skill}`;
    const what = change.type === 'plugin-setting' ? `The plugin '${change.plugin}'` : `The skill '${change.skill}'`;
    if (seen.has(key)) throw new ApplyRefusedError(`${what} is changed twice in one step. Scan again and retry.`);
    seen.add(key);
    planned.push(await planSetting(change, home));
  }
  const folders: PlannedFolder[] = [];
  const touched = new Set<string>();
  for (const change of folderChanges) {
    const folder = await planFolder(change, home);
    for (const dir of [folder.dir, folder.to]) {
      if (dir === null) continue;
      if (touched.has(dir)) throw new ApplyRefusedError(`${dir} is changed twice in one step. Scan again and retry.`);
      touched.add(dir);
    }
    folders.push(folder);
  }
  return { files: await planWrites(files, home), settings: planned, folders };
}

/**
 * Check, confirm, save undo data, then write. `confirm` sees the checked plan
 * and answers whether the person said yes. Changes that are not local are
 * skipped: Harbor's server applied them when the decision was made.
 */
export function applyFileChanges(changes: readonly Change[], confirm: Confirm, home: string = homedir()): Promise<ApplyOutcome> {
  return oneAtATime(() => applyNow(changes, confirm, home));
}

/** Where a removed skill folder is kept for undo: beside its record, one folder per change. */
function awayDir(recordId: string, index: number): string {
  return join(undoDir(), `${recordId}.kept`, String(index));
}

async function applyNow(changes: readonly Change[], confirm: Confirm, home: string): Promise<ApplyOutcome> {
  const files = changes.filter(isFileChange);
  const settings = changes.filter(isSettingChange);
  const folderChanges = changes.filter(isFolderChange);
  if (files.length === 0 && settings.length === 0 && folderChanges.length === 0) return { ok: true };
  try {
    const plan = await planAll(files, settings, folderChanges, home);
    if (!(await confirm(plan.files, plan.settings, plan.folders))) {
      return { ok: false, cancelled: true, error: 'Nothing was changed: you chose Cancel.' };
    }
    // The dialog may have stayed open a while: read every file again.
    const fresh = await planAll(files, settings, folderChanges, home);

    const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const record: UndoRecord = {
      id,
      at: new Date().toISOString(),
      changes: [...files, ...folderChanges, ...settings],
      restore: fresh.files.map((write) => ({
        path: write.path,
        content: write.current,
        bytes: Buffer.from(write.current, 'utf8').toString('base64'),
        mode: write.mode,
        ...(write.mtimeMs === undefined ? {} : { mtimeMs: write.mtimeMs }),
        afterSha:
          write.change.type === 'file-edit'
            ? sha256(write.change.after)
            : write.change.type === 'file-create'
              ? sha256(write.change.text)
              : null,
        ...(write.change.type === 'file-create' ? { created: true as const } : {}),
      })),
      settings: fresh.settings.map(restoreOf),
      folders: fresh.folders.map((folder, index) => folderRestoreOf(folder, awayDir(id, index))),
      undoneAt: null,
    };
    await saveRecord(record);
    // Every path this step touches, as it is now, kept whole before anything is
    // written: a write that empties a file by mistake can still be put back.
    try {
      await keepAll(
        [
          ...fresh.files.map((write) => write.path),
          ...fresh.folders.flatMap((folder) => (folder.to === null ? [folder.dir] : [folder.dir, folder.to])),
          ...fresh.settings.map((setting) => setting.path),
        ],
        'before Harbor changed it',
        id
      );
    } catch (err) {
      await rm(join(undoDir(), `${record.id}.json`), { force: true });
      return { ok: false, error: (err as Error).message };
    }

    const done: RestoreEntry[] = [];
    const doneSettings: SettingRestore[] = [];
    const doneFolders: FolderRestore[] = [];
    const undoSoFar = async (failedOn: string, err: unknown): Promise<ApplyOutcome> => {
      const notBack = [
        ...(await putBackSettings(doneSettings, home)),
        ...(await putBackFolders(doneFolders)),
        ...(await putBack(done)),
      ];
      await rm(join(undoDir(), `${record.id}.json`), { force: true });
      const tail =
        notBack.length === 0
          ? 'The files written before it were put back.'
          : `These could not be put back: ${notBack.join(', ')}.`;
      return { ok: false, error: `Could not write ${failedOn}: ${(err as Error).message}. ${tail}` };
    };
    for (const [index, write] of fresh.files.entries()) {
      try {
        if (write.change.type === 'file-edit') await writeWhole(write.path, write.change.after, write.mode);
        // `wx`: a file that appeared since the check is never written over.
        else if (write.change.type === 'file-create') await writeFile(write.path, write.change.text, { flag: 'wx', mode: write.mode });
        else await rm(write.path);
        done.push(record.restore[index]!);
      } catch (err) {
        return await undoSoFar(write.change.path, err);
      }
    }
    for (const [index, folder] of fresh.folders.entries()) {
      try {
        await writeFolder(folder, awayDir(id, index));
        doneFolders.push(record.folders![index]!);
      } catch (err) {
        return await undoSoFar(folder.dir, err);
      }
    }
    for (const setting of fresh.settings) {
      try {
        await writeSetting(setting, home);
        doneSettings.push(restoreOf(setting));
      } catch (err) {
        if (err instanceof SettingRefusedError) {
          await undoSoFar(setting.path, err);
          return { ok: false, error: err.message, stale: err.stale };
        }
        return await undoSoFar(setting.path, err);
      }
    }
    await pruneQuietly();
    return { ok: true };
  } catch (err) {
    if (err instanceof StaleFileError) return { ok: false, error: err.message, stale: true };
    if (err instanceof ApplyRefusedError) return { ok: false, error: err.message };
    if (err instanceof SettingRefusedError) return { ok: false, error: err.message, stale: err.stale };
    if (err instanceof FolderRefusedError) return { ok: false, error: err.message, stale: err.stale };
    return { ok: false, error: `Harbor could not make the change: ${(err as Error).message}. Nothing was written.` };
  }
}

/** Put settings back, newest first. Errors are collected, not thrown. */
async function putBackSettings(entries: readonly SettingRestore[], home: string): Promise<string[]> {
  const failed: string[] = [];
  for (const entry of [...entries].reverse()) {
    try {
      await restoreSetting(entry, home);
    } catch (err) {
      failed.push(`${restoreWords(entry)} (${(err as Error).message})`);
    }
  }
  return failed;
}

/** Put skill folders back, newest first. Errors are collected, not thrown. */
async function putBackFolders(entries: readonly FolderRestore[]): Promise<string[]> {
  const failed: string[] = [];
  for (const entry of [...entries].reverse()) {
    try {
      await restoreFolder(entry);
    } catch (err) {
      failed.push(`${entry.dir} (${(err as Error).message})`);
    }
  }
  return failed;
}

/** One record by its id, as it is on disk now; null when it is gone or damaged. */
async function readRecord(id: string): Promise<UndoRecord | null> {
  if (!/^[0-9]+-[0-9a-f]+$/.test(id)) return null;
  try {
    return JSON.parse(await readFile(join(undoDir(), `${id}.json`), 'utf8')) as UndoRecord;
  } catch {
    return null;
  }
}

export async function readRecords(): Promise<UndoRecord[]> {
  let names: string[];
  try {
    names = (await readdir(undoDir())).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const records: UndoRecord[] = [];
  for (const name of names) {
    try {
      records.push(JSON.parse(await readFile(join(undoDir(), name), 'utf8')) as UndoRecord);
    } catch {
      // A damaged record cannot be undone; the others still can.
      continue;
    }
  }
  return records.sort((a, b) => b.at.localeCompare(a.at));
}

/** The whole change, so two edits of one file are told apart by their text. */
function changeKey(change: LocalChange): string {
  switch (change.type) {
    case 'file-edit':
      return `${change.type}\n${change.path}\n${sha256(change.before)}\n${sha256(change.after)}`;
    case 'file-delete':
      return `${change.type}\n${change.path}`;
    case 'file-create':
      return `${change.type}\n${change.path}\n${sha256(change.text)}`;
    case 'skill-setting':
      return `${change.type}\n${change.path}\n${change.skill}\n${String(change.before)}\n${String(change.value)}`;
    case 'plugin-setting':
      return `${change.type}\n${change.path}\n${change.plugin}\n${String(change.before)}\n${String(change.value)}`;
    case 'skill-create':
      return `${change.type}\n${change.path}\n${sha256(change.text)}`;
    case 'skill-remove':
      return `${change.type}\n${change.path}`;
    case 'skill-move':
      return `${change.type}\n${change.path}\n${change.to}`;
  }
}

/**
 * The newest record not yet undone whose file changes are the ones a History
 * entry lists. The server's History holds the changes it handed out; this Mac
 * holds what the files said before.
 */
export async function findRecordFor(changes: readonly Change[]): Promise<UndoRecord | null> {
  const wanted = changes.filter(isLocalChange).map(changeKey).sort().join('\0');
  if (wanted === '') return null;
  const records = await readRecords();
  const matches = records.filter(
    (record) => record.undoneAt === null && record.changes.map(changeKey).sort().join('\0') === wanted
  );
  // Two records match only when they hold the same change byte for byte (the same
  // before and after): the same change made again after the file was put back by
  // hand. Undoing either one writes the same text, so the newest is taken. Refusing
  // here left that file with no way back from History.
  return matches[0] ?? null;
}

/**
 * Every record of exactly these changes, undone or not, newest first: the
 * changes a History entry lists, for `harbor restore` to find what the files
 * held before it.
 */
export async function recordsFor(changes: readonly Change[]): Promise<UndoRecord[]> {
  const wanted = changes.filter(isLocalChange).map(changeKey).sort().join('\0');
  if (wanted === '') return [];
  return (await readRecords()).filter((record) => record.changes.map(changeKey).sort().join('\0') === wanted);
}

/**
 * Whether this Mac already put back the files of a History entry: a record of
 * exactly these changes is marked undone. That is an undo whose files went
 * back while the server never heard it, so finishing it must not touch the
 * files again. Ask only after `findRecordFor` found no open record.
 */
export async function filesAlreadyBack(changes: readonly Change[]): Promise<boolean> {
  const wanted = changes.filter(isLocalChange).map(changeKey).sort().join('\0');
  if (wanted === '') return false;
  const records = await readRecords();
  return records.some((record) => record.undoneAt !== null && record.changes.map(changeKey).sort().join('\0') === wanted);
}

/** Put the files of one record back, unless one was edited after Harbor wrote it. */
export function undoRecord(given: UndoRecord, home: string = homedir()): Promise<{ ok: boolean; error?: string }> {
  return oneAtATime(() => undoNow(given, home));
}

async function undoNow(given: UndoRecord, home: string): Promise<{ ok: boolean; error?: string }> {
  // The copy in hand may be old: what counts is the record on disk now.
  const record = await readRecord(given.id);
  if (record === null) return { ok: false, error: 'Harbor no longer has what it needs to undo this change. Nothing was changed.' };
  if (record.undoneAt !== null) return { ok: false, error: 'This change was already undone.' };
  const settings = record.settings ?? [];
  for (const entry of settings) {
    try {
      await checkRestorable(entry, home);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
  // Files that already hold what they held before: an undo that stopped part way
  // (a file it could not write), or an apply cut off before it wrote them. They are
  // left alone, so the undo can be finished; read as "edited since", they made it
  // refuse for good.
  const back = new Set<RestoreEntry>();
  for (const entry of record.restore) {
    const present = await stat(entry.path).then(
      () => true,
      () => false
    );
    const now = present ? await readFile(entry.path) : null;
    if (entry.created === true ? now === null : now !== null && now.equals(restoreBytes(entry))) {
      back.add(entry);
      continue;
    }
    if (entry.afterSha === null) {
      if (present) return { ok: false, error: `${entry.path} exists again, so undo would overwrite it. Nothing was changed.` };
      continue;
    }
    if ((now === null ? null : sha256(now.toString('utf8'))) !== entry.afterSha) {
      return {
        ok: false,
        error: `${entry.path} was edited after Harbor changed it, so undo would lose that edit. Nothing was changed.`,
      };
    }
  }
  const folders = record.folders ?? [];
  for (const entry of folders) {
    try {
      await checkFolderRestorable(entry, home);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
  // Undo writes files too: what they hold now is kept first, like any write.
  try {
    await keepAll(
      [
        ...record.restore.map((entry) => entry.path),
        // A moved folder is at `away`; a removed one's `away` is Harbor's own copy.
        ...folders.flatMap((entry) => (entry.kind === 'moved' && entry.away !== undefined ? [entry.dir, entry.away] : [entry.dir])),
        ...settings.map((entry) => entry.path),
      ],
      'before Harbor undid a change',
      record.id
    );
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const failed = [
    ...(await putBackSettings(settings, home)),
    ...(await putBackFolders(folders)),
    ...(await putBack(record.restore.filter((entry) => !back.has(entry)))),
  ];
  if (failed.length > 0) return { ok: false, error: `Could not put back ${failed.join(', ')}.` };
  await saveRecord({ ...record, undoneAt: new Date().toISOString() });
  return { ok: true };
}
