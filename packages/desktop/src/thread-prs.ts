// The Threads page's PR tab: the pull requests on GitHub for a chat's branch, their
// CI checks, and the end of a failed job's log, all read with the GitHub CLI (`gh`).
//
// It only reads, except `mergePullRequest` (the tab's Merge button, after the person
// confirms). Every call runs through execFile with an argument array (never a
// shell string), in the repo's top folder, with a timeout and no terminal prompt.
// `gh` is found only in absolute PATH folders, and each call names the repo
// (`--repo owner/name`, from the branch's GitHub remote), so gh never has to guess
// between remotes or ask which one is the default.

import { readGitStatus, RunMissing, RunTimeout, isGitHubUrl, run, type RunResult } from './git-actions.js';
import { binaryOnPath } from './thread-runs.js';

/** How a pull request stands, as the tab marks it. */
export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed';

/** GitHub's review decision, in the tab's words; null when the repo asks for none. */
export type ReviewState = 'approved' | 'changes' | 'required' | null;

export interface PullRequestSummary {
  number: number;
  title: string;
  state: PullRequestState;
  url: string;
  review: ReviewState;
  /** GitHub's merge state (`CLEAN`, `BLOCKED`, `UNSTABLE`, `DIRTY`...); null when not given. */
  mergeState: string | null;
  /** Whether GitHub can merge it (`MERGEABLE`, `CONFLICTING`, `UNKNOWN`); null when not given. */
  mergeable: string | null;
  /** The head commit's sha; null when not given. */
  headSha: string | null;
  head: string;
  base: string;
  updatedAt: string | null;
  mergedAt: string | null;
}

/** Why the tab has no pull requests to show, when it is not "none for this branch". */
export type ThreadPrsBlocked = 'no-gh' | 'signed-out' | 'not-a-repo' | 'no-github-remote' | 'detached';

export type ThreadPrsReply =
  | {
      ok: true;
      state: 'prs';
      /** `owner/name` on GitHub. */
      repo: string;
      /** The local branch. */
      branch: string;
      /** The branch name on GitHub the pull requests come from. */
      head: string;
      /** The branch has an upstream: "Open pull request" can be offered. */
      pushed: boolean;
      /** The branch is the repo's default one: pull requests come from other branches. */
      onDefault: boolean;
      /** Newest first, at most `MAX_PRS`. */
      prs: PullRequestSummary[];
    }
  | { ok: true; state: ThreadPrsBlocked }
  | { ok: false; error: string };

/** `gh pr checks --json`'s bucket: what the state means. */
export type CheckBucket = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';

export interface PrCheck {
  name: string;
  /** The Actions workflow; empty for a check from elsewhere. */
  workflow: string;
  bucket: CheckBucket;
  /** GitHub's own word: `SUCCESS`, `FAILURE`, `IN_PROGRESS`, `QUEUED`... */
  state: string;
  link: string;
  description: string;
  startedAt: string | null;
  completedAt: string | null;
}

export type PrChecksReply = { ok: true; checks: PrCheck[] } | { ok: false; error: string };

/** One pull request by its number, for the pull requests a chat worked on. */
export type PullRequestReply = { ok: true; pr: PullRequestSummary } | { ok: false; error: string };

export type CheckLogReply =
  | {
      ok: true;
      /** The lines up to the job's last error, ANSI codes and timestamps taken off. */
      lines: string[];
      /** Earlier lines were left out. */
      cut: boolean;
    }
  | { ok: false; error: string };

export interface PrLimits {
  /** Reading git, in milliseconds. */
  readMs: number;
  /** One `gh` call over the network. */
  ghMs: number;
}

export const PR_LIMITS: PrLimits = { readMs: 5_000, ghMs: 30_000 };

/** Pull requests listed per branch at most. */
export const MAX_PRS = 5;
/** Log lines the tail keeps at most. */
export const LOG_LINES = 80;
/** The tail's size at most, in characters: a line can be very long. */
export const LOG_CHARS = 16_000;

const PR_FIELDS = 'number,title,state,isDraft,url,reviewDecision,mergeStateStatus,mergeable,headRefName,headRefOid,baseRefName,updatedAt,mergedAt';
const CHECK_FIELDS = 'name,state,bucket,link,startedAt,completedAt,workflow,description';

/** A full commit sha, as gh gives `headRefOid`. */
const SHA = /^[0-9a-f]{40}$/;

/** `owner/name`, as every gh call here names the repo. */
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const NO_FOLDER = "the chat's folder is gone, or it is not a full path.";

function field(request: unknown, name: string): unknown {
  return typeof request === 'object' && request !== null ? (request as Record<string, unknown>)[name] : undefined;
}

/** `owner/name` from a GitHub remote URL; null when it is not one. */
export function repoOfUrl(url: string): string | null {
  if (!isGitHubUrl(url)) return null;
  const match = /github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** The environment every gh call runs with: no prompt, no colour, no pager, no update notice. */
function ghEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', CLICOLOR: '0', GH_PAGER: 'cat', LC_ALL: 'C' };
}

function gitIn(args: readonly string[], root: string, env: NodeJS.ProcessEnv, limits: PrLimits): Promise<RunResult> {
  return run('git', args, root, { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, limits.readMs);
}

async function gitOne(args: readonly string[], root: string, env: NodeJS.ProcessEnv, limits: PrLimits): Promise<string | null> {
  const result = await gitIn(args, root, env, limits);
  const text = result.stdout.trim();
  return result.code === 0 && text !== '' ? text : null;
}

/** gh's first line of complaint. */
function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((each) => each.trim())
      .find((each) => each !== '') ?? ''
  );
}

/** gh is not signed in: exit 4, or its words for it. */
function signedOut(result: RunResult): boolean {
  return result.code === 4 || /gh auth login|not logged in|authentication required|HTTP 401|Bad credentials/i.test(result.stderr);
}

/** What went wrong when gh answered with an error, in plain words: what, why, the way out. */
export function ghError(action: string, result: RunResult): string {
  const said = firstLine(result.stderr) || firstLine(result.stdout);
  if (signedOut(result)) return `Harbor could not ${action}: the GitHub CLI is not signed in. Run gh auth login in a terminal, then refresh.`;
  if (/error connecting|could not resolve|timeout|network is unreachable|connection refused/i.test(said)) {
    return `Harbor could not ${action}: GitHub could not be reached. Check your connection, then refresh.`;
  }
  if (/HTTP 403|rate limit/i.test(said)) {
    return `Harbor could not ${action}: GitHub said no (${said}). If it is a rate limit, wait a few minutes and refresh.`;
  }
  if (/HTTP 404|Could not resolve to a Repository|not found/i.test(said)) {
    return `Harbor could not ${action}: GitHub does not show this repo to your gh login (${said}). Check gh auth status in a terminal.`;
  }
  return `Harbor could not ${action}: gh said "${said || 'it failed'}". Run the same gh command in a terminal to see the whole message.`;
}

function failure(action: string, err: unknown, limits: PrLimits): string {
  if (err instanceof RunTimeout) {
    return `Harbor stopped asking GitHub to ${action}: it took longer than ${Math.round(limits.ghMs / 1000)} seconds. Refresh to try again.`;
  }
  if (err instanceof RunMissing) return `Harbor could not ${action}: the GitHub CLI (gh) could not be run.`;
  return `Harbor could not ${action}: ${err instanceof Error ? err.message : String(err)}`;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A time gh gave, or null for none (gh writes `0001-01-01T00:00:00Z` for "not yet"). */
function timeOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || value.startsWith('0001-')) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function stateOf(raw: Record<string, unknown>): PullRequestState {
  const state = text(raw['state']).toUpperCase();
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  return raw['isDraft'] === true ? 'draft' : 'open';
}

function reviewOf(value: unknown): ReviewState {
  if (value === 'APPROVED') return 'approved';
  if (value === 'CHANGES_REQUESTED') return 'changes';
  if (value === 'REVIEW_REQUIRED') return 'required';
  return null;
}

/** `gh pr list --json` parsed: entries that are not pull requests are dropped. */
export function parsePullRequests(json: string): PullRequestSummary[] {
  const data: unknown = JSON.parse(json);
  if (!Array.isArray(data)) return [];
  const out: PullRequestSummary[] = [];
  for (const each of data) {
    if (typeof each !== 'object' || each === null) continue;
    const raw = each as Record<string, unknown>;
    const number = raw['number'];
    if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) continue;
    const url = text(raw['url']);
    out.push({
      number,
      title: text(raw['title']),
      state: stateOf(raw),
      url: url.startsWith('https://') ? url : '',
      review: reviewOf(raw['reviewDecision']),
      mergeState: text(raw['mergeStateStatus']) || null,
      mergeable: text(raw['mergeable']) || null,
      headSha: SHA.test(text(raw['headRefOid'])) ? text(raw['headRefOid']) : null,
      head: text(raw['headRefName']),
      base: text(raw['baseRefName']),
      updatedAt: timeOrNull(raw['updatedAt']),
      mergedAt: timeOrNull(raw['mergedAt']),
    });
  }
  return out.slice(0, MAX_PRS);
}

const BUCKETS: readonly CheckBucket[] = ['pass', 'fail', 'pending', 'skipping', 'cancel'];

/** `gh pr checks --json` parsed. A bucket gh did not give is read from the state. */
export function parseChecks(json: string): PrCheck[] {
  const data: unknown = JSON.parse(json);
  if (!Array.isArray(data)) return [];
  const out: PrCheck[] = [];
  for (const each of data) {
    if (typeof each !== 'object' || each === null) continue;
    const raw = each as Record<string, unknown>;
    const name = text(raw['name']);
    if (name === '') continue;
    const state = text(raw['state']).toUpperCase();
    const given = text(raw['bucket']) as CheckBucket;
    const bucket: CheckBucket = BUCKETS.includes(given)
      ? given
      : /FAIL|ERROR|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE/.test(state)
        ? 'fail'
        : /SUCCESS|PASS/.test(state)
          ? 'pass'
          : /SKIP|NEUTRAL/.test(state)
            ? 'skipping'
            : /CANCEL/.test(state)
              ? 'cancel'
              : 'pending';
    const link = text(raw['link']);
    out.push({
      name,
      workflow: text(raw['workflow']),
      bucket,
      state,
      link: link.startsWith('https://') ? link : '',
      description: text(raw['description']),
      startedAt: timeOrNull(raw['startedAt']),
      completedAt: timeOrNull(raw['completedAt']),
    });
  }
  return out;
}

/** The repo and job id of a GitHub Actions job link; null for a check from elsewhere. */
export function jobOfLink(link: string): { repo: string; job: string } | null {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#].*)?$/.exec(link.trim());
  return match ? { repo: `${match[1]}/${match[2]}`, job: match[3] ?? '' } : null;
}

// ESC [ ... letter, and the other ESC sequences a terminal log can hold.
// eslint-disable-next-line no-control-regex -- the escape character is what is being matched
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

/**
 * The end of `gh run view --log-failed`: each line's job and step columns and
 * timestamp taken off, ANSI codes stripped, group markers dropped, and the lines
 * up to the job's last `##[error]` kept (what follows is cleanup), at most
 * `max` lines and `LOG_CHARS` characters.
 */
export function logTail(raw: string, max = LOG_LINES): { lines: string[]; cut: boolean } {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const columns = line.split('\t');
      const body = columns.length >= 3 ? columns.slice(2).join('\t') : line;
      return body
        .replace(ANSI, '')
        .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/, '')
        .replace(/^##\[group\]/, '')
        .trimEnd();
    })
    .filter((line) => line !== '##[endgroup]');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let end = lines.length;
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    if ((lines[at] ?? '').includes('##[error]')) {
      end = at + 1;
      break;
    }
  }
  const start = Math.max(0, end - max);
  const kept = lines.slice(start, end);
  let cut = start > 0;
  let size = kept.reduce((sum, line) => sum + line.length + 1, 0);
  while (kept.length > 1 && size > LOG_CHARS) {
    size -= (kept.shift() ?? '').length + 1;
    cut = true;
  }
  if (size > LOG_CHARS && kept[0] !== undefined) {
    kept[0] = kept[0].slice(-LOG_CHARS);
    cut = true;
  }
  return { lines: kept, cut };
}

interface RepoTarget {
  gh: string;
  root: string;
}

/** gh on the PATH and the chat's folder; a blocked state or an error when either is missing. */
async function target(
  request: unknown,
  action: string,
  env: NodeJS.ProcessEnv
): Promise<RepoTarget | { ok: true; state: ThreadPrsBlocked } | { ok: false; error: string }> {
  const gh = binaryOnPath('gh', env);
  if (gh === null) return { ok: true, state: 'no-gh' };
  const status = await readGitStatus(field(request, 'cwd'), env);
  if (!status.ok) return { ok: false, error: status.error.replace(/^Harbor could not read the branch/, `Harbor could not ${action}`) };
  if (status.state === 'not-a-repo') return { ok: true, state: 'not-a-repo' };
  return { gh, root: status.root };
}

/**
 * The pull requests on GitHub whose head is the chat's branch (the name it is
 * pushed under), newest first: `gh pr list --head <branch> --state all`.
 */
export async function readThreadPrs(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: PrLimits = PR_LIMITS): Promise<ThreadPrsReply> {
  if (typeof field(request, 'cwd') !== 'string') return { ok: false, error: `Harbor could not read the pull requests: ${NO_FOLDER}` };
  const gh = binaryOnPath('gh', env);
  if (gh === null) return { ok: true, state: 'no-gh' };
  try {
    const status = await readGitStatus(field(request, 'cwd'), env);
    if (!status.ok) return { ok: false, error: `Harbor could not read the pull requests: ${NO_FOLDER}` };
    if (status.state === 'not-a-repo') return { ok: true, state: 'not-a-repo' };
    const { root, branch } = status;
    if (branch === null) return { ok: true, state: 'detached' };
    const [remoteName, merge] = await Promise.all([
      gitOne(['config', '--get', `branch.${branch}.remote`], root, env, limits),
      gitOne(['config', '--get', `branch.${branch}.merge`], root, env, limits),
    ]);
    const remote = remoteName !== null && remoteName !== '.' ? remoteName : status.origin ? 'origin' : null;
    const url = remote !== null ? await gitOne(['remote', 'get-url', remote], root, env, limits) : null;
    const repo = url !== null ? repoOfUrl(url) : null;
    if (repo === null) return { ok: true, state: 'no-github-remote' };
    const head = merge !== null && remoteName !== '.' ? merge.replace(/^refs\/heads\//, '') : branch;

    const listed = await run(
      gh,
      ['pr', 'list', '--repo', repo, '--head', head, '--state', 'all', '--limit', String(MAX_PRS), '--json', PR_FIELDS],
      root,
      ghEnv(env),
      limits.ghMs
    );
    if (listed.code !== 0) {
      if (signedOut(listed)) return { ok: true, state: 'signed-out' };
      return { ok: false, error: ghError('read the pull requests', listed) };
    }
    const prs = parsePullRequests(listed.stdout.trim() === '' ? '[]' : listed.stdout);
    prs.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return { ok: true, state: 'prs', repo, branch, head, pushed: status.upstream !== null, onDefault: status.onDefault, prs };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, error: 'Harbor could not read the pull requests: gh answered with something that is not JSON. Update gh (gh --version), then refresh.' };
    return { ok: false, error: failure('read the pull requests', err, limits) };
  }
}

/** The checks on one pull request: `gh pr checks <n> --json`. None yet is an empty list. */
export async function readPrChecks(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: PrLimits = PR_LIMITS): Promise<PrChecksReply> {
  const number = field(request, 'number');
  const repo = field(request, 'repo');
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    return { ok: false, error: 'Harbor could not read the checks: it does not know which pull request.' };
  }
  if (typeof repo !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    return { ok: false, error: 'Harbor could not read the checks: it does not know which repo.' };
  }
  try {
    const found = await target(request, 'read the checks', env);
    if ('ok' in found) {
      if (!found.ok) return found;
      return { ok: false, error: 'Harbor could not read the checks: the GitHub CLI (gh) is not on the PATH, or this folder is not a git repo.' };
    }
    const result = await run(found.gh, ['pr', 'checks', String(number), '--repo', repo, '--json', CHECK_FIELDS], found.root, ghEnv(env), limits.ghMs);
    // With --json, gh exits 0 whatever the checks say; 8 (pending) is taken as an answer too.
    if (result.code !== 0 && result.code !== 8) {
      if (/no checks reported/i.test(`${result.stderr}${result.stdout}`)) return { ok: true, checks: [] };
      return { ok: false, error: ghError('read the checks', result) };
    }
    return { ok: true, checks: parseChecks(result.stdout.trim() === '' ? '[]' : result.stdout) };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, error: 'Harbor could not read the checks: gh answered with something that is not JSON. Update gh, then refresh.' };
    return { ok: false, error: failure('read the checks', err, limits) };
  }
}

/**
 * One pull request by repo and number, for the ones a chat worked on whatever branch
 * they came from: `gh pr view <n> --repo <owner/name> --json`. Run in the chat's folder.
 */
export async function readPullRequest(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: PrLimits = PR_LIMITS): Promise<PullRequestReply> {
  const number = field(request, 'number');
  const repo = field(request, 'repo');
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    return { ok: false, error: 'Harbor could not read the pull request: it does not know which one.' };
  }
  if (typeof repo !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    return { ok: false, error: 'Harbor could not read the pull request: it does not know which repo.' };
  }
  try {
    const found = await target(request, 'read the pull request', env);
    if ('ok' in found) {
      if (!found.ok) return found;
      if (found.state === 'no-gh') return { ok: false, error: "Install GitHub's gh tool to see pull requests here." };
      return { ok: false, error: 'Harbor could not read the pull request: this chat\'s folder is not a git repo.' };
    }
    const result = await run(found.gh, ['pr', 'view', String(number), '--repo', repo, '--json', PR_FIELDS], found.root, ghEnv(env), limits.ghMs);
    if (result.code !== 0) return { ok: false, error: ghError(`read #${number} on ${repo}`, result) };
    const [pr] = parsePullRequests(`[${result.stdout.trim() || 'null'}]`);
    if (pr === undefined) return { ok: false, error: `Harbor could not read #${number} on ${repo}: gh gave no pull request. Update gh, then refresh.` };
    return { ok: true, pr };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, error: 'Harbor could not read the pull request: gh answered with something that is not JSON. Update gh, then refresh.' };
    return { ok: false, error: failure('read the pull request', err, limits) };
  }
}

/** The end of a failed Actions job's log, for the check's link: `gh run view --job <id> --log-failed`. */
export async function readCheckLog(request: unknown, env: NodeJS.ProcessEnv = process.env, limits: PrLimits = PR_LIMITS): Promise<CheckLogReply> {
  const link = field(request, 'link');
  const job = typeof link === 'string' ? jobOfLink(link) : null;
  if (job === null) {
    return { ok: false, error: 'This check does not run on GitHub Actions, so Harbor cannot read its log. Open it on GitHub to see why it failed.' };
  }
  try {
    const found = await target(request, 'read the log', env);
    if ('ok' in found) {
      if (!found.ok) return found;
      return { ok: false, error: 'Harbor could not read the log: the GitHub CLI (gh) is not on the PATH, or this folder is not a git repo.' };
    }
    const result = await run(found.gh, ['run', 'view', '--job', job.job, '--repo', job.repo, '--log-failed'], found.root, ghEnv(env), limits.ghMs);
    if (result.code !== 0) {
      if (/still in progress|has not completed/i.test(result.stderr)) {
        return { ok: false, error: 'The job is still running, so its log is not ready. Refresh when it ends.' };
      }
      return { ok: false, error: ghError('read the log', result) };
    }
    const tail = logTail(result.stdout);
    if (tail.lines.length === 0) {
      return { ok: false, error: 'GitHub kept no log for the failed steps (it may have expired). Open the job on GitHub to see it.' };
    }
    return { ok: true, ...tail };
  } catch (err) {
    return { ok: false, error: failure('read the log', err, limits) };
  }
}

/** How a pull request is merged; the repo's settings say which are allowed. */
export type MergeMethod = 'squash' | 'merge' | 'rebase';

export type MergePullRequestReply = { ok: true; method: MergeMethod } | { ok: false; error: string };

/** A merge over the network can take longer than a read. */
export const MERGE_MS = 60_000;

/** GitHub's merge states that mean "nothing blocks it": the button's own rule, checked again here. */
const MERGE_READY = new Set(['CLEAN', 'HAS_HOOKS']);

/** The method to merge with: squash when the repo allows it, else a merge commit, else rebase; null for none. */
export function pickMergeMethod(allowed: { squash: boolean; merge: boolean; rebase: boolean }): MergeMethod | null {
  if (allowed.squash) return 'squash';
  if (allowed.merge) return 'merge';
  if (allowed.rebase) return 'rebase';
  return null;
}

/**
 * `gh pr merge`'s arguments: the method, and the head commit the person saw, so a
 * commit pushed since makes GitHub refuse. Never `--admin` (past the repo's rules),
 * `--auto` (a merge later, unseen) or `--delete-branch` (the repo's own setting decides).
 */
export function mergeArgs(number: number, repo: string, method: MergeMethod, headSha: string): string[] {
  return ['pr', 'merge', String(number), '--repo', repo, `--${method}`, '--match-head-commit', headSha];
}

/** What a failed `gh pr merge` means, in plain words: what failed, gh's reason, the way out. */
function mergeError(number: number, base: string, result: RunResult): string {
  const said = firstLine(result.stderr) || firstLine(result.stdout);
  const what = `merge #${number} into ${base}`;
  if (signedOut(result) || /error connecting|could not resolve|timeout|network is unreachable|connection refused|HTTP 404/i.test(said)) {
    return ghError(what, result);
  }
  if (/head branch was modified|match-head-commit|expected head sha/i.test(said)) {
    return `Harbor did not ${what}: new commits were pushed to it since you looked. Refresh, check them, then merge again.`;
  }
  if (/HTTP 403|permission|must have (push|write|admin)/i.test(said)) {
    return `Harbor could not ${what}: your gh login may not merge in this repo (${said}). Ask someone with write access, or merge it on GitHub.`;
  }
  return `Harbor could not ${what}: GitHub said "${said || 'it failed'}". Open it on GitHub to see what blocks it, then try again.`;
}

/**
 * Merge one pull request: `gh pr merge <n> --repo <owner/name> --<method>`. The
 * only call in this file that writes. Before merging, main reads the pull request
 * again and refuses unless it is open, not a draft, mergeable, its merge state
 * clean, and its head the commit the person saw; the method is the first the repo
 * allows of squash, merge, rebase (`gh repo view --json`).
 */
export async function mergePullRequest(
  request: unknown,
  env: NodeJS.ProcessEnv = process.env,
  limits: PrLimits = PR_LIMITS,
  mergeMs: number = MERGE_MS
): Promise<MergePullRequestReply> {
  const number = field(request, 'number');
  const repo = field(request, 'repo');
  const seen = field(request, 'head');
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    return { ok: false, error: 'Harbor did not merge: it does not know which pull request.' };
  }
  if (typeof repo !== 'string' || !REPO.test(repo)) {
    return { ok: false, error: 'Harbor did not merge: it does not know which repo.' };
  }
  if (typeof seen !== 'string' || !SHA.test(seen)) {
    return { ok: false, error: `Harbor did not merge #${number}: it does not know which commit you saw. Refresh, then merge again.` };
  }
  let merging = false;
  try {
    const found = await target(request, `merge #${number}`, env);
    if ('ok' in found) {
      if (!found.ok) return found;
      if (found.state === 'no-gh') return { ok: false, error: `Harbor could not merge #${number}: install GitHub's gh tool first.` };
      return { ok: false, error: `Harbor could not merge #${number}: this chat's folder is not a git repo.` };
    }
    const [viewed, settings] = await Promise.all([
      run(found.gh, ['pr', 'view', String(number), '--repo', repo, '--json', PR_FIELDS], found.root, ghEnv(env), limits.ghMs),
      run(found.gh, ['repo', 'view', repo, '--json', 'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed'], found.root, ghEnv(env), limits.ghMs),
    ]);
    if (viewed.code !== 0) return { ok: false, error: ghError(`read #${number} on ${repo} before merging`, viewed) };
    if (settings.code !== 0) return { ok: false, error: ghError(`read how ${repo} merges`, settings) };
    const [pr] = parsePullRequests(`[${viewed.stdout.trim() || 'null'}]`);
    if (pr === undefined) return { ok: false, error: `Harbor could not merge #${number}: gh gave no pull request. Update gh, then refresh.` };
    const base = pr.base || 'its base';
    if (pr.state === 'merged') return { ok: false, error: `#${number} is already merged into ${base}. Refresh to see it.` };
    if (pr.state !== 'open') {
      return { ok: false, error: `Harbor did not merge #${number}: it is ${pr.state === 'draft' ? 'a draft' : 'closed'} now. Refresh to see it.` };
    }
    if (pr.headSha !== seen) {
      return { ok: false, error: `Harbor did not merge #${number}: new commits were pushed to it since you looked. Refresh, check them, then merge again.` };
    }
    if (pr.mergeable !== 'MERGEABLE' || !MERGE_READY.has(pr.mergeState ?? '')) {
      return {
        ok: false,
        error: `Harbor did not merge #${number}: GitHub says it cannot be merged right now (${pr.mergeState ?? pr.mergeable ?? 'unknown'}). Refresh, or open it on GitHub to see what blocks it.`,
      };
    }
    const allowed: unknown = JSON.parse(settings.stdout);
    const flags = typeof allowed === 'object' && allowed !== null ? (allowed as Record<string, unknown>) : {};
    const method = pickMergeMethod({
      squash: flags['squashMergeAllowed'] === true,
      merge: flags['mergeCommitAllowed'] === true,
      rebase: flags['rebaseMergeAllowed'] === true,
    });
    if (method === null) return { ok: false, error: `Harbor could not merge #${number}: ${repo} allows no merge method gh can use. Merge it on GitHub.` };
    merging = true;
    const merged = await run(found.gh, mergeArgs(number, repo, method, seen), found.root, ghEnv(env), mergeMs);
    if (merged.code !== 0) return { ok: false, error: mergeError(number, base, merged) };
    return { ok: true, method };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, error: `Harbor could not merge #${number}: gh answered with something that is not JSON. Update gh, then refresh.` };
    if (err instanceof RunTimeout && merging) {
      return {
        ok: false,
        error: `Harbor stopped waiting for GitHub to merge #${number} after ${Math.round(mergeMs / 1000)} seconds. It may still have merged: refresh before trying again.`,
      };
    }
    return { ok: false, error: failure(`merge #${number}`, err, limits) };
  }
}
