/**
 * Where a chat works now, when the agent moved its work out of the folder the chat
 * started in: into a worktree it added (`git worktree add`), or a second clone or
 * worktree of the same repo it `cd`s into for its commands, or files it edits there by
 * their absolute path. Read on the pass over the transcript's tool calls that finds
 * the edited files (`thread.ts`), so it costs no pass of its own.
 *
 * Only a folder of the same repository counts: a git work tree with the same git
 * common dir, or with the same `origin` remote. A `cd` into an unrelated repo (to read
 * another project) says nothing about where this chat's work is, and is left out.
 * The branch is read off the folder's git HEAD on the disk, never by running git.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { gitTopLevel } from '../knowledge/discover.js';
import { originOnDisk } from '../knowledge/tree.js';
import { normalizeOriginUrl } from '../origin.js';

/** How the move was seen, strongest first. */
export type WorkingHow = 'worktree' | 'cd' | 'edit' | 'cwd';

/** The folder a chat's latest work happens in, when it is not the one it started in. */
export interface WorkingIn {
  /** The work tree's top folder. */
  readonly cwd: string;
  /** The branch checked out there; absent on a detached HEAD or when it cannot be read. */
  readonly branch?: string;
  /** When the work moved there, ISO: the first sign of it in the latest run of signs there. */
  readonly since: string;
  /** The strongest sign of the move in that run. */
  readonly how: WorkingHow;
  /** 'worktree': it shares the chat's folder's git dir; 'clone': a checkout of its own with the same origin. */
  readonly kind: 'worktree' | 'clone';
  /**
   * The folder is no longer on the disk: a worktree the agent added from this repo and
   * removed again. The branch is the one its commands named (`git worktree add -b`,
   * `git switch -c`, `git push -u`). Folder tools (terminal, Changes, open folder) stay
   * in the folder the chat started in.
   */
  readonly gone?: true;
}

const STRENGTH: Readonly<Record<WorkingHow, number>> = { worktree: 4, cd: 3, edit: 2, cwd: 1 };

/** Signs kept, the newest: enough for any chat, and memory stays bounded on a long one. */
const SIGNS_MAX = 4000;

interface Sign {
  readonly dir: string;
  readonly at: string;
  readonly how: WorkingHow;
  /** For a worktree the agent added: the folder `git worktree add` ran in. */
  readonly from?: string;
}

/** A branch a command named for a folder: made there, switched to, or pushed from it. */
interface BranchHint {
  readonly dir: string;
  readonly branch: string;
}

/** Collects the signs of where the work happens while a pass reads the tool calls. */
export interface WorkTracker {
  /** The chat's own folder, from a row that names it; the first one named is kept. */
  start(cwd: unknown): void;
  /** A shell command the agent ran, in `cwd` when the row says (else the chat's folder). */
  command(command: unknown, at: unknown, cwd?: unknown): void;
  /** A file the agent changed. Only an absolute path says where. */
  file(path: unknown, at: unknown): void;
  /** The folder the agent's tool ran in, where the row says (Claude Code's `cwd`, Codex's `workdir`). */
  ranIn(cwd: unknown, at: unknown): void;
  /** Where the chat works now, or null when it is still where it started (or nobody can say). */
  done(): WorkingIn | null;
}

/** `~`, `~/x` and `$HOME/x` made absolute; quotes taken off. */
function expandDir(raw: string): string {
  let dir = raw.trim();
  if ((dir.startsWith('"') && dir.endsWith('"')) || (dir.startsWith("'") && dir.endsWith("'"))) dir = dir.slice(1, -1);
  if (dir === '~') return homedir();
  if (dir.startsWith('~/')) return join(homedir(), dir.slice(2));
  if (dir === '$HOME' || dir === '${HOME}') return homedir();
  if (dir.startsWith('$HOME/')) return join(homedir(), dir.slice(6));
  if (dir.startsWith('${HOME}/')) return join(homedir(), dir.slice(8));
  return dir;
}

/** One shell word at the start of `text`: quoted or bare. */
const WORD = String.raw`("[^"]*"|'[^']*'|[^\s;&|]+)`;

/** A leading `cd <dir>` followed by `&&`, `;` or a new line (or nothing: a bare `cd`). */
const LEADING_CD = new RegExp(String.raw`^\s*cd\s+${WORD}\s*(?:&&|;|\n|$)`);

/** `git worktree add [options] <path>`; options that take a value are skipped with it. */
const WORKTREE_ADD = /\bgit\s+(?:-C\s+("[^"]*"|'[^']*'|\S+)\s+)?worktree\s+add\s+([^\n;&|]*)/g;

/** `git -C <dir>` at the start of a command. */
const GIT_C = new RegExp(String.raw`^\s*git\s+-C\s+${WORD}`);

/** Words of a shell fragment, quotes taken off. */
function wordsOf(rest: string): string[] {
  return (rest.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
}

/** What `git worktree add` was given, from the words after `add`: the path, and the branch it checks out when it says. */
function worktreeArgs(rest: string): { path: string; branch: string | null } | null {
  const words = wordsOf(rest);
  let made: string | null = null;
  let detach = false;
  const positional: string[] = [];
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? '';
    if (word === '-b' || word === '-B') {
      made = words[at + 1] ?? null;
      at += 1;
      continue;
    }
    if (word === '--reason') {
      at += 1;
      continue;
    }
    if (word === '-d' || word === '--detach') detach = true;
    if (word.startsWith('-')) continue;
    positional.push(word);
  }
  const path = positional[0];
  if (path === undefined) return null;
  if (detach) return { path, branch: null };
  if (made !== null) return { path, branch: made };
  // `git worktree add <path> <branch>` checks the branch out; a remote ref, a sha or
  // HEAD detaches. With no commit named, git makes a branch named after the folder.
  const commit = positional[1];
  if (commit === undefined) return { path, branch: basename(path) };
  if (/^(?:HEAD|origin\/|[0-9a-f]{7,40}$)/.test(commit)) return { path, branch: null };
  return { path, branch: commit };
}

/** The worktrees a command adds: where, from which folder, and on which branch when it says. */
function worktreesAdded(command: string, base: string | null, against: (raw: string, from: string | null) => string | null): { dir: string; from: string | null; branch: string | null }[] {
  const out: { dir: string; from: string | null; branch: string | null }[] = [];
  for (const match of command.matchAll(WORKTREE_ADD)) {
    const from = match[1] === undefined ? base : against(match[1], base);
    const args = worktreeArgs(match[2] ?? '');
    if (args === null) continue;
    const dir = against(args.path, from);
    if (dir !== null) out.push({ dir, from, branch: args.branch });
  }
  return out;
}

/** `dir` made absolute against `from`, `~` and quotes handled; null when it cannot be. */
function againstDir(raw: string, from: string | null): string | null {
  const dir = expandDir(raw);
  if (isAbsolute(dir)) return resolve(dir);
  return from === null ? null : resolve(from, dir);
}

/** The folder a command's git calls run in: its leading `cd`, or `git -C`, else `cwd`. */
function commandBase(command: string, cwd: string | null): string | null {
  const cd = LEADING_CD.exec(command);
  if (cd?.[1] !== undefined) return againstDir(cd[1], cwd) ?? cwd;
  const gitC = GIT_C.exec(command);
  if (gitC?.[1] !== undefined) return againstDir(gitC[1], cwd) ?? cwd;
  return cwd;
}

/** `git switch -c <b>` and `git checkout -b <b>`, with an optional `git -C <dir>`. */
const BRANCH_MADE = /\bgit\s+(?:-C\s+("[^"]*"|'[^']*'|\S+)\s+)?(?:switch\s+(?:-c|-C|--create|--force-create)|checkout\s+(?:-b|-B))\s+("[^"]*"|'[^']*'|[^\s;&|]+)/g;

/** `git push ...`, with an optional `git -C <dir>`: read on only when it sets the upstream. */
const PUSH = /\bgit\s+(?:-C\s+("[^"]*"|'[^']*'|\S+)\s+)?push\s+([^\n;&|]*)/g;

/** The branch `git push -u <remote> <ref>` pushes; null without `-u` or a branch named. */
function pushedBranch(rest: string): string | null {
  const words = wordsOf(rest);
  if (!words.some((word) => word === '-u' || word === '--set-upstream' || /^-[a-zA-Z]*u[a-zA-Z]*$/.test(word))) return null;
  const positional = words.filter((word) => !word.startsWith('-'));
  const ref = positional[1];
  if (ref === undefined) return null;
  const branch = ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : ref;
  const name = branch.replace(/^refs\/heads\//, '');
  return name === '' || name === 'HEAD' ? null : name;
}

/** The branches a command names for its folders: a worktree's, a new branch's, a pushed one's. */
export function branchHints(command: string, cwd: string | null): BranchHint[] {
  const base = commandBase(command, cwd);
  const out: BranchHint[] = [];
  for (const added of worktreesAdded(command, base, againstDir)) {
    if (added.branch !== null) out.push({ dir: added.dir, branch: added.branch });
  }
  for (const match of command.matchAll(BRANCH_MADE)) {
    const dir = match[1] === undefined ? base : againstDir(match[1], base);
    const branch = (match[2] ?? '').replace(/^(["'])(.*)\1$/, '$2');
    if (dir !== null && branch !== '') out.push({ dir, branch });
  }
  for (const match of command.matchAll(PUSH)) {
    const dir = match[1] === undefined ? base : againstDir(match[1], base);
    const branch = pushedBranch(match[2] ?? '');
    if (dir !== null && branch !== null) out.push({ dir, branch });
  }
  return out;
}

/** The folders a command works in, each with its sign: a leading `cd`, `git -C`, `git worktree add`. */
export function commandDirs(command: string, cwd: string | null): { dir: string; how: WorkingHow }[] {
  return commandSigns(command, cwd).map(({ dir, how }) => ({ dir, how }));
}

/** {@link commandDirs}, with the folder each added worktree was added from. */
function commandSigns(command: string, cwd: string | null): { dir: string; how: WorkingHow; from?: string }[] {
  const out: { dir: string; how: WorkingHow; from?: string }[] = [];
  let base = cwd;
  const cd = LEADING_CD.exec(command);
  if (cd?.[1] !== undefined) {
    const dir = againstDir(cd[1], cwd);
    if (dir !== null) {
      out.push({ dir, how: 'cd' });
      base = dir;
    }
  } else {
    const gitC = GIT_C.exec(command);
    if (gitC?.[1] !== undefined) {
      const dir = againstDir(gitC[1], cwd);
      if (dir !== null) out.push({ dir, how: 'cd' });
    }
  }
  for (const added of worktreesAdded(command, base, againstDir)) {
    out.push({ dir: added.dir, how: 'worktree', ...(added.from === null ? {} : { from: added.from }) });
  }
  return out;
}

/** Whether `dir` is `top` or a folder inside it. */
function within(dir: string, top: string): boolean {
  return dir === top || dir.startsWith(top.endsWith(sep) ? top : top + sep);
}

/** A folder's work tree, as it stands on the disk. */
interface Place {
  readonly top: string;
  /** The git dir shared by all the repo's work trees, as a real path. */
  readonly common: string | null;
  /** The `origin` remote, normalized; '' when there is none. */
  readonly origin: string;
  /** This work tree's own git dir: `.git`, or the one its `.git` file names. */
  readonly own: string | null;
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The work tree's own git dir and the common one, read off the disk. */
function gitDirsOf(top: string): { own: string | null; common: string | null } {
  const dotGit = join(top, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return { own: dotGit, common: realOrSelf(dotGit) };
    const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
    if (named === undefined) return { own: null, common: null };
    const own = resolve(top, named);
    try {
      return { own, common: realOrSelf(resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim())) };
    } catch {
      return { own, common: realOrSelf(own) };
    }
  } catch {
    return { own: null, common: null };
  }
}

/** The branch a work tree has checked out, from its HEAD file; null when detached or unreadable. */
export function branchOnDisk(top: string): string | null {
  const { own } = gitDirsOf(top);
  if (own === null) return null;
  try {
    const head = readFileSync(join(own, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1];
    return ref === undefined || ref === '' ? null : ref;
  } catch {
    return null;
  }
}

/** Reads each folder's work tree once per read of a chat. */
function placeReader(): (dir: string) => Place | null {
  const tops = new Map<string, string | null>();
  const places = new Map<string, Place | null>();
  return (dir) => {
    let top = tops.get(dir);
    if (top === undefined) {
      top = gitTopLevel(dir);
      tops.set(dir, top);
    }
    if (top === null) return null;
    let place = places.get(top);
    if (place === undefined) {
      const { own, common } = gitDirsOf(top);
      place = { top, own, common, origin: normalizeOriginUrl(originOnDisk(top)) };
      places.set(top, place);
    }
    return place;
  };
}

/** Whether two work trees are of one repository: one git common dir, or one `origin`. */
function sameRepo(a: Place, b: Place): boolean {
  if (a.common !== null && a.common === b.common) return true;
  return a.origin !== '' && a.origin === b.origin;
}

/** A fresh tracker for one read of one chat. */
export function workTracker(): WorkTracker {
  let startCwd: string | null = null;
  let signs: Sign[] = [];
  let hints: BranchHint[] = [];
  const add = (dir: string, at: unknown, how: WorkingHow, from?: string): void => {
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return;
    signs.push({ dir, at, how, ...(from === undefined ? {} : { from }) });
    if (signs.length > SIGNS_MAX * 2) signs = signs.slice(-SIGNS_MAX);
  };
  return {
    start(cwd) {
      if (startCwd === null && typeof cwd === 'string' && isAbsolute(cwd)) startCwd = cwd;
    },
    command(command, at, cwd) {
      if (typeof command !== 'string') return;
      const from = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : startCwd;
      for (const found of commandSigns(command, from)) add(found.dir, at, found.how, found.from);
      hints.push(...branchHints(command, from));
      if (hints.length > SIGNS_MAX * 2) hints = hints.slice(-SIGNS_MAX);
    },
    file(path, at) {
      if (typeof path !== 'string' || !isAbsolute(path.trim())) return;
      add(dirname(resolve(path.trim())), at, 'edit');
    },
    ranIn(cwd, at) {
      if (typeof cwd !== 'string' || !isAbsolute(cwd) || startCwd === null || cwd === startCwd) return;
      add(cwd, at, 'cwd');
    },
    done() {
      if (startCwd === null || signs.length === 0) return null;
      const placeOf = placeReader();
      const home = placeOf(startCwd);
      if (home === null) return null;
      // Worktrees the agent added from this repo and removed since: their folders are
      // gone, so nothing on the disk says whose they were, but the add did.
      const gone: Place[] = [];
      for (const sign of signs) {
        if (sign.how !== 'worktree' || sign.from === undefined || existsSync(sign.dir)) continue;
        if (gone.some((each) => each.top === sign.dir)) continue;
        const from = placeOf(sign.from);
        if (from !== null && sameRepo(from, home)) gone.push({ top: sign.dir, own: null, common: home.common, origin: home.origin });
      }
      const placeOrGone = (dir: string): Place | null => {
        const place = placeOf(dir);
        if (place !== null) return place;
        return gone.length === 0 || existsSync(dir) ? null : (gone.find((each) => within(dir, each.top)) ?? null);
      };
      // Newest first: the newest sign in this repo says where the work is now; the run of
      // signs there before it says since when, and how surely.
      let here: Place | null = null;
      let since: string | null = null;
      let how: WorkingHow = 'cwd';
      for (let at = signs.length - 1; at >= 0; at -= 1) {
        const sign = signs[at];
        if (sign === undefined) continue;
        const place = placeOrGone(sign.dir);
        if (place === null || !sameRepo(place, home)) continue;
        if (here === null) here = place;
        else if (place.top !== here.top) break;
        since = sign.at;
        if (STRENGTH[sign.how] > STRENGTH[how]) how = sign.how;
      }
      if (here === null || since === null || here.top === home.top) return null;
      const top = here.top;
      const removed = gone.includes(here);
      const named = [...hints].reverse().find((hint) => within(hint.dir, top))?.branch ?? null;
      const branch = removed ? named : (branchOnDisk(top) ?? named);
      const kind = here.common !== null && here.common === home.common ? 'worktree' : 'clone';
      return { cwd: top, ...(branch === null ? {} : { branch }), since, how, kind, ...(removed ? { gone: true as const } : {}) };
    },
  };
}
