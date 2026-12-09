// `--project <name|path>` on `harbor knowledge`, `harbor needs` and `harbor
// instructions list`: the app's project picker, in the terminal. A project is
// typed back by its name, its id or its folder, and narrows to the same rules
// the picker shows (the app's `inPlace`): the ones written in that project, and
// the ones another project's file brings in there (`importedBy`).

import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

import { ConsoleUsageError } from '../console-format.js';
import type { KnowledgeItem, KnowledgeSnapshot } from './contract.js';

/** A project as the scan or the app names it; `path` when the scan has it. */
export interface ProjectRef {
  readonly id: string;
  readonly name: string;
  readonly path?: string;
}

/** Whether `wanted` is written as a folder: `.`, `~/code/x`, `/Users/me/x`, `../x`. */
function looksLikePath(wanted: string): boolean {
  return wanted === '.' || wanted === '~' || /^(?:~|\.{1,2})?\//.test(wanted) || wanted.startsWith('../');
}

function fullPath(wanted: string, cwd: string): string {
  if (wanted === '~') return homedir();
  if (wanted.startsWith('~/')) return resolve(homedir(), wanted.slice(2));
  return isAbsolute(wanted) ? resolve(wanted) : resolve(cwd, wanted);
}

/**
 * The project `wanted` names: its id, its name (any case) or its folder. A
 * folder is matched to a project's own path when the scan has one, else to
 * the project whose files sit in it (the app's summary names no paths).
 * Throws a usage error that lists the projects when none matches.
 */
export function resolveProject(
  repos: readonly ProjectRef[],
  wanted: string,
  opts: { readonly cwd: string; readonly items?: readonly Pick<KnowledgeItem, 'repoId' | 'source'>[] }
): string {
  const said = wanted.trim();
  if (looksLikePath(said)) {
    const folder = fullPath(said, opts.cwd).replace(/\/+$/, '');
    const byPath = repos.find((r) => r.path !== undefined && r.path.replace(/\/+$/, '') === folder);
    if (byPath !== undefined) return byPath.id;
    const counts = new Map<string, number>();
    for (const item of opts.items ?? []) {
      if (item.repoId !== null && item.source.path.startsWith(`${folder}/`)) {
        counts.set(item.repoId, (counts.get(item.repoId) ?? 0) + 1);
      }
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best !== undefined) return best[0];
  } else {
    const lower = said.toLowerCase();
    const repo = repos.find((r) => r.id.toLowerCase() === lower) ?? repos.find((r) => r.name.toLowerCase() === lower);
    if (repo !== undefined) return repo.id;
  }
  const names = repos.map((r) => r.name).sort((a, b) => a.localeCompare(b));
  throw new ConsoleUsageError(
    `Harbor's last scan has no project "${wanted}".${names.length > 0 ? ` It has: ${names.join(', ')}.` : ''} Give its name or its folder.`
  );
}

/** In that project, as the app's picker counts it: written there, or brought in there by an import. */
export function inProject(item: Pick<KnowledgeItem, 'repoId' | 'importedBy'>, repoId: string): boolean {
  return item.repoId === repoId || (item.importedBy ?? []).includes(repoId);
}

/**
 * The scan, as one project sees it: its repo, the rules and notes in it (`inProject`),
 * and the runs, stale lines, costs, facts, files and skills that belong to those. What
 * belongs to no project (the agents, the sessions count, budgets) is kept as it is.
 */
export function narrowSnapshot(snapshot: KnowledgeSnapshot, repoId: string): KnowledgeSnapshot {
  const items = snapshot.items.filter((item) => inProject(item, repoId));
  const ids = new Set(items.map((item) => item.id));
  const paths = new Set(items.map((item) => item.source.path));
  return {
    ...snapshot,
    repos: snapshot.repos.filter((r) => r.id === repoId),
    items,
    broken: snapshot.broken.filter((run) => ids.has(run.itemId)),
    stale: snapshot.stale.filter((line) => ids.has(line.itemId)),
    repoFacts: snapshot.repoFacts.filter((facts) => facts.repoId === repoId),
    context: snapshot.context.filter((cost) => cost.repoId === repoId),
    ...(snapshot.files === undefined ? {} : { files: snapshot.files.filter((file) => paths.has(file.path)) }),
    ...(snapshot.skills === undefined ? {} : { skills: snapshot.skills.filter((skill) => skill.repoId === repoId) }),
    ...(snapshot.skillSources === undefined
      ? {}
      : { skillSources: snapshot.skillSources.filter((source) => source.repoId === repoId) }),
  };
}
