// `harbor projects`: the projects Harbor lists, and taking one out of Harbor or
// bringing it back. The app's project menu ("Remove from Harbor...") and its
// Settings ("Hidden projects", "Bring back") run this same code.
//
// Hiding never touches the repo: it puts the repo in `hidden-projects.json`, and
// the scan leaves it out (`knowledge/hidden-projects.ts`). The agents still read
// its files as before. Where Harbor is on, it stays on: recall still works there.

import { homedir } from 'node:os';
import { basename, isAbsolute, resolve, sep } from 'node:path';

import { ConsoleUsageError } from '../console-format.js';
import { askYes } from '../console-prompt.js';
import { normalizeOriginUrl } from '../origin.js';
import { printable } from '../printable.js';
import { readRepoRegistry } from '../repos.js';
import type { SpacePromptIo } from '../space-choice.js';
import { repoOfCwd } from '../knowledge/discover.js';
import {
  hideProject,
  readHiddenProjects,
  showProject,
  type HiddenProject,
} from '../knowledge/hidden-projects.js';
import { discoverProjects } from '../knowledge/scan.js';
import { originOnDisk } from '../knowledge/tree.js';

export const PROJECTS_ACTIONS = ['list', 'hide', 'show'] as const;
export type ProjectsAction = (typeof PROJECTS_ACTIONS)[number];

export const PROJECTS_USAGE = [
  'harbor projects                     every project Harbor lists, and the ones you hid  (--json)',
  'harbor projects hide <name|path>    Harbor stops showing it; nothing in the folder is deleted  (--yes)',
  'harbor projects show <name|path>    Harbor shows a hidden project again',
].join('\n');

export interface ProjectsOptions {
  readonly action: ProjectsAction;
  readonly args: readonly string[];
  /** The folder a relative path is read from. */
  readonly cwd: string;
  /** `--yes`: hide without asking. */
  readonly yes: boolean;
  /** A terminal to ask in. */
  readonly interactive: boolean;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Repos under these folders are left out, as the scan leaves them (tests pass `[]`). */
  readonly skipUnder?: readonly string[];
  readonly io?: SpacePromptIo;
}

export interface ProjectRow {
  /** The id the app knows it by; null for a hidden project, which the app does not list. */
  readonly id: string | null;
  readonly name: string;
  readonly path: string;
  readonly origin: string | null;
  /** Harbor is on there (`harbor bind`): recall, learnings and guardrails. */
  readonly connected: boolean;
  readonly hidden: boolean;
  /** When it was hidden; only on a hidden project. */
  readonly hiddenAt?: string;
}

export interface ProjectsResult {
  readonly projects: readonly ProjectRow[];
  /** What changed, in a sentence; null for the list. */
  readonly done: string | null;
}

/** One word, safe to paste into a terminal. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9._@/-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/** What hiding means, in the words the app's confirm uses. */
export function hideWords(name: string, connected: boolean, bringBack: string): string {
  return (
    `Harbor stops showing ${name}. Nothing in the folder is deleted, and your agents still read its files. ` +
    `Bring it back any time with ${bringBack}.${connected ? ' Harbor stays on there, so recall still works.' : ''}`
  );
}

/** Every project: the ones the scan lists, then the hidden ones. */
async function listAll(opts: ProjectsOptions): Promise<ProjectRow[]> {
  const hidden = await readHiddenProjects();
  const found = await discoverProjects({
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.skipUnder === undefined ? {} : { skipUnder: opts.skipUnder }),
    hidden,
  });
  const connected = await connectedPaths();
  const shown: ProjectRow[] = found.repos.map((repo) => ({
    id: repo.id,
    name: repo.name,
    path: repo.path,
    origin: repo.origin ?? null,
    connected: repo.connected === true,
    hidden: false,
  }));
  const hiddenRows: ProjectRow[] = hidden.map((entry) => ({
    id: null,
    name: entry.name,
    path: entry.path,
    origin: entry.origin,
    connected: connected.has(entry.path),
    hidden: true,
    hiddenAt: entry.hiddenAt,
  }));
  return [...shown, ...hiddenRows];
}

/** The repos Harbor is on, by their main repo's path. */
async function connectedPaths(): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const entry of await readRepoRegistry()) {
    paths.add(repoOfCwd(entry.path) ?? entry.path);
  }
  return paths;
}

/** A word that names a folder rather than a project: it has a slash, or starts with `.` or `~`. */
function looksLikePath(word: string): boolean {
  return word.includes('/') || word.startsWith('.') || word.startsWith('~');
}

function absolute(word: string, cwd: string, home: string): string {
  if (word === '~') return home;
  if (word.startsWith(`~${sep}`)) return resolve(home, word.slice(2));
  return isAbsolute(word) ? resolve(word) : resolve(cwd, word);
}

/** The row a name or path names, among `rows`; throws with what to type instead. */
function pick(rows: readonly ProjectRow[], word: string, opts: ProjectsOptions, home: string): ProjectRow | null {
  if (looksLikePath(word)) {
    const path = absolute(word, opts.cwd, home);
    const root = repoOfCwd(path) ?? path;
    return rows.find((row) => row.path === root || row.path === path) ?? null;
  }
  const byId = rows.filter((row) => row.id === word);
  if (byId.length === 1) return byId[0]!;
  const byName = rows.filter((row) => row.name === word);
  if (byName.length > 1) {
    throw new ConsoleUsageError(
      `More than one project is called ${printable(word)}. Name the one you mean by its folder:\n` +
        byName.map((row) => `  ${printable(row.path)}`).join('\n')
    );
  }
  return byName[0] ?? null;
}

/** What to type to bring a hidden project back: its name when that is enough, else its folder. */
function showCommand(entry: { name: string; path: string }, hidden: readonly HiddenProject[]): string {
  const unique = hidden.filter((each) => each.name === entry.name).length <= 1;
  return `harbor projects show ${shellWord(unique ? entry.name : entry.path)}`;
}

async function hide(opts: ProjectsOptions, home: string): Promise<ProjectsResult> {
  const word = opts.args[0];
  if (word === undefined || opts.args.length !== 1) throw new ConsoleUsageError('harbor projects hide <name|path> [--yes]');
  const rows = await listAll(opts);
  let target = pick(
    rows.filter((row) => !row.hidden),
    word,
    opts,
    home
  );
  const already = target === null ? pick(rows.filter((row) => row.hidden), word, opts, home) : null;
  if (already) {
    const hidden = await readHiddenProjects();
    return { projects: rows, done: `Harbor already hides ${already.name}. To bring it back: ${showCommand(already, hidden)}` };
  }
  // A folder the scan does not list yet (no agent has worked there) can be hidden too.
  if (target === null && looksLikePath(word)) {
    const root = repoOfCwd(absolute(word, opts.cwd, home));
    if (root !== null && root !== home && root !== sep) {
      const origin = normalizeOriginUrl(originOnDisk(root));
      target = {
        id: null,
        name: basename(root),
        path: root,
        origin: origin === '' ? null : origin,
        connected: (await connectedPaths()).has(root),
        hidden: false,
      };
    }
  }
  if (target === null) {
    throw new ConsoleUsageError(`Harbor lists no project called ${printable(word)}. harbor projects lists them.`);
  }
  const entry: HiddenProject = {
    name: target.name,
    path: target.path,
    origin: target.origin,
    hiddenAt: new Date().toISOString(),
  };
  const bringBack = showCommand(entry, [...(await readHiddenProjects()), entry]);
  if (!opts.yes) {
    if (!opts.interactive) {
      throw new ConsoleUsageError(
        `Hiding ${printable(target.name)} needs a yes, and there is no terminal to ask in. ` +
          `To go ahead: harbor projects hide ${shellWord(word)} --yes`
      );
    }
    const output = opts.io?.output ?? process.stderr;
    output.write(`${printable(hideWords(target.name, target.connected, bringBack))}\n`);
    if (!(await askYes(`Remove ${printable(target.name)} from Harbor?`, opts.io))) {
      return { projects: rows, done: 'Nothing changed.' };
    }
  }
  await hideProject(entry);
  return {
    projects: rows.map((row) => (row.path === entry.path ? { ...row, id: null, hidden: true, hiddenAt: entry.hiddenAt } : row)),
    done:
      `Harbor no longer shows ${target.name}. Nothing in the folder changed. ` +
      `The app drops it at its next scan. To bring it back: ${bringBack}`,
  };
}

async function show(opts: ProjectsOptions, home: string): Promise<ProjectsResult> {
  const word = opts.args[0];
  if (word === undefined || opts.args.length !== 1) throw new ConsoleUsageError('harbor projects show <name|path>');
  const rows = await listAll(opts);
  const target = pick(
    rows.filter((row) => row.hidden),
    word,
    opts,
    home
  );
  if (target === null) {
    throw new ConsoleUsageError(`No hidden project is called ${printable(word)}. harbor projects lists the hidden ones.`);
  }
  await showProject(target.path);
  return {
    projects: rows.map((row) => (row.path === target.path ? { ...row, hidden: false } : row)),
    done: `Harbor shows ${target.name} again. The app lists it at its next scan.`,
  };
}

export async function runProjects(opts: ProjectsOptions): Promise<ProjectsResult> {
  const home = opts.home ?? homedir();
  switch (opts.action) {
    case 'list':
      return { projects: await listAll(opts), done: null };
    case 'hide':
      return hide(opts, home);
    case 'show':
      return show(opts, home);
  }
}

/** `/Users/me/code/x` as `~/code/x`. */
function tilde(path: string, home: string): string {
  return path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

export function renderProjects(result: ProjectsResult, home: string = homedir()): string {
  if (result.done !== null) return printable(result.done);
  const shown = result.projects.filter((row) => !row.hidden);
  const hidden = result.projects.filter((row) => row.hidden);
  const width = Math.max(0, ...result.projects.map((row) => row.name.length));
  const lines: string[] = [];
  const cell = (text: string, pad: number): string => printable(text).padEnd(pad);
  lines.push(shown.length === 0 ? 'No projects yet: Harbor lists a project once an agent works in it.' : `${shown.length} ${shown.length === 1 ? 'project' : 'projects'}`);
  for (const row of shown) {
    lines.push(`  ${cell(row.name, width)}  ${(row.connected ? 'Harbor on' : 'Harbor off').padEnd(10)}  ${printable(tilde(row.path, home))}`);
  }
  if (hidden.length > 0) {
    lines.push('', `Hidden (${hidden.length}): harbor projects show <name> brings one back`);
    for (const row of hidden) lines.push(`  ${cell(row.name, width)}  ${printable(tilde(row.path, home))}`);
  }
  return lines.join('\n');
}
