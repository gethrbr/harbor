// `.claude/docs/.harbor-managed`: says which documents in a repo are ours, and
// what we last wrote into each one.
//
// Nothing writes it now, but existing installs have these files. `retire-sync.ts`
// takes back the files a manifest claims (only where the digest still matches),
// and `context-budget.ts` counts what they cost an agent.
//
// No runtime dependency, deliberately; `node:crypto` is builtin.
// Ownership contract: anything not listed belongs to a human and is never
// removed or overwritten. A missing or unreadable manifest means we own nothing.

import { createHash } from 'node:crypto';

/** The directory we own inside a user's repo. Repo-relative. */
export const DOCS_DIR = '.claude/docs';

/**
 * The manifest's own name, beside the documents it lists.
 *
 * It sits in `git status` in the user's own repo. `manifest-file.ts` is what
 * every call site uses to find, read and remove it.
 */
export const MANIFEST_FILE = '.harbor-managed';

/** One entry: a file we wrote, and the digest of the bytes we wrote into it. */
export interface ManifestEntry {
  readonly file: string;
  /** Lowercase hex sha256 of the content, or `null` for a v1 row. */
  readonly sha256: string | null;
}

export interface ParsedManifest {
  /** Every file the manifest claims, in the order it lists them. */
  readonly files: readonly string[];
  /** `file → sha256`. Absent for any file a v1 writer recorded. */
  readonly hashes: ReadonlyMap<string, string>;
  /**
   * The workspace whose bundle wrote this manifest, or null when it has no
   * stamp. It lets an empty document set be read as "the user disconnected
   * everything" rather than "the workspace changed". This module only carries it.
   */
  readonly workspaceId: string | null;
}

const HEADER = [
  '# Files in this directory that harbor maintains.',
  '# Anything not listed here was written by a human and is never touched.',
];

/**
 * The hash comment. The digest is a comment rather than a column because readers
 * take each non-`#` line as a whole filename, so a column would read as a file
 * that does not exist. Comments are skipped by older readers.
 *
 * `# sha256 <hex>  <filename>` uses `shasum`'s column order.
 */
const HASH_PREFIX = '# sha256 ';
const HASH_LINE = /^#\s*sha256\s+([0-9a-f]{64})\s+(.+)$/;

/**
 * The provenance line, `# workspace: <id>`. An empty document set plus a stamp
 * from this workspace means the user disconnected everything and authorises a
 * reclaim; with another workspace's stamp (or none) it is ambiguous and prunes
 * nothing.
 *
 * `renderManifest` must re-emit the stamp: dropping it on a write means the
 * repo can never be reclaimed again.
 */
const WORKSPACE_PREFIX = '# workspace: ';

/**
 * A name one of our writers could have recorded: relative, one file or one
 * folder and one file, no `..`, no backslash. Documents write `file.md` or
 * `folder/file.md` (`relativePathFor`), skills `SKILL.md` or `<slug>/SKILL.md`.
 *
 * A repo's manifest is written by whoever commits to the repo, so a name like
 * `../../.ssh/id_ed25519` must never be acted on. Every reader drops such names.
 */
export function isClaimableName(file: string): boolean {
  if (file.includes('\\') || file.startsWith('/')) return false;
  const segments = file.split('/');
  return (
    segments.length <= 2 &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && !segment.includes('..'))
  );
}

/** Lowercase hex sha256 of a document body, as UTF-8 - the bytes we write. */
export function hashDocument(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Read a manifest of either version.
 *
 * A v1 manifest (names only) parses to its names with an empty hash map, which
 * callers must treat as unverifiable, never as unchanged.
 */
export function parseManifest(raw: string): ParsedManifest {
  const files: string[] = [];
  const hashes = new Map<string, string>();
  let workspaceId: string | null = null;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('#')) {
      const match = trimmed.match(HASH_LINE);
      if (match) {
        hashes.set(match[2]!.trim(), match[1]!);
      } else if (trimmed.startsWith(WORKSPACE_PREFIX)) {
        workspaceId = trimmed.slice(WORKSPACE_PREFIX.length).trim() || null;
      }
      continue;
    }
    if (isClaimableName(trimmed)) files.push(trimmed);
  }

  // A digest for a file the manifest does not claim is noise at best and a
  // claim on somebody's file at worst. The names are what establish ownership.
  for (const file of hashes.keys()) {
    if (!files.includes(file)) hashes.delete(file);
  }

  return { files, hashes, workspaceId };
}

/**
 * Render a manifest.
 *
 * Everything the format carries goes through here, including a stamp this
 * module does not otherwise care about - see `WORKSPACE_PREFIX`. Ordering is the
 * caller's: names in the order they were written, digests after them.
 */
export function renderManifest(
  entries: readonly ManifestEntry[],
  workspaceId?: string | null
): string {
  const names = entries.map((entry) => entry.file);
  const digests = entries
    .filter((entry) => entry.sha256 !== null)
    .map((entry) => `${HASH_PREFIX}${entry.sha256}  ${entry.file}`);
  return [
    ...HEADER,
    ...(workspaceId ? [`${WORKSPACE_PREFIX}${workspaceId}`] : []),
    ...names,
    ...digests,
    '',
  ].join('\n');
}
