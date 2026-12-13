// Git actions the person takes from the Threads page's Changes tab: commit the files
// shown, undo that commit, push the branch, open a pull request in the browser.
//
// Every git call runs through execFile with an argument array (never a shell string),
// in the repo's top folder, with a timeout and no terminal prompt. Nothing here force
// pushes, stages more than the paths it is given, or moves a branch it did not just
// move itself: Undo is a compare-and-swap on the branch, so a newer commit is never lost.

import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { binaryOnPath } from './thread-runs.js';

/** Where a chat's repo stands, for the branch line and the push and pull request buttons. */
export interface GitState {
  /** The repo's top folder. */
  root: string;
  /** Null on a detached HEAD. */
  branch: string | null;
  /** HEAD's full sha; null before the first commit. */
  head: string | null;
  /** As git names it: `origin/feat/cart`. Null when the branch has none. */
  upstream: string | null;
  /** Commits on HEAD the upstream does not have, as of the last fetch. */
  ahead: number;
  /** Commits on the upstream HEAD does not have, as of the last fetch. */
  behind: number;
  /** The repo's default branch: origin's HEAD, else `main` or `master`; null when none is known. */
  defaultBranch: string | null;
  /** The branch is `main`, `master` or the default branch: pushing it asks for a tick first. */
  onDefault: boolean;
  /** The repo has a remote named `origin`, so "set upstream" can offer it. */
  origin: boolean;
  /** `gh` is on the PATH and the remote is on GitHub: "Open pull request" can show. */
  pullRequest: boolean;
}

export type GitStatusReply = ({ ok: true; state: 'repo' } & GitState) | { ok: true; state: 'not-a-repo' } | { ok: false; error: string };

export interface GitCommitRequest {
  cwd: string;
  /** The chat asking: refused while its agent is answering (checked in main.ts). */
  threadId?: string;
  /** From the repo's top folder, as the Changes tab lists them; a rename brings both names. */
  paths: string[];
  message: string;
}

export type GitCommitReply =
  | { ok: true; sha: string; short: string; subject: string; files: number }
  | { ok: false; error: string };

export interface GitUndoRequest {
  cwd: string;
  threadId?: string;
  /** The commit Harbor made: Undo runs only while HEAD is still this one. */
  sha: string;
}

export type GitUndoReply = { ok: true } | { ok: false; error: string };

export interface GitPushRequest {
  cwd: string;
  /** With no upstream: push to origin and set it as the upstream. */
  setUpstream?: boolean;
  /** The person ticked "Push to <default>": without it the default branch is refused. */
  toDefault?: boolean;
}

export type GitPushReply = { ok: true; upstream: string } | { ok: false; error: string };

export type GitPullRequestReply = { ok: true } | { ok: false; error: string };

export interface GitLimits {
  /** Reading the state, in milliseconds. */
  readMs: number;
  /** A commit, hooks included. */
  commitMs: number;
  /** A push or `gh`, over the network. */
  networkMs: number;
}

export const GIT_LIMITS: GitLimits = { readMs: 5_000, commitMs: 60_000, networkMs: 120_000 };

/** Paths one commit takes at most: more would pass the command line's length. */
export const MAX_COMMIT_PATHS = 2_000;

/** A commit message's length at most, in characters. */
export const MAX_MESSAGE = 5_000;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class RunTimeout extends Error {}
export class RunMissing extends Error {}

/** Run `file` with `args` in `cwd`, no shell; rejects on a timeout or a missing program. */
export function run(file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { cwd, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
        if (failure.code === 'ENOENT') {
          reject(new RunMissing());
          return;
        }
        if (failure.killed === true) {
          reject(new RunTimeout());
          return;
        }
        resolve({ code: typeof failure.code === 'number' ? failure.code : 1, stdout, stderr });
      }
    );
  });
}

/** The environment every git call runs with: no prompt, no pager, no editor, English words. */
function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_EDITOR: 'true',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

/** Git with literal pathspecs, so a file named `:(top)x` or `*.ts` is only that file. */
function git(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunResult> {
  return run('git', ['-c', 'core.quotepath=off', '--literal-pathspecs', ...args], cwd, gitEnv(env), timeoutMs);
}

/** `cwd` when it is a string naming an absolute folder that exists; null otherwise. */
async function folderOrNull(cwd: unknown): Promise<string | null> {
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd) || cwd.includes('\0')) return null;
  try {
    return (await stat(cwd)).isDirectory() ? cwd : null;
  } catch {
    return null;
  }
}

function field(request: unknown, name: string): unknown {
  return typeof request === 'object' && request !== null ? (request as Record<string, unknown>)[name] : undefined;
}

/** Git's first line of complaint, without its `fatal:` or `error:` prefix. */
function firstLine(text: string): string {
  const line = text
    .split('\n')
    .map((each) => each.trim())
    .find((each) => each !== '' && !each.startsWith('hint:'));
  return (line ?? '').replace(/^(fatal|error|remote):\s*/, '');
}

const NO_FOLDER = "the chat's folder is gone, or it is not a full path.";

/** What went wrong when git itself could not run. */
function runFailure(action: string, err: unknown, limits: number): string {
  if (err instanceof RunTimeout) {
    return `Harbor stopped the ${action}: git took longer than ${Math.round(limits / 1000)} seconds. Try it in a terminal to see what it waits on.`;
  }
  if (err instanceof RunMissing) {
    return `Harbor could not ${action}: git is not installed, or not on the PATH the app runs with.`;
  }
  return `Harbor could not ${action}: ${err instanceof Error ? err.message : String(err)}`;
}

/** The repo's top folder, or null when `folder` is not in one. */
async function topOf(folder: string, env: NodeJS.ProcessEnv, limits: GitLimits): Promise<string | null> {
  const top = await git(['rev-parse', '--show-toplevel'], folder, env, limits.readMs);
  return top.code === 0 ? top.stdout.trim() : null;
}

async function readOne(args: readonly string[], root: string, env: NodeJS.ProcessEnv, limits: GitLimits): Promise<string | null> {
  const result = await git(args, root, env, limits.readMs);
  const text = result.stdout.trim();
  return result.code === 0 && text !== '' ? text : null;
}

/** A remote URL on GitHub: `git@github.com:o/r.git`, `https://github.com/o/r`, `ssh://git@github.com/o/r`. */
export function isGitHubUrl(url: string): boolean {
  return /^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com[:/]/i.test(url.trim());
}

/** The branch's upstream as git config holds it: its remote and the ref it merges. */
async function upstreamConfig(
  root: string,
  branch: string,
  env: NodeJS.ProcessEnv,
  limits: GitLimits
): Promise<{ remote: string; merge: string } | null> {
  const [remote, merge] = await Promise.all([
    readOne(['config', '--get', `branch.${branch}.remote`], root, env, limits),
    readOne(['config', '--get', `branch.${branch}.merge`], root, env, limits),
  ]);
  return remote !== null && merge !== null ? { remote, merge } : null;
}

async function readState(root: string, env: NodeJS.ProcessEnv, limits: GitLimits): Promise<GitState> {
  const [branch, head, remotes, originHead] = await Promise.all([
    readOne(['symbolic-ref', '-q', '--short', 'HEAD'], root, env, limits),
    readOne(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], root, env, limits),
    readOne(['remote'], root, env, limits),
    readOne(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], root, env, limits),
  ]);
  const remoteNames = (remotes ?? '').split('\n').map((name) => name.trim()).filter(Boolean);
  const origin = remoteNames.includes('origin');

  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  if (branch !== null && head !== null) {
    upstream = await readOne(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], root, env, limits);
    if (upstream !== null) {
      const counts = await readOne(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], root, env, limits);
      const [left = '0', right = '0'] = (counts ?? '').split(/\s+/);
      behind = Number.parseInt(left, 10) || 0;
      ahead = Number.parseInt(right, 10) || 0;
    }
  }

  let defaultBranch: string | null = originHead !== null ? originHead.replace(/^origin\//, '') : null;
  if (defaultBranch === null) {
    for (const name of ['main', 'master']) {
      if ((await git(['rev-parse', '-q', '--verify', `refs/heads/${name}`], root, env, limits.readMs)).code === 0) {
        defaultBranch = name;
        break;
      }
    }
  }
  const onDefault = branch !== null && (branch === 'main' || branch === 'master' || branch === defaultBranch);

  const config = branch !== null ? await upstreamConfig(root, branch, env, limits) : null;
  const pushRemote = config !== null && config.remote !== '.' ? config.remote : origin ? 'origin' : null;
  const remoteUrl = pushRemote !== null ? await readOne(['remote', 'get-url', pushRemote], root, env, limits) : null;
  const pullRequest = branch !== null && !onDefault && remoteUrl !== null && isGitHubUrl(remoteUrl) && binaryOnPath('gh', env) !== null;

  return { root, branch, head, upstream, ahead, behind, defaultBranch, onDefault, origin, pullRequest };
}

/** Where the chat's repo stands: branch, upstream, ahead and behind, what can be done. Reads only. */
export async function readGitStatus(cwd: unknown, env: NodeJS.ProcessEnv = process.env, limits: GitLimits = GIT_LIMITS): Promise<GitStatusReply> {
  const folder = await folderOrNull(cwd);
  if (folder === null) return { ok: false, error: `Harbor could not read the branch: ${NO_FOLDER}` };
  try {
    const root = await topOf(folder, env, limits);
    if (root === null) return { ok: true, state: 'not-a-repo' };
    return { ok: true, state: 'repo', ...(await readState(root, env, limits)) };
  } catch (err) {
    return { ok: false, error: runFailure('read the branch', err, limits.readMs) };
  }
}

/** A path from the repo's top folder that stays inside it; null when it does not. */
function cleanPath(path: unknown): string | null {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) return null;
  if (path.startsWith('/') || /^[a-z]:[\\/]/i.test(path)) return null;
  if (path.split(/[\\/]/).some((step) => step === '..')) return null;
  return path;
}

/** One line for the commit list: the subject of a message. */
function subjectOf(message: string): string {
  return message.split('\n')[0]?.trim() ?? '';
}

/** Why a commit failed, in plain words: what went wrong, why, the way out. */
export function commitError(stderr: string, stdout: string): string {
  const text = `${stderr}\n${stdout}`;
  if (/Please tell me who you are|unable to auto-detect email address|empty ident name/i.test(text)) {
    return 'Git does not know who you are, so it cannot sign the commit. Set your name and email once in a terminal (git config --global user.name "Your Name" and user.email), then commit again.';
  }
  if (/nothing (added )?to commit|no changes added to commit|nothing to commit/i.test(text)) {
    return 'Nothing was committed: these files already match the last commit. Read the changes again to see what is left.';
  }
  if (/did not match any file/i.test(text)) {
    return 'Nothing was committed: a file in the list is no longer there for git. Read the changes again, then commit.';
  }
  if (/index\.lock|Unable to create .*\.lock/i.test(text)) {
    return 'Nothing was committed: another git command is running in this repo (its lock file is there). Wait for it to finish, then commit again.';
  }
  if (/gpg failed|signing failed|error: cannot run gpg/i.test(text)) {
    return 'Nothing was committed: git could not sign it (gpg or ssh signing failed). Commit once in a terminal to see the signing error.';
  }
  if (/hook/i.test(text)) {
    return `Nothing was committed: a git hook in this repo said no. ${firstLine(stderr) || firstLine(stdout)}`.trim();
  }
  const line = firstLine(stderr) || firstLine(stdout);
  return `Nothing was committed: git said "${line || 'the commit failed'}". Try it in a terminal to see the whole message.`;
}

/**
 * Commit exactly `paths`: `git add -- <paths>` stages them (new files too), and
 * `git commit --only -- <paths>` commits those and nothing else, so other work
 * staged in the repo stays staged and out of the commit. Never `git add -A`.
 */
export async function commitFiles(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: GitLimits = GIT_LIMITS): Promise<GitCommitReply> {
  const folder = await folderOrNull(field(request, 'cwd'));
  if (folder === null) return { ok: false, error: `Harbor could not commit: ${NO_FOLDER}` };
  const rawPaths = field(request, 'paths');
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    return { ok: false, error: 'Nothing to commit: no files were picked.' };
  }
  if (rawPaths.length > MAX_COMMIT_PATHS) {
    return {
      ok: false,
      error: `Too many files for one commit from Harbor (${rawPaths.length}, at most ${MAX_COMMIT_PATHS}). Commit these in a terminal.`,
    };
  }
  const paths: string[] = [];
  for (const raw of rawPaths) {
    const path = cleanPath(raw);
    if (path === null) {
      return { ok: false, error: 'Harbor did not commit: a file in the list is outside the repo. Read the changes again, then commit.' };
    }
    if (!paths.includes(path)) paths.push(path);
  }
  const rawMessage = field(request, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (message === '' || message.includes('\0')) return { ok: false, error: 'Write a commit message first.' };
  if (message.length > MAX_MESSAGE) {
    return { ok: false, error: `The commit message is too long (at most ${MAX_MESSAGE.toLocaleString('en-US')} characters).` };
  }

  try {
    const root = await topOf(folder, env, limits);
    if (root === null) return { ok: false, error: 'Harbor could not commit: this folder is not a git repo.' };
    const added = await git(['add', '--', ...paths], root, env, limits.commitMs);
    if (added.code !== 0) return { ok: false, error: commitError(added.stderr, added.stdout) };
    const committed = await git(['commit', '--quiet', '--no-edit', '-m', message, '--only', '--', ...paths], root, env, limits.commitMs);
    if (committed.code !== 0) return { ok: false, error: commitError(committed.stderr, committed.stdout) };
    const sha = await readOne(['rev-parse', 'HEAD'], root, env, limits);
    const short = await readOne(['rev-parse', '--short', 'HEAD'], root, env, limits);
    if (sha === null) return { ok: false, error: 'Git committed, but Harbor could not read the new commit. Look at git log in a terminal.' };
    return { ok: true, sha, short: short ?? sha.slice(0, 7), subject: subjectOf(message), files: paths.length };
  } catch (err) {
    return { ok: false, error: runFailure('commit', err, limits.commitMs) };
  }
}

/**
 * Undo the commit Harbor just made, keeping its changes in the files and staged (what
 * `git reset --soft HEAD~1` does). It is a compare-and-swap: the branch moves back to
 * the parent only while it still points at `sha`, so a commit made since is never lost.
 * A commit already pushed is refused: taking it back would need a force push.
 */
export async function undoCommit(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: GitLimits = GIT_LIMITS): Promise<GitUndoReply> {
  const folder = await folderOrNull(field(request, 'cwd'));
  if (folder === null) return { ok: false, error: `Harbor could not undo the commit: ${NO_FOLDER}` };
  const sha = field(request, 'sha');
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) {
    return { ok: false, error: 'Harbor could not undo the commit: it does not know which commit that was.' };
  }
  try {
    const root = await topOf(folder, env, limits);
    if (root === null) return { ok: false, error: 'Harbor could not undo the commit: this folder is not a git repo.' };
    const head = await readOne(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], root, env, limits);
    if (head !== sha) {
      return {
        ok: false,
        error: 'Harbor left the commit as it is: the branch has moved since (a new commit, a checkout or a reset). Undo it in a terminal if you still want to.',
      };
    }
    const parent = await readOne(['rev-parse', '-q', '--verify', `${sha}^1`], root, env, limits);
    if (parent === null) {
      return { ok: false, error: 'Harbor left the commit as it is: it is the first commit in this repo, so there is nothing to go back to.' };
    }
    const upstream = await readOne(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], root, env, limits);
    if (upstream !== null) {
      const pushed = await git(['merge-base', '--is-ancestor', sha, '@{upstream}'], root, env, limits.readMs);
      if (pushed.code === 0) {
        return {
          ok: false,
          error: `Harbor left the commit as it is: it is already pushed to ${upstream}, and taking it back would need a force push.`,
        };
      }
    }
    const ref = await readOne(['symbolic-ref', '-q', 'HEAD'], root, env, limits);
    const moved = await git(
      ref !== null
        ? ['update-ref', '-m', 'Harbor: undo commit (reset --soft HEAD~1)', ref, parent, sha]
        : ['update-ref', '--no-deref', '-m', 'Harbor: undo commit (reset --soft HEAD~1)', 'HEAD', parent, sha],
      root,
      env,
      limits.readMs
    );
    if (moved.code !== 0) {
      return {
        ok: false,
        error: `Harbor left the commit as it is: the branch changed while it was undoing (${firstLine(moved.stderr) || 'git refused'}). Undo it in a terminal if you still want to.`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: runFailure('undo the commit', err, limits.readMs) };
  }
}

/** Why a push failed, in plain words: what went wrong, why, the way out. */
export function pushError(stderr: string, target: string): string {
  const text = stderr;
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(text)) {
    return `The push was refused: ${target} has commits this branch does not have. Pull them in first (git pull), then push again. Harbor never force pushes.`;
  }
  if (/protected branch|GH006|pre-receive hook declined/i.test(text)) {
    return `The push was refused: ${target} is protected on the remote. Push to another branch and open a pull request.`;
  }
  if (/Authentication failed|Permission denied|could not read Username|could not read Password|\b403\b|terminal prompts disabled|Host key verification failed/i.test(text)) {
    return `The push did not reach ${target}: git could not sign in to the remote. Push once in a terminal so git can ask for your login or key, then try here again.`;
  }
  if (/Could not resolve host|unable to access|Connection (refused|timed out)|Network is unreachable|Could not read from remote repository/i.test(text)) {
    return `The push did not reach ${target}: the remote could not be reached. Check your connection and the remote's address (git remote -v), then push again.`;
  }
  if (/does not appear to be a git repository|No such remote/i.test(text)) {
    return `The push failed: the remote for ${target} does not exist. Check git remote -v, then push again.`;
  }
  const line = firstLine(text);
  return `The push to ${target} failed: git said "${line || 'the push failed'}". Try git push in a terminal to see the whole message.`;
}

/**
 * Push the branch to its upstream, by an explicit refspec with no `+`, so a configured
 * `push.default` or push refspec can neither push other branches nor force. With no
 * upstream, `setUpstream` pushes to origin and sets it. The default branch is refused
 * unless the person ticked `toDefault`.
 */
export async function pushBranch(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: GitLimits = GIT_LIMITS): Promise<GitPushReply> {
  const folder = await folderOrNull(field(request, 'cwd'));
  if (folder === null) return { ok: false, error: `Harbor could not push: ${NO_FOLDER}` };
  const setUpstream = field(request, 'setUpstream') === true;
  const toDefault = field(request, 'toDefault') === true;
  try {
    const root = await topOf(folder, env, limits);
    if (root === null) return { ok: false, error: 'Harbor could not push: this folder is not a git repo.' };
    const state = await readState(root, env, limits);
    const { branch } = state;
    if (branch === null) {
      return { ok: false, error: 'Harbor did not push: HEAD is not on a branch (a detached HEAD). Check out a branch first.' };
    }
    if (state.head === null) return { ok: false, error: 'Harbor did not push: this branch has no commits yet. Commit first.' };
    if (state.onDefault && !toDefault) {
      return {
        ok: false,
        error: `Harbor did not push: ${branch} is the repo's default branch. Tick "Push to ${branch}" if you mean it, or move the work to its own branch.`,
      };
    }
    const config = await upstreamConfig(root, branch, env, limits);
    let args: string[];
    let target: string;
    if (config !== null) {
      if (config.remote === '.') {
        return { ok: false, error: `Harbor did not push: ${branch} follows a local branch, not a remote. Push it in a terminal.` };
      }
      target = `${config.remote}/${config.merge.replace(/^refs\/heads\//, '')}`;
      args = ['push', '--porcelain', config.remote, `refs/heads/${branch}:${config.merge}`];
    } else if (setUpstream) {
      if (!state.origin) {
        return { ok: false, error: 'Harbor did not push: this repo has no remote named origin. Add one (git remote add origin <url>), then push.' };
      }
      target = `origin/${branch}`;
      args = ['push', '--porcelain', '--set-upstream', 'origin', `refs/heads/${branch}:refs/heads/${branch}`];
    } else {
      return { ok: false, error: `Harbor did not push: ${branch} has no upstream yet. Use "Push and set upstream" to push it to origin.` };
    }
    const pushed = await git(args, root, env, limits.networkMs);
    if (pushed.code !== 0) return { ok: false, error: pushError(`${pushed.stderr}\n${pushed.stdout}`, target) };
    return { ok: true, upstream: target };
  } catch (err) {
    return { ok: false, error: runFailure('push', err, limits.networkMs) };
  }
}

/**
 * "Open pull request": `gh pr create --web` for the pushed branch, which opens GitHub's
 * form in the browser and creates nothing by itself. Only with `gh` on the PATH (an
 * absolute folder) and a GitHub remote.
 */
export async function openPullRequest(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: GitLimits = GIT_LIMITS): Promise<GitPullRequestReply> {
  const folder = await folderOrNull(field(request, 'cwd'));
  if (folder === null) return { ok: false, error: `Harbor could not open a pull request: ${NO_FOLDER}` };
  const gh = binaryOnPath('gh', env);
  if (gh === null) {
    return { ok: false, error: 'Harbor could not open a pull request: the GitHub CLI (gh) is not on the PATH the app runs with.' };
  }
  try {
    const root = await topOf(folder, env, limits);
    if (root === null) return { ok: false, error: 'Harbor could not open a pull request: this folder is not a git repo.' };
    const state = await readState(root, env, limits);
    if (!state.pullRequest || state.branch === null) {
      return { ok: false, error: 'Harbor could not open a pull request: the branch is the default one, or its remote is not on GitHub.' };
    }
    const config = await upstreamConfig(root, state.branch, env, limits);
    if (config === null || state.upstream === null) {
      return { ok: false, error: 'Push the branch first: GitHub needs it on the remote before a pull request can be opened.' };
    }
    const head = config.merge.replace(/^refs\/heads\//, '');
    const opened = await run(gh, ['pr', 'create', '--web', '--head', head], root, { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, limits.networkMs);
    if (opened.code !== 0) {
      const said = firstLine(opened.stderr) || firstLine(opened.stdout);
      if (/already exists/i.test(said)) return { ok: false, error: `A pull request for this branch is already open: ${said.replace(/^.*already exists:?\s*/i, '')}`.trim() };
      if (/auth|login|token/i.test(said)) {
        return { ok: false, error: 'The GitHub CLI is not signed in. Run gh auth login in a terminal, then try again.' };
      }
      return { ok: false, error: `The GitHub CLI could not open the form: "${said || 'gh failed'}".` };
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof RunMissing) return { ok: false, error: 'Harbor could not open a pull request: the GitHub CLI (gh) could not be run.' };
    return { ok: false, error: runFailure('open a pull request', err, limits.networkMs) };
  }
}
