// The projects the person took out of Harbor: `~/.harbor/hidden-projects.json`.
//
// "Remove from Harbor" never touches the repo. It only puts the repo here, and
// the scan (`discover.ts`) leaves a repo in this list out: Harbor stops listing,
// counting and checking it. The agents still read its files as before, and
// `harbor projects show` (or Settings in the app) takes it off the list again.
//
// A repo is kept by its absolute path, and by its git remote when it has one,
// so a project moved to another folder stays hidden. The file sits beside
// `repos.json` and is written under the same lock.

import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';

import { ensureConfigDir, updateFileLocked } from '../lock.js';
import { normalizeOriginUrl } from '../origin.js';
import { harborDir } from '../paths.js';

export interface HiddenProject {
  /** The repo's folder name when it was hidden: what the person calls it. */
  readonly name: string;
  /** The git top level, absolute. */
  readonly path: string;
  /** The normalized remote (or the local key of a repo with none); null when there was neither. */
  readonly origin: string | null;
  readonly hiddenAt: string;
}

interface HiddenFile {
  readonly version: 1;
  readonly projects: readonly HiddenProject[];
}

/** Read at call time, so `HARBOR_HOME` (a test's scratch home) is honoured. */
export function hiddenProjectsFile(): string {
  return join(harborDir(), 'hidden-projects.json');
}

function parseEntry(raw: unknown): HiddenProject[] {
  if (raw === null || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  const path = typeof obj.path === 'string' ? obj.path : '';
  if (!isAbsolute(path)) return [];
  const origin = typeof obj.origin === 'string' ? normalizeOriginUrl(obj.origin) : '';
  return [
    {
      name: typeof obj.name === 'string' && obj.name !== '' ? obj.name : basename(path),
      path,
      origin: origin === '' ? null : origin,
      hiddenAt: typeof obj.hiddenAt === 'string' ? obj.hiddenAt : '',
    },
  ];
}

/** The list in a file's text. Never throws: a broken file hides nothing, so no project goes missing by accident. */
export function parseHiddenProjects(raw: string): readonly HiddenProject[] {
  if (raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = parsed !== null && typeof parsed === 'object' ? (parsed as Partial<HiddenFile>).projects : undefined;
  if (!Array.isArray(rows)) return [];
  const byPath = new Map<string, HiddenProject>();
  for (const entry of rows.flatMap(parseEntry)) byPath.set(entry.path, entry);
  return [...byPath.values()];
}

/** The hidden projects as they stand. Never throws. */
export async function readHiddenProjects(): Promise<readonly HiddenProject[]> {
  try {
    return parseHiddenProjects(await readFile(hiddenProjectsFile(), 'utf8'));
  } catch {
    return [];
  }
}

/** Whether a repo is on the list: the same folder, or the same remote. */
export function isHidden(
  repo: { readonly path: string; readonly origin: string | null },
  hidden: readonly HiddenProject[]
): boolean {
  return hidden.some((entry) => entry.path === repo.path || (repo.origin !== null && entry.origin === repo.origin));
}

/** The hidden entry a repo matches, if any. */
export function hiddenEntryOf(
  repo: { readonly path: string; readonly origin: string | null },
  hidden: readonly HiddenProject[]
): HiddenProject | undefined {
  return (
    hidden.find((entry) => entry.path === repo.path) ??
    (repo.origin === null ? undefined : hidden.find((entry) => entry.origin === repo.origin))
  );
}

/** Read, change, write, under the lock every writer of Harbor's folder takes. */
async function update(change: (entries: readonly HiddenProject[]) => readonly HiddenProject[]): Promise<readonly HiddenProject[]> {
  await ensureConfigDir(harborDir());
  let next: readonly HiddenProject[] = [];
  await updateFileLocked(hiddenProjectsFile(), (existing) => {
    next = change(parseHiddenProjects(existing));
    const body: HiddenFile = { version: 1, projects: next };
    return `${JSON.stringify(body, null, 2)}\n`;
  });
  return next;
}

/** Put a repo on the list (again, if it was: the newest entry for a path wins). */
export async function hideProject(entry: HiddenProject): Promise<readonly HiddenProject[]> {
  return update((entries) => [...entries.filter((each) => each.path !== entry.path), entry]);
}

/** Take a hidden entry off the list, by the path it was hidden under. */
export async function showProject(path: string): Promise<readonly HiddenProject[]> {
  return update((entries) => entries.filter((each) => each.path !== path));
}
