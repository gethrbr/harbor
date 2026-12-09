/**
 * The app's side of `harbor restore`: the versions Harbor kept of a file, or
 * of the files one History change wrote, and putting them back. The CLI's own
 * code does the work (`cli/src/knowledge/versions.ts`, through the applier's
 * one-at-a-time queue), so the app and the terminal restore the same way.
 */
import { recordsFor, restoreKept } from '../../cli/src/knowledge/apply/apply.js';
import {
  listVersions,
  readVersion,
  sameAsNow,
  versionsForChange,
  type Version,
} from '../../cli/src/knowledge/versions.js';
import type { HistoryRow } from './local-app.js';

/** One kept version, as the page shows it. */
export interface KeptVersion {
  id: string;
  at: string;
  path: string;
  kind: 'file' | 'folder' | 'absent';
  /** A file's size in bytes; null for a folder or nothing. */
  size: number | null;
  /** How many files a kept folder holds; null otherwise. */
  files: number | null;
  /** Why it was kept, in plain words ("before Harbor changed it"). */
  reason: string;
  /** The path holds exactly this version now. */
  current: boolean;
}

export type VersionsReply = { ok: true; versions: KeptVersion[] } | { ok: false; error: string };

/** One file put back: what it held just before is kept as `previous`, so this can be taken back. */
export interface RestoredFile {
  path: string;
  previous: string;
  /** The file was edited after Harbor's change, before this restore; that edit is kept too. */
  changedSince: boolean;
}

export type RestoreReply =
  | { ok: true; restored: RestoredFile[] }
  | { ok: false; cancelled: true; error: string }
  | { ok: false; error: string };

/** What the page may ask for: one file's versions, or one History change's. */
export interface VersionsQuery {
  historyId?: string;
  path?: string;
}

export interface VersionsDeps {
  /** One History row by its id, from the local app; null when there is none. */
  historyRow: (id: string) => Promise<HistoryRow | null>;
}

export interface RestoreDeps extends VersionsDeps {
  /** Asks the person, listing what will happen; true for yes. */
  confirm: (lines: readonly string[]) => Promise<boolean>;
}

const BEFORE_CHANGE = 'before Harbor changed it';

/** A query from the page, read as unknown: another process's value. */
export function asVersionsQuery(value: unknown): VersionsQuery | null {
  if (typeof value !== 'object' || value === null) return null;
  const query = value as Record<string, unknown>;
  const historyId = query['historyId'];
  const path = query['path'];
  if (historyId !== undefined && typeof historyId !== 'string') return null;
  if (path !== undefined && (typeof path !== 'string' || (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)))) return null;
  if (historyId === undefined && path === undefined) return null;
  return { ...(historyId === undefined ? {} : { historyId }), ...(path === undefined ? {} : { path }) };
}

/** The versions kept just before a History change, and what Harbor wrote to each file in it. */
async function changeVersions(
  historyId: string,
  deps: VersionsDeps
): Promise<{ versions: Version[]; after: Map<string, string | null> } | null> {
  const row = await deps.historyRow(historyId);
  if (row === null) return null;
  const record = (await recordsFor(row.changes))[0];
  if (record === undefined) return { versions: [], after: new Map() };
  const versions = (await versionsForChange(record.id)).filter((version) => version.reason === BEFORE_CHANGE);
  return { versions, after: new Map(record.restore.map((entry) => [entry.path, entry.afterSha])) };
}

async function shown(version: Version): Promise<KeptVersion> {
  return {
    id: version.id,
    at: version.at,
    path: version.path,
    kind: version.kind,
    size: version.kind === 'file' ? (version.size ?? 0) : null,
    files: version.kind === 'folder' ? (version.files?.length ?? 0) : null,
    reason: version.reason,
    current: await sameAsNow(version).catch(() => false),
  };
}

export async function versionsFor(raw: unknown, deps: VersionsDeps): Promise<VersionsReply> {
  const query = asVersionsQuery(raw);
  if (query === null) return { ok: false, error: 'Harbor could not read which versions to show.' };
  try {
    if (query.historyId !== undefined) {
      const found = await changeVersions(query.historyId, deps);
      if (found === null) return { ok: false, error: 'Harbor could not find that change in History. Reload the page.' };
      return { ok: true, versions: await Promise.all(found.versions.map(shown)) };
    }
    return { ok: true, versions: await Promise.all((await listVersions(query.path)).map(shown)) };
  } catch (err) {
    return { ok: false, error: `Harbor could not read its kept versions: ${(err as Error).message}` };
  }
}

/** "2026-12-08 10:42", in this Mac's time, for the question. */
function when(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Put versions back, after asking. `historyId` names the change they were
 * kept for, so a file edited since can be named in the answer; null when the
 * person picked a version of one file.
 */
export async function restoreFor(rawIds: unknown, rawHistoryId: unknown, deps: RestoreDeps): Promise<RestoreReply> {
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500 || !rawIds.every((id) => typeof id === 'string')) {
    return { ok: false, error: 'Harbor could not read which versions to restore, so it changed nothing.' };
  }
  if (rawHistoryId !== null && typeof rawHistoryId !== 'string') {
    return { ok: false, error: 'Harbor could not read which change this is, so it changed nothing.' };
  }
  const versions: Version[] = [];
  for (const id of rawIds as string[]) {
    const version = await readVersion(id);
    if (version === null) return { ok: false, error: 'Harbor no longer has that version, so it changed nothing. Reload the page.' };
    versions.push(version);
  }
  let after = new Map<string, string | null>();
  if (typeof rawHistoryId === 'string') {
    const found = await changeVersions(rawHistoryId, deps).catch(() => null);
    if (found !== null) after = found.after;
  }
  const lines = versions.map((version) =>
    version.kind === 'absent'
      ? `Take ${version.path} away: it was not there on ${when(version.at)}.`
      : `Put back ${version.path} as it was on ${when(version.at)}.`
  );
  if (!(await deps.confirm(lines))) return { ok: false, cancelled: true, error: 'Nothing was restored: you chose Cancel.' };
  const restored: RestoredFile[] = [];
  for (const version of versions) {
    const sha = after.get(version.path);
    try {
      const done = await restoreKept(version, sha === undefined ? undefined : { sha });
      restored.push({ path: version.path, previous: done.previous.id, changedSince: done.changedSince });
    } catch (err) {
      const before = restored.length === 0 ? 'Nothing was restored.' : `Restored before it: ${restored.map((file) => file.path).join(', ')}.`;
      return { ok: false, error: `Could not restore ${version.path}: ${(err as Error).message} ${before}` };
    }
  }
  return { ok: true, restored };
}
