// The file side of a knowledge manager write, the same for both doors.
//
// The backend decides and answers the changes this Mac must make; this writes
// them through the applier (show the diff, ask, keep undo data, write). The
// desktop app calls it from its IPC handler with its native dialog as the
// confirm step and the file list of its last scan; `harbor needs fix` calls it
// with a y/N question and a scan run in process.

import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';

import type { KnowledgeSnapshot } from '../contract.js';
import {
  applyFileChanges,
  asFileChanges,
  filesAlreadyBack,
  findRecordFor,
  isLocalChange,
  isSettingChange,
  undoRecord,
  type ApplyOutcome,
  type Confirm,
} from './apply.js';
import type { ApplyResult, Change } from './changes.js';
import { outsideScan } from './guard.js';
import { setScannedRepos } from './skill-settings.js';

/**
 * What the last scan of this Mac read: every file Harbor may change. Whoever
 * scans also hands the repos it found to `setScannedRepos`, which the skill
 * checks read.
 */
export interface ScannedMac {
  readonly files: ReadonlySet<string>;
  /** Rules files an agent reads that are not there yet (`giveFiles`): Give may make them. */
  readonly makeable?: ReadonlySet<string>;
}

/**
 * The files of a scan, read as the desktop app reads them off
 * `harbor knowledge --send --json`, and its repos handed to the skill checks.
 */
export function scannedFrom(snapshot: KnowledgeSnapshot): ScannedMac {
  // `isAbsolute`, not a leading `/`: on Windows every path starts with a drive (C:\).
  const absolute = (path: unknown): path is string => typeof path === 'string' && isAbsolute(path);
  const files = new Set<string>();
  for (const item of snapshot.items) if (absolute(item.source.path)) files.add(item.source.path);
  for (const file of snapshot.files ?? []) if (absolute(file.path)) files.add(file.path);
  setScannedRepos([...new Set(snapshot.repos.map((repo) => repo.path).filter(absolute))]);
  const makeable = new Set((snapshot.giveFiles ?? []).map((give) => give.path).filter(absolute));
  return { files, makeable };
}

/**
 * Write the changes the backend answered, after `confirm` says yes. Refuses
 * (writes nothing) when a change is malformed or names a file the scan did not
 * read. Never throws: the answer is what `/applied` must hear.
 */
export async function writeChanges(
  changes: readonly Change[],
  confirm: Confirm,
  scanned: ScannedMac,
  home: string = homedir()
): Promise<ApplyOutcome> {
  if (!changes.some(isLocalChange)) return { ok: true };
  const local = asFileChanges(changes);
  if (local === null) return { ok: false, error: 'Harbor could not read these changes, so nothing was written. Scan again.' };
  const refused = outsideScan(local, scanned.files, scanned.makeable);
  if (refused !== null) return { ok: false, error: refused };
  return applyFileChanges(local, confirm, home);
}

/** One History entry, as far as putting its files back reads it. */
export interface UndoableEntry {
  readonly changes: readonly Change[];
  readonly undo: readonly Change[];
}

/** Whether a History entry changed anything on this Mac, so undoing it must put files back first. */
export function wroteFiles(entry: Pick<UndoableEntry, 'changes'>): boolean {
  return entry.changes.some(isLocalChange);
}

/**
 * Put back the files of one History entry, before the server is told to undo
 * its side. This Mac's undo record is preferred: it holds what the files said
 * before. Without it, the entry's own reverse changes are written (asked
 * through `confirm`), except a file Harbor made, which only the record can
 * prove is still the one Harbor wrote. `scanned` is read on that path, and
 * before a record puts back a setting: a project's settings file is changed
 * only in a repo the last scan read, and the CLI holds no scan until it runs one.
 * Files this Mac already put back (an undo the server never heard) are left
 * alone, so the undo can be finished.
 */
export async function putFilesBack(
  entry: UndoableEntry,
  confirm: Confirm,
  scanned: () => Promise<ScannedMac>,
  home: string = homedir()
): Promise<ApplyResult> {
  const record = await findRecordFor(entry.changes);
  if (record !== null) {
    // E2E proof, 2026-12-07: `harbor history undo` of "Turn them off" (skills) refused
    // shop-api's settings.local.json as "not in Harbor's last scan of this Mac".
    if (entry.changes.some(isSettingChange)) await scanned();
    return undoRecord(record, home);
  }
  // An undo whose files went back while the server never heard it: finish it without touching them.
  if (await filesAlreadyBack(entry.changes)) return { ok: true };
  if (entry.changes.some((change) => change.type === 'file-create')) {
    return {
      ok: false,
      error: 'Harbor no longer has its record of the file it made, so it left it in place. Delete it yourself if you want it gone.',
    };
  }
  if (!entry.undo.some(isLocalChange)) return { ok: true };
  const { stale: _stale, ...result } = await writeChanges(entry.undo, confirm, await scanned(), home);
  return result;
}
