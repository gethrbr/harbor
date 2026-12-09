// Nested instruction files and Codex: which ones Codex really loaded.
//
// Codex reads the instruction files on the path from the repo's top down to the
// folder it starts in, one per folder. A file at the top reaches every session in
// the repo; one in a nested folder reaches only sessions started in that folder or
// below. So a nested file is Codex's only where a Codex session in the window
// worked in its folder or below; elsewhere Codex is moved from `loadedBy` to
// `onlyInFolder`, "loaded only when Codex works in that folder". A folder that is
// gone from disk no longer counts.

import { realpathSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';

import type { KnowledgeItem, KnowledgeRepo } from './contract.js';
import { gitTopLevel, repoOfCwd } from './discover.js';

/** `rel` is `folder` or inside it (both repo-relative, `/`-separated, `''` for the top). */
function within(rel: string, folder: string): boolean {
  return folder === '' || rel === folder || rel.startsWith(`${folder}/`);
}

/**
 * A function that marks one item: a repo file in a nested folder that Codex loads,
 * where no Codex session worked in that folder or below, gets Codex moved to
 * `onlyInFolder`. Every other item is returned as it was.
 */
export function codexNestedFiles(
  repos: readonly KnowledgeRepo[],
  codexFolders: readonly string[]
): (item: KnowledgeItem) => KnowledgeItem {
  // Each folder Codex worked in, by its main repo (a worktree's folders count for its repo).
  const worked = new Map<string, string[]>();
  for (const folder of codexFolders) {
    const top = gitTopLevel(folder);
    const main = repoOfCwd(folder);
    if (top === null || main === null) continue;
    let real: string;
    try {
      real = realpathSync(folder);
    } catch {
      continue;
    }
    worked.set(main, [...(worked.get(main) ?? []), relative(top, real).split(sep).join('/')]);
  }
  const repoPath = new Map(repos.map((repo) => [repo.id, repo.path]));

  return (item) => {
    if (item.repoId === null || item.source.kind === 'skill' || !item.loadedBy.includes('codex')) return item;
    const root = repoPath.get(item.repoId);
    if (root === undefined) return item;
    const folder = relative(root, dirname(item.source.path)).split(sep).join('/');
    if (folder === '' || folder.startsWith('..')) return item;
    if ((worked.get(root) ?? []).some((rel) => within(rel, folder))) return item;
    return { ...item, loadedBy: item.loadedBy.filter((agent) => agent !== 'codex'), onlyInFolder: ['codex'] };
  };
}
