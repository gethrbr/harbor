// The file that records where this machine's bound repositories live.
//
// The backend binds an origin; work on this machine happens at a path, and the
// server does not know the path. The daily job (`daily.ts`) and the sync cleanup
// (`retire-sync.ts`) need to find each checkout, and this file records it.
//
// A path in here is a claim about a moving target: repos get moved, renamed and
// deleted. Every reader re-validates, and a stale path is not a failure.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureConfigDir, updateFileLocked } from './lock.js';
import { normalizeOriginUrl } from './origin.js';
import { harborDir } from './paths.js';

export interface RepoEntry {
  /** Normalised, so it matches the allowlist and the server's binding key. */
  readonly originUrl: string;
  /** The git top level, absolute. */
  readonly path: string;
  readonly addedAt: string;
}

interface RegistryFile {
  readonly version: 1;
  readonly repos: readonly RepoEntry[];
}

/**
 * Resolved per call, never cached. `harborDir()` reads `HARBOR_HOME`, and
 * a module-level constant would freeze the test seam at import time - and, worse,
 * make a lock taken here hash a different path from one taken by a caller that
 * resolved it later. Two processes each holding "the" lock is the split-brain
 * `writer-lock-interlock.test.ts` exists to catch.
 */
export function repoRegistryFile(): string {
  return join(harborDir(), 'repos.json');
}

function parseEntry(raw: unknown): RepoEntry[] {
  if (raw === null || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  const originUrl =
    typeof obj.originUrl === 'string' ? normalizeOriginUrl(obj.originUrl) : '';
  const path = typeof obj.path === 'string' ? obj.path : '';
  if (originUrl === '' || path === '') return [];
  return [
    {
      originUrl,
      path,
      addedAt: typeof obj.addedAt === 'string' ? obj.addedAt : '',
    },
  ];
}

/**
 * Parse the file's contents, tolerating every malformed shape.
 *
 * Never throws. A corrupt `repos.json` means "no repos known", which makes
 * the daily job skip the repos - the correct fail-closed behaviour. Throwing
 * here would take the run down and, through it, the token refresh that keeps
 * the whole loop alive.
 *
 * Pure and separate from the read so the LOCKED writers below can parse the
 * bytes they were handed inside the critical section, rather than re-reading
 * the file and racing the thing the lock exists to prevent.
 */
export function parseRepoRegistry(raw: string): readonly RepoEntry[] {
  if (raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object') return [];
  const rows = (parsed as Partial<RegistryFile>).repos;
  if (!Array.isArray(rows)) return [];
  return dedupe(rows.flatMap(parseEntry));
}

/** The registry as it stands. Never throws, never returns null. */
export async function readRepoRegistry(): Promise<readonly RepoEntry[]> {
  try {
    return parseRepoRegistry(await readFile(repoRegistryFile(), 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Last write wins per PATH, and per ORIGIN only for the same path.
 *
 * Two checkouts of one repository on one machine is normal - a worktree, a
 * second clone for a long-lived branch - and both should receive context. So
 * the key is the path, not the origin.
 */
function dedupe(entries: readonly RepoEntry[]): RepoEntry[] {
  const byPath = new Map<string, RepoEntry>();
  for (const entry of entries) byPath.set(entry.path, entry);
  return [...byPath.values()];
}

/**
 * Read, change, write, under the same cross-process lock every other writer of
 * Harbor's config directory takes.
 *
 * The read and the write are one critical section: two atomic writes are not
 * atomic as a pair, and concurrent edits would resolve to whichever wrote last.
 * The transform parses the bytes the lock handed it, not a fresh read.
 */
async function update(
  change: (entries: readonly RepoEntry[]) => readonly RepoEntry[]
): Promise<readonly RepoEntry[]> {
  await ensureConfigDir(harborDir());
  let next: readonly RepoEntry[] = [];
  await updateFileLocked(repoRegistryFile(), (existing) => {
    next = dedupe(change(parseRepoRegistry(existing)));
    const body: RegistryFile = { version: 1, repos: next };
    return `${JSON.stringify(body, null, 2)}\n`;
  });
  return next;
}

/** Add or update one checkout. Returns the registry as it now stands. */
export async function rememberRepo(
  entry: RepoEntry
): Promise<readonly RepoEntry[]> {
  return update((entries) => [...entries, entry]);
}

/**
 * Register a checkout we are standing in, without letting it fail the caller.
 *
 * The seam `bind` uses (and `sync` did, until 0.6.0). It already knows the
 * two facts this file needs - it resolved the git root and the origin to do its
 * own job - so recording them costs one write and no new question. But it may
 * not FAIL for it: a lock contended by a concurrent hook or daily run must not
 * turn a successful bind into a red exit code. The registry is an optimisation
 * for the next daily run, never a precondition of this one.
 */
export async function noteCheckout(
  originUrl: string,
  path: string,
  now: Date = new Date()
): Promise<void> {
  try {
    await rememberRepo({
      originUrl: normalizeOriginUrl(originUrl),
      path,
      addedAt: now.toISOString(),
    });
  } catch {
    // Deliberately silent. See above.
  }
}
