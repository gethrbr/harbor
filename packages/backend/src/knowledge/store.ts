/**
 * Where the knowledge manager keeps what it knows: JSON files in the local
 * edition's data folder, never database tables (plan section 6).
 *
 *   <data folder>/knowledge/<workspace>/snapshot.json   the last snapshot the CLI posted
 *   <data folder>/knowledge/<workspace>/state.json      findings, topics and open decisions
 *   <data folder>/knowledge/<workspace>/history.json    every change Harbor made, with its undo
 *
 * One folder per workspace, so a person in one workspace never sees or
 * decides another's findings. Files from before the folders (straight in
 * `knowledge/`) move into the folder of the first workspace that reads them:
 * on the local edition that is the one person who scanned.
 *
 * The data folder is `HARBOR_DATA_DIR` (`~/.harbor/data` when unset), the same
 * folder `LocalFolderStorage` writes, read at call time so a test's scratch
 * folder is honoured. Files are written whole, to a temp file renamed over the
 * old one, so a crash never leaves half a file. Writes are queued one at a
 * time: two requests in flight cannot interleave a read and a write.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { AppError } from '@/middleware/error-handler';

import type { UsageCount } from './checks';
import {
  type Change,
  type Finding,
  type HistoryEntry,
  type KnowledgeSnapshot,
  knowledgeSnapshotSchema,
} from './contract';
import type { FileAdd } from './writes';

/** What a Harbor-side change created, so an undo or a failed apply can take it back. */
export interface HarborUndo {
  conventionIds: string[];
  guardrailIds: string[];
  /** Harbor rules whose text was edited, with the text that puts each back. */
  edits?: { conventionId: string; before: string }[];
  /** Harbor rules this change retired; undo makes them live again. */
  retired?: string[];
}

/** A decision made but not yet confirmed by `/applied`. */
export interface PendingDecision {
  optionId: string;
  /** Set when the decision was narrowed to some rules. */
  itemIds?: string[];
  decidedAt: string;
  harbor: HarborUndo;
}

export interface KnowledgeState {
  builtAt: string;
  findings: Finding[];
  /** Item id to topic name. */
  topics: Record<string, string>;
  /** Finding id to the decision waiting for `/applied`. */
  pending: Record<string, PendingDecision>;
  /** Item id to its use counts; an item missing here is not measured. */
  usage: Record<string, UsageCount>;
  /** Edit id to a rule edit in a file, waiting for the app's `/applied`. */
  pendingEdits?: Record<string, PendingEdit>;
}

/**
 * A write to files (an edit, or adding, removing or moving rules), handed to
 * the desktop app and not yet confirmed. Harbor's side of it is already made.
 */
export interface PendingEdit {
  /** What History will say. */
  summary: string;
  /** Harbor-side changes, for History only; Harbor already made them. */
  harborChanges: Change[];
  /** The file side the app writes. */
  changes: Change[];
  /** What Harbor made, taken back if the app cannot write or never answers. */
  harbor: HarborUndo;
  /** Rules added to files, shown once the write is confirmed. */
  adds: FileAdd[];
  /** An edit of one rule's text: the stored snapshot shows the new text once written. */
  textEdit?: { itemId: string; to: string };
  /** The edits of several copies of one rule saved together, one per rule in a file. */
  textEdits?: { itemId: string; to: string }[];
  /** The rules this change touches: another change to them waits until it is reported. */
  itemIds?: string[];
  createdAt: string;
  /**
   * Set when the hour passed with no report: Harbor took back `takenBack`
   * (its side, less what could not be undone). The record stays a week, so a
   * late ok still wins: what the app wrote is what happened.
   */
  expired?: { at: string; takenBack: HarborUndo };
}

/** A rule in a file whose text a change rewrote: undo puts `before` back in the stored snapshot. */
export interface Retext {
  path: string;
  /** The rule's line after the edit, to tell it from a copy with the same text. */
  line?: number | null;
  before: string;
  after: string;
}

/** A history entry as stored: the contract's fields plus what undoes the Harbor side. */
export interface StoredHistoryEntry extends HistoryEntry {
  workspaceId: string | null;
  harbor: HarborUndo;
  /** Rules in files this change rewrote. */
  retexts?: Retext[];
}

/**
 * The value stored under `key`, own properties only: an id such as
 * "__proto__" or "constructor" finds nothing, never the object's prototype.
 * The store keeps its id-keyed records as plain JSON objects, so every read
 * and write by an id that came from a request goes through these two.
 */
export function ownValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string
): T | undefined {
  return record !== undefined &&
    Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

/** Sets `key` as an own property, so "__proto__" is a plain key and never swaps the prototype. */
export function setOwn<T>(
  record: Record<string, T>,
  key: string,
  value: T
): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export const EMPTY_UNDO: HarborUndo = { conventionIds: [], guardrailIds: [] };

/** `HARBOR_DATA_DIR/knowledge`, read at call time. */
export function knowledgeDir(): string {
  const dataDir =
    process.env.HARBOR_DATA_DIR?.trim() || join(homedir(), '.harbor', 'data');
  return join(dataDir, 'knowledge');
}

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** The files the store keeps per workspace. */
const STORE_FILES = ['snapshot.json', 'state.json', 'history.json'] as const;
type StoreFile = (typeof STORE_FILES)[number];

/** The workspace's own folder. Its id is encoded, so no id can name a path outside `knowledge/`. */
export function workspaceDir(workspaceId: string): string {
  if (workspaceId.length === 0) {
    throw new AppError('The knowledge store needs a workspace.', 500);
  }
  return join(knowledgeDir(), `ws-${encodeURIComponent(workspaceId)}`);
}

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    }
  );

/**
 * Moves the files from before the per-workspace folders into this
 * workspace's folder, the first time a workspace with no folder reads. A
 * workspace that already has a folder leaves them for no one else.
 */
async function claimUnkeyed(workspaceId: string): Promise<void> {
  const dir = workspaceDir(workspaceId);
  if (await exists(dir)) return;
  const found: StoreFile[] = [];
  for (const name of STORE_FILES) {
    if (await exists(join(knowledgeDir(), name))) found.push(name);
  }
  if (found.length === 0) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of found) {
    try {
      await rename(join(knowledgeDir(), name), join(dir, name));
    } catch (error) {
      // Another read moved it first.
      if (!isMissing(error)) throw error;
    }
  }
}

async function readJson(
  workspaceId: string,
  name: StoreFile
): Promise<unknown> {
  await claimUnkeyed(workspaceId);
  const path = join(workspaceDir(workspaceId), name);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new AppError(
      `Harbor could not read ${path}: ${(error as Error).message}. Check the folder's permissions, then scan again.`,
      500,
      error
    );
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new AppError(
      `${path} is not valid JSON, so Harbor cannot read what it stored there. Delete the file and scan again.`,
      500,
      error
    );
  }
}

async function writeJson(
  workspaceId: string,
  name: StoreFile,
  value: unknown
): Promise<void> {
  await claimUnkeyed(workspaceId);
  const dir = workspaceDir(workspaceId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, name);
  const temp = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    // Rules can hold anything a person wrote, so only this user may read them.
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw new AppError(
      `Harbor could not save ${target}: ${(error as Error).message}. Check that the folder can be written, then try again.`,
      500,
      error
    );
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs `task` after every write queued before it. Reads that feed a write go
 * inside the task, so the read and the write see no other write between them.
 */
export function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

/** The last snapshot posted, or null before the first scan. */
export async function readSnapshot(
  workspaceId: string
): Promise<KnowledgeSnapshot | null> {
  const raw = await readJson(workspaceId, 'snapshot.json');
  if (raw === undefined) return null;
  const parsed = knowledgeSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError(
      `The stored snapshot in ${workspaceDir(workspaceId)} does not match this version of Harbor. Scan again to replace it.`,
      500
    );
  }
  return parsed.data;
}

export function writeSnapshot(
  workspaceId: string,
  snapshot: KnowledgeSnapshot
): Promise<void> {
  return writeJson(workspaceId, 'snapshot.json', snapshot);
}

function isState(value: unknown): value is KnowledgeState {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<KnowledgeState>;
  return (
    Array.isArray(v.findings) &&
    typeof v.topics === 'object' &&
    v.topics !== null &&
    typeof v.pending === 'object' &&
    v.pending !== null &&
    typeof v.usage === 'object' &&
    v.usage !== null
  );
}

/** Findings, topics and open decisions, or null before the first scan. */
export async function readState(
  workspaceId: string
): Promise<KnowledgeState | null> {
  const raw = await readJson(workspaceId, 'state.json');
  return isState(raw) ? raw : null;
}

export function writeState(
  workspaceId: string,
  state: KnowledgeState
): Promise<void> {
  return writeJson(workspaceId, 'state.json', state);
}

/** Newest first. */
export async function readHistory(
  workspaceId: string
): Promise<StoredHistoryEntry[]> {
  const raw = await readJson(workspaceId, 'history.json');
  return Array.isArray(raw) ? (raw as StoredHistoryEntry[]) : [];
}

export function writeHistory(
  workspaceId: string,
  entries: StoredHistoryEntry[]
): Promise<void> {
  return writeJson(workspaceId, 'history.json', entries);
}

/** The contract's view of a stored entry: the Harbor-side undo ids stay on the server. */
export function toHistoryEntry(entry: StoredHistoryEntry): HistoryEntry {
  return {
    id: entry.id,
    at: entry.at,
    findingId: entry.findingId,
    summary: entry.summary,
    changes: entry.changes,
    undo: entry.undo,
    undoneAt: entry.undoneAt,
  };
}

/** Only these are written by the desktop app; the rest are applied here. */
export function isFileChange(change: Change): boolean {
  return (
    change.type === 'file-edit' ||
    change.type === 'file-delete' ||
    change.type === 'file-create' ||
    change.type === 'skill-setting' ||
    change.type === 'plugin-setting' ||
    change.type === 'skill-create' ||
    change.type === 'skill-remove' ||
    change.type === 'skill-move'
  );
}
