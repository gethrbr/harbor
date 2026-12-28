// A chat in its own git worktree, from the New chat box ("In a new worktree").
//
// Make: `git worktree add -b harbor/<slug> <place> HEAD`, where <place> is
// `<repo's parent>/.harbor-worktrees/<repo>-<short>`: beside the repo, never inside it,
// so the repo's own status never lists it. The branch is new, from the current HEAD,
// named from the chat's first words; a name already taken gets `-2`, `-3`.
//
// Remove: `git worktree remove <place>`, run from the main repo. A worktree with
// uncommitted or untracked files is refused unless the person confirmed (then
// `--force`). The branch always stays: its commits are the work.
//
// Only folders under a `.harbor-worktrees` folder that git lists as a linked worktree
// can be removed from here. Every git run is `spawn('git', [...])`: no shell.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';

/** The folder Harbor's worktrees live in, beside the repo. */
export const WORKTREES_DIR = '.harbor-worktrees';
/** The prefix every branch Harbor makes for a chat carries. */
export const BRANCH_PREFIX = 'harbor/';
/** The most characters the slug of a branch name takes. */
const SLUG_MAX = 40;
/** How long one git run may take. */
const GIT_TIMEOUT_MS = 20_000;
/** The most of git's output read, in bytes. */
const GIT_MAX_BYTES = 1024 * 1024;

export type WorktreeCreateReply = { ok: true; path: string; branch: string; repo: string } | { ok: false; error: string };

export type WorktreeRemoveReply =
  | { ok: true; branch: string | null }
  /** `dirty`: the worktree has changes and the person has not confirmed; `files` is how many. */
  | { ok: false; error: string; dirty?: boolean; files?: number };

interface GitResult {
  code: number | null;
  out: string;
  err: string;
}

/** Runs git with an argument list, no shell, capped and timed out. */
function git(args: readonly string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn('git', [...args], {
      ...(cwd === undefined ? {} : { cwd }),
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let settled = false;
    const done = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, GIT_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length < GIT_MAX_BYTES) out += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (err.length < GIT_MAX_BYTES) err += chunk;
    });
    child.on('error', (failure) => {
      err = failure.message;
      done(null);
    });
    child.on('close', (code) => done(code));
  });
}

/** The last line git wrote to stderr, for a failure's reason. */
function gitReason(result: GitResult): string {
  const lines = result.err.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const last = lines[lines.length - 1] ?? '';
  return last.replace(/^(fatal|error):\s*/i, '') || 'git did not answer in time';
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The branch's words from the chat's first prompt: lower case, letters and digits
 * joined by `-`, at most 40 characters, cut at a word; "chat" when nothing is left.
 */
export function branchSlug(prompt: string): string {
  const words = prompt
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((word) => word !== '');
  let slug = '';
  for (const word of words) {
    const next = slug === '' ? word : `${slug}-${word}`;
    if (next.length > SLUG_MAX) break;
    slug = next;
  }
  if (slug === '' && words[0] !== undefined) slug = words[0].slice(0, SLUG_MAX);
  return slug === '' ? 'chat' : slug;
}

/** Where a repo's worktree for one chat goes: beside the repo, never in it. */
export function worktreePlace(repoRoot: string, short: string): string {
  return join(dirname(repoRoot), WORKTREES_DIR, `${basename(repoRoot)}-${short}`);
}

function requestField(request: unknown, key: string): unknown {
  return typeof request === 'object' && request !== null ? (request as Record<string, unknown>)[key] : undefined;
}

/** A branch name not taken yet: `harbor/<slug>`, else `-2`, `-3`, up to `-50`. */
async function freeBranch(repo: string, slug: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  for (let n = 1; n <= 50; n += 1) {
    const name = `${BRANCH_PREFIX}${slug}${n === 1 ? '' : `-${n}`}`;
    const found = await git(['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`], env);
    if (found.code === 1) return name;
    if (found.code !== 0) return null;
  }
  return null;
}

/** A branch a worktree can start from: a local one, or a remote's (`origin/main`). */
export interface BaseBranch {
  name: string;
  remote: boolean;
}

export type WorktreeBranchesReply =
  | { ok: true; current: string | null; branches: BaseBranch[] }
  | { ok: false; error: string };

/** The most branches listed, newest commit first. */
export const MAX_BRANCHES = 200;

/**
 * A branch's full ref, checked to name a commit, or null. Only `refs/heads/` and
 * `refs/remotes/` are looked in, by full name, so a name can never be read as an
 * option or a revision expression.
 */
async function branchRef(repo: string, name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (name === '' || name.length > 250 || name.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(name)) return null;
  for (const ref of [`refs/heads/${name}`, `refs/remotes/${name}`]) {
    const found = await git(['-C', repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], env);
    if (found.code === 0) return ref;
  }
  return null;
}

/**
 * The branches a new worktree can start from, for "In a new worktree": local ones
 * and remotes' ones, newest commit first, a remote's HEAD left out. Reads only.
 */
export async function worktreeBranches(request: unknown, env: NodeJS.ProcessEnv): Promise<WorktreeBranchesReply> {
  const cwd = requestField(request, 'cwd');
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd) || !(await isDirectory(cwd))) {
    return { ok: false, error: 'The folder is not on this computer.' };
  }
  const listed = await git(
    ['-C', cwd, 'for-each-ref', '--sort=-committerdate', `--count=${MAX_BRANCHES + 20}`, '--format=%(refname)', 'refs/heads', 'refs/remotes'],
    env
  );
  if (listed.code !== 0) return { ok: false, error: 'This folder is not a git repo.' };
  const branches: BaseBranch[] = [];
  for (const ref of listed.out.split('\n')) {
    if (ref.startsWith('refs/heads/')) branches.push({ name: ref.slice('refs/heads/'.length), remote: false });
    else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) branches.push({ name: ref.slice('refs/remotes/'.length), remote: true });
    if (branches.length >= MAX_BRANCHES) break;
  }
  const head = await git(['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'], env);
  return { ok: true, current: head.code === 0 ? head.out.trim() || null : null, branches };
}

/**
 * A new worktree for a new chat: a new branch from the folder's current HEAD (or
 * the `base` branch the person picked), in
 * `<parent>/.harbor-worktrees/<repo>-<short>`. The answer is the folder the chat
 * runs in: the same place under the repo the person picked (a subfolder stays one).
 */
export async function createWorktree(
  request: unknown,
  env: NodeJS.ProcessEnv,
  short: () => string = () => randomBytes(3).toString('hex')
): Promise<WorktreeCreateReply> {
  const cwd = requestField(request, 'cwd');
  const prompt = requestField(request, 'prompt');
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd) || !(await isDirectory(cwd))) {
    return { ok: false, error: 'Harbor could not make a worktree: the folder is not on this computer.' };
  }
  if (typeof prompt !== 'string') return { ok: false, error: 'Harbor could not make a worktree: the message was not given.' };
  const top = await git(['-C', cwd, 'rev-parse', '--show-toplevel'], env);
  if (top.code !== 0) return { ok: false, error: 'This folder is not a git repo, so it cannot have a worktree.' };
  let repo: string;
  try {
    repo = await realpath(top.out.trim());
  } catch (err) {
    return { ok: false, error: `Harbor could not resolve this repo folder: ${err instanceof Error ? err.message : String(err)}` };
  }
  const head = await git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env);
  if (head.code !== 0) return { ok: false, error: 'This repo has no commit yet, so a worktree has nothing to start from. Commit once, then try again.' };
  // The branch it starts from: the current commit, or one the person picked.
  const base = requestField(request, 'base');
  let from = 'HEAD';
  if (base !== undefined && base !== null) {
    const ref = typeof base === 'string' ? await branchRef(repo, base, env) : null;
    if (ref === null) return { ok: false, error: `Harbor could not make a worktree: there is no branch ${String(base)} in this repo.` };
    from = ref;
  }
  const branch = await freeBranch(repo, branchSlug(prompt), env);
  if (branch === null) return { ok: false, error: 'Harbor could not find a free branch name for this chat.' };
  const place = worktreePlace(repo, short());
  if (await isDirectory(place)) return { ok: false, error: 'Harbor could not make a worktree: its folder is taken. Try again.' };
  try {
    await mkdir(dirname(place), { recursive: true });
  } catch (err) {
    return { ok: false, error: `Harbor could not create the worktree folder: ${err instanceof Error ? err.message : String(err)}` };
  }
  const added = await git(['-C', repo, 'worktree', 'add', '-b', branch, place, from], env);
  if (added.code !== 0) return { ok: false, error: `Harbor could not make a worktree: ${gitReason(added)}.` };
  // The chat runs where the person pointed: a subfolder of the repo stays that subfolder.
  let realCwd = cwd;
  try {
    realCwd = await realpath(cwd);
  } catch {
    // Fall back to the worktree root if cwd disappeared.
  }
  const inside = relative(repo, realCwd);
  const path = inside === '' || inside.startsWith('..') ? place : join(place, inside);
  return { ok: true, path: (await isDirectory(path)) ? path : place, branch, repo };
}

/** A Harbor worktree's own top folder, main repo and branch, or why it is not one. */
async function harborWorktree(
  path: string,
  env: NodeJS.ProcessEnv
): Promise<{ top: string; main: string; branch: string | null } | { error: string }> {
  if (!isAbsolute(path) || !(await isDirectory(path))) return { error: 'That worktree is not on this computer any more.' };
  const top = await git(['-C', path, 'rev-parse', '--show-toplevel'], env);
  if (top.code !== 0) return { error: 'That folder is not a git worktree.' };
  let root: string;
  try {
    root = await realpath(top.out.trim());
  } catch (err) {
    return { error: `Harbor could not resolve that worktree folder: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (basename(dirname(root)) !== WORKTREES_DIR) return { error: 'Harbor only removes the worktrees it made for a chat.' };
  const dirs = await git(['-C', root, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], env);
  const [gitDir, commonDir] = dirs.out.trim().split('\n');
  if (dirs.code !== 0 || gitDir === undefined || commonDir === undefined || gitDir === commonDir) {
    return { error: 'That folder is a repo of its own, not a worktree, so Harbor leaves it.' };
  }
  const main = dirname(commonDir);
  const branch = await git(['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'], env);
  return { top: root, main, branch: branch.code === 0 ? branch.out.trim() : null };
}

/**
 * Remove a chat's worktree. Changes in it (uncommitted or untracked) refuse it with
 * `dirty` unless `force` says the person confirmed. The branch is never deleted.
 */
export async function removeWorktree(request: unknown, env: NodeJS.ProcessEnv): Promise<WorktreeRemoveReply> {
  const path = requestField(request, 'path');
  const force = requestField(request, 'force') === true;
  if (typeof path !== 'string' || path === '') return { ok: false, error: 'Harbor could not remove the worktree: no folder was given.' };
  const found = await harborWorktree(path, env);
  if ('error' in found) return { ok: false, error: found.error };
  const status = await git(['-C', found.top, 'status', '--porcelain', '--untracked-files=all'], env);
  if (status.code !== 0) return { ok: false, error: `Harbor could not read the worktree's changes: ${gitReason(status)}.` };
  const files = status.out.split('\n').filter((line) => line.trim() !== '').length;
  if (files > 0 && !force) {
    return {
      ok: false,
      dirty: true,
      files,
      error: `This worktree has ${files === 1 ? '1 changed file' : `${files} changed files`} that are not committed. Removing it throws them away.`,
    };
  }
  const removed = await git(['-C', found.main, 'worktree', 'remove', ...(force ? ['--force'] : []), found.top], env);
  if (removed.code !== 0) return { ok: false, error: `Harbor could not remove the worktree: ${gitReason(removed)}.` };
  return { ok: true, branch: found.branch };
}
