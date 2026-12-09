// A repo's files and its origin, read off the disk without running git.
//
// The scanner never starts git (or any program) in a repo: the folders it reads come
// from transcripts, so any of them may be a cloned repo, and a repo's own git config
// can make git run code (`core.fsmonitor`, hooks). So the working tree is walked on
// disk instead of `git ls-files`, and the origin is read from the git config file
// instead of `git remote get-url`.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** How deep the walk goes below the repo's top: `a/b/c/d/e/f` is 6. */
export const MAX_TREE_DEPTH = 6;
/** The most entries (files and folders) the walk visits in one repo. */
export const MAX_TREE_ENTRIES = 20_000;

/** Folders never walked: git's own, and installed packages. */
const NEVER_WALKED: ReadonlySet<string> = new Set(['.git', 'node_modules']);

/**
 * The plain lines of the repo's top `.gitignore`: a name (`dist`, `CLAUDE.local.md`) or a
 * path from the top (`/tmp-output/`, `.cache/builds/`). Lines with a wildcard or a
 * `!` are left out, so the walk may list a file git would ignore, never hide one it keeps.
 */
interface Ignored {
  /** Names ignored at any depth; `dirOnly` when written with a trailing `/`. */
  readonly names: ReadonlyMap<string, boolean>;
  /** Paths from the top, `/`-separated. */
  readonly paths: ReadonlyMap<string, boolean>;
}

function ignoredOf(root: string): Ignored {
  const names = new Map<string, boolean>();
  const paths = new Map<string, boolean>();
  let text = '';
  try {
    if (statSync(join(root, '.gitignore')).size <= 256 * 1024) text = readFileSync(join(root, '.gitignore'), 'utf8');
  } catch {
    return { names, paths };
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('!') || /[*?[\]\\]/.test(line)) continue;
    const dirOnly = line.endsWith('/');
    const bare = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (bare === '' || bare.split('/').some((part) => part === '..' || part === '.')) continue;
    // A pattern with a `/` before its end is a path from the top; without one it is a name anywhere.
    if (line.replace(/\/+$/, '').includes('/')) paths.set(bare, dirOnly);
    else names.set(bare, dirOnly);
  }
  return { names, paths };
}

function isIgnored(ignored: Ignored, rel: string, name: string, isDir: boolean): boolean {
  const byName = ignored.names.get(name);
  if (byName !== undefined && (isDir || !byName)) return true;
  const byPath = ignored.paths.get(rel);
  return byPath !== undefined && (isDir || !byPath);
}

export interface RepoTree {
  /** Every file and link, repo-relative and `/`-separated. */
  readonly files: string[];
  /** Every folder walked, repo-relative and `/`-separated; `''` is the top. */
  readonly dirs: Set<string>;
}

/**
 * The repo's files, walked on disk breadth first from its top: never into `.git`,
 * `node_modules`, a nested repo or worktree (a folder with its own `.git`), a folder
 * reached through a link, or what the top `.gitignore` names plainly; at most
 * `MAX_TREE_DEPTH` folders deep and `MAX_TREE_ENTRIES` entries. Starts no process.
 */
export function repoTree(root: string, limits: { maxDepth?: number; maxEntries?: number } = {}): RepoTree {
  const maxDepth = limits.maxDepth ?? MAX_TREE_DEPTH;
  const maxEntries = limits.maxEntries ?? MAX_TREE_ENTRIES;
  const ignored = ignoredOf(root);
  const files: string[] = [];
  const dirs = new Set<string>(['']);
  let seen = 0;
  let level: string[] = [''];
  for (let depth = 0; level.length > 0 && depth <= maxDepth; depth += 1) {
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try {
        entries = readdirSync(dir === '' ? root : join(root, dir), { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (seen >= maxEntries) return { files, dirs };
        seen += 1;
        const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (NEVER_WALKED.has(entry.name) || isIgnored(ignored, rel, entry.name, true)) continue;
          if (hasGit(join(root, rel))) continue;
          dirs.add(rel);
          if (depth < maxDepth) next.push(rel);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          if (!isIgnored(ignored, rel, entry.name, false)) files.push(rel);
        }
      }
    }
    level = next;
  }
  return { files, dirs };
}

function hasGit(dir: string): boolean {
  try {
    statSync(join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/** The repo's git dir shared by its worktrees: `.git`, or the one a `.git` file and its `commondir` name. */
function commonGitDir(top: string): string | null {
  const dotGit = join(top, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const own = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
    if (own === undefined) return null;
    const ownDir = resolve(top, own);
    try {
      return realpathSync(resolve(ownDir, readFileSync(join(ownDir, 'commondir'), 'utf8').trim()));
    } catch {
      return ownDir;
    }
  } catch {
    return null;
  }
}

/**
 * The `origin` remote's URL as the repo's git config file writes it, or `null`.
 * Read as text, the way `git remote get-url origin` would answer for a plain config;
 * `insteadOf` rewrites and included files are not followed.
 */
export function originOnDisk(top: string): string | null {
  const gitDir = commonGitDir(top);
  if (gitDir === null) return null;
  let text: string;
  try {
    const path = join(gitDir, 'config');
    if (statSync(path).size > 1024 * 1024) return null;
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let inOrigin = false;
  let url: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]$/.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const entry = /^url\s*=\s*(.*)$/i.exec(line);
    // The first `url` is the one git answers with; a quoted value loses its quotes.
    if (entry !== null && url === null) url = (entry[1] ?? '').replace(/^"(.*)"$/, '$1').trim() || null;
  }
  return url;
}
