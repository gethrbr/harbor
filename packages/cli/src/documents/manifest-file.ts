// Finding the marker on disk.
//
// The marker answers "is this file ours", so its name lives behind these
// functions: a reader that only knew a different name would treat our files as a
// human's and never remove them.
//
// `manifest.ts` keeps the format and stays dependency-free and pure; this file
// holds the `node:fs` half. Nothing writes a marker now; what is left is finding
// existing ones and taking back what they claim (`retire-sync.ts`).

import fsp from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import { hashDocument, MANIFEST_FILE } from './manifest.js';

/** The marker in `dir`, or `null` when there is none. */
export async function findManifestFile(dir: string): Promise<string | null> {
  const candidate = join(dir, MANIFEST_FILE);
  const found = await fsp
    .stat(candidate)
    .then((stats) => stats.isFile())
    .catch(() => false);
  return found ? candidate : null;
}

/** The marker's contents, or `null` when there is none. */
export async function readManifestFile(dir: string): Promise<string | null> {
  return fsp.readFile(join(dir, MANIFEST_FILE), 'utf8').catch(() => null);
}

/** Remove the marker. A stray one claims files that are listed nowhere else. */
export async function removeManifestFiles(dir: string): Promise<void> {
  await fsp.rm(join(dir, MANIFEST_FILE), { force: true });
}

/**
 * Delete one file a marker claims, only when it is provably still ours.
 *
 * A repo's marker is written by whoever commits, so a claim is a request, not a
 * fact. Beyond `parseManifest`'s name checks: the file's folder must resolve
 * inside `dir`; a symlink or directory is never ours; and the marker must hold a
 * digest that still matches the bytes. `forked` and `kept` delete nothing, and
 * the caller leaves the name out of the next marker.
 *
 * `unverified: 'remove'` lifts only the digest rule, for a marker no repo can
 * write or a name our own code chose.
 */
export async function removeClaimedFile(
  dir: string,
  file: string,
  hashes: ReadonlyMap<string, string>,
  options: { readonly unverified?: 'keep' | 'remove' } = {}
): Promise<'removed' | 'forked' | 'kept'> {
  const target = join(dir, file);
  const stats = await fsp.lstat(target).catch(() => null);
  if (stats === null) return 'removed';
  if (!stats.isFile()) return 'kept';

  const [root, parent] = await Promise.all([
    fsp.realpath(dir),
    fsp.realpath(dirname(target)),
  ]);
  if (parent !== root && !parent.startsWith(root + sep)) return 'kept';

  const recorded = hashes.get(file);
  if (recorded === undefined) {
    if (options.unverified !== 'remove') return 'kept';
  } else if (hashDocument(await fsp.readFile(target, 'utf8')) !== recorded) {
    return 'forked';
  }

  await fsp.rm(target, { force: true });
  return 'removed';
}
