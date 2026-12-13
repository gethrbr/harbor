import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import {
  jobOfLink,
  logTail,
  mergeArgs,
  mergePullRequest,
  parseChecks,
  pickMergeMethod,
  readCheckLog,
  readPrChecks,
  readPullRequest,
  readThreadPrs,
  repoOfUrl,
} from '../thread-prs.js';

const made: string[] = [];

function scratch(prefix = 'harbor-prs-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The PATH folder: git, and every program in /usr/bin and /bin but `gh`, so no `gh`
 * unless a test adds its own. A CI runner keeps `gh` in /usr/bin, which on the PATH
 * itself made "gh is missing" untestable there.
 */
const GIT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-prs-path-')));
symlinkSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(), join(GIT_DIR, 'git'));
// By name, not existsSync: a broken link in /bin (a CI runner has some) reads as absent.
const linked = new Set(['git', 'gh']);
for (const dir of ['/usr/bin', '/bin']) {
  for (const name of readdirSync(dir)) {
    if (linked.has(name)) continue;
    linked.add(name);
    symlinkSync(join(dir, name), join(GIT_DIR, name));
  }
}
afterAll(() => rmSync(GIT_DIR, { recursive: true, force: true }));

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: GIT_DIR,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, env: ENV, stdio: 'ignore' });
}

/** A repo on feat/cart whose origin names GitHub, upstream set by hand: nothing reaches the network. */
function githubRepo(remote = 'git@github.com:acme/shop.git'): string {
  const repo = scratch();
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.ts'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'a');
  git(repo, 'checkout', '-q', '-b', 'feat/cart');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'update-ref', 'refs/remotes/origin/feat/cart', 'HEAD');
  git(repo, 'config', 'branch.feat/cart.remote', 'origin');
  git(repo, 'config', 'branch.feat/cart.merge', 'refs/heads/feat/cart');
  return repo;
}

const PRS = JSON.stringify([
  {
    number: 12,
    title: 'Cart totals',
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/acme/shop/pull/12',
    reviewDecision: 'CHANGES_REQUESTED',
    mergeStateStatus: 'BLOCKED',
    headRefName: 'feat/cart',
    baseRefName: 'main',
    updatedAt: '2026-12-11T10:00:00Z',
    mergedAt: null,
  },
  {
    number: 9,
    title: 'First try',
    state: 'MERGED',
    isDraft: false,
    url: 'https://github.com/acme/shop/pull/9',
    reviewDecision: '',
    mergeStateStatus: 'UNKNOWN',
    headRefName: 'feat/cart',
    baseRefName: 'main',
    updatedAt: '2026-12-01T10:00:00Z',
    mergedAt: '2026-12-01T10:00:00Z',
  },
]);

const CHECKS = JSON.stringify([
  {
    name: 'test',
    state: 'FAILURE',
    bucket: 'fail',
    link: 'https://github.com/acme/shop/actions/runs/111/job/222',
    startedAt: '2026-12-11T10:00:00Z',
    completedAt: '2026-12-11T10:03:00Z',
    workflow: 'CI',
    description: '',
  },
  {
    name: 'e2e',
    state: 'IN_PROGRESS',
    bucket: 'pending',
    link: 'https://github.com/acme/shop/actions/runs/111/job/223',
    startedAt: '2026-12-11T10:00:00Z',
    completedAt: '0001-01-01T00:00:00Z',
    workflow: 'CI',
    description: '',
  },
]);

const LOG = [
  'test\tUNKNOWN STEP\t2026-12-11T10:01:00.1234567Z \u001b[36;1mnpm test\u001b[0m',
  'test\tUNKNOWN STEP\t2026-12-11T10:02:00.1234567Z FAIL cart.test.ts > totals',
  'test\tUNKNOWN STEP\t2026-12-11T10:02:01.1234567Z ##[error]Process completed with exit code 1.',
  'test\tUNKNOWN STEP\t2026-12-11T10:02:02.1234567Z Post job cleanup.',
].join('\n');

/**
 * A fake `gh` on the PATH: it logs its arguments and answers by its first two
 * (`pr list`, `pr checks`, `run view`), or exits `exitCode` with `stderr`.
 */
function fakeGh(reply: { exitCode?: number; stderr?: string } = {}): { env: NodeJS.ProcessEnv; log: string } {
  const bin = scratch('harbor-prs-bin-');
  const log = join(bin, 'calls.txt');
  writeFileSync(join(bin, 'prs.json'), PRS);
  writeFileSync(join(bin, 'checks.json'), CHECKS);
  writeFileSync(join(bin, 'pr.json'), JSON.stringify(JSON.parse(PRS)[1]));
  writeFileSync(join(bin, 'log.txt'), LOG);
  const script = join(bin, 'gh');
  const fail = reply.exitCode !== undefined ? `printf '%s\\n' '${reply.stderr ?? ''}' >&2\nexit ${reply.exitCode}\n` : '';
  writeFileSync(
    script,
    `#!/bin/sh\nprintf '%s ' "$@" >> '${log}'\nprintf '\\n' >> '${log}'\n${fail}case "$1 $2" in\n` +
      `  "pr list") cat '${bin}/prs.json' ;;\n` +
      `  "pr checks") cat '${bin}/checks.json' ;;\n` +
      `  "pr view") cat '${bin}/pr.json' ;;\n` +
      `  "run view") cat '${bin}/log.txt' ;;\n` +
      `esac\n`
  );
  chmodSync(script, 0o755);
  return { env: { ...ENV, PATH: `${bin}:${ENV['PATH'] ?? ''}` }, log };
}

describe('the bridge', () => {
  it('has a channel for each PR read, answered by main', () => {
    for (const name of ['threadPullRequests', 'threadPrChecks', 'threadPullRequest', 'threadCheckLog'] as const) {
      expect(CHANNELS[name]).toMatch(/^harbor:/);
      expect(mainCapabilities()).toContain(name);
    }
  });
});

describe('readThreadPrs', () => {
  it("lists the branch's pull requests, newest first, naming the repo", async () => {
    const repo = githubRepo();
    const { env, log } = fakeGh();
    const reply = await readThreadPrs({ cwd: repo }, env);
    expect(reply).toMatchObject({ ok: true, state: 'prs', repo: 'acme/shop', branch: 'feat/cart', head: 'feat/cart', pushed: true, onDefault: false });
    if (!reply.ok || reply.state !== 'prs') throw new Error('no prs');
    expect(reply.prs.map((pr) => [pr.number, pr.state, pr.review])).toEqual([
      [12, 'open', 'changes'],
      [9, 'merged', null],
    ]);
    expect(readFileSync(log, 'utf8')).toContain('pr list --repo acme/shop --head feat/cart --state all --limit 5 --json number,title,state,isDraft');
  });

  it('says gh is missing, with no call made', async () => {
    expect(await readThreadPrs({ cwd: githubRepo() }, ENV)).toEqual({ ok: true, state: 'no-gh' });
  });

  it('says gh is not signed in when it exits 4', async () => {
    const { env } = fakeGh({ exitCode: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' });
    expect(await readThreadPrs({ cwd: githubRepo() }, env)).toEqual({ ok: true, state: 'signed-out' });
  });

  it('says there is no GitHub remote, and never runs gh', async () => {
    const { env, log } = fakeGh();
    const repo = githubRepo('https://gitlab.com/acme/shop.git');
    expect(await readThreadPrs({ cwd: repo }, env)).toEqual({ ok: true, state: 'no-github-remote' });
    const none = scratch();
    git(none, 'init', '-q', '-b', 'main');
    git(none, 'commit', '-q', '--allow-empty', '-m', 'a');
    git(none, 'checkout', '-q', '-b', 'x');
    expect(await readThreadPrs({ cwd: none }, env)).toEqual({ ok: true, state: 'no-github-remote' });
    expect(() => readFileSync(log, 'utf8')).toThrow();
  });

  it('says a folder outside git is not a repo, and a gh failure in words', async () => {
    const { env } = fakeGh();
    expect(await readThreadPrs({ cwd: scratch() }, env)).toEqual({ ok: true, state: 'not-a-repo' });
    const broken = fakeGh({ exitCode: 1, stderr: 'error connecting to api.github.com' });
    expect(await readThreadPrs({ cwd: githubRepo() }, broken.env)).toMatchObject({
      ok: false,
      error: expect.stringContaining('GitHub could not be reached'),
    });
  });
});

describe('readPrChecks', () => {
  it('parses the checks, with gh\'s zero time read as not finished', async () => {
    const { env, log } = fakeGh();
    const reply = await readPrChecks({ cwd: githubRepo(), repo: 'acme/shop', number: 12 }, env);
    expect(reply).toMatchObject({
      ok: true,
      checks: [
        { name: 'test', bucket: 'fail', workflow: 'CI', completedAt: '2026-12-11T10:03:00Z' },
        { name: 'e2e', bucket: 'pending', completedAt: null },
      ],
    });
    expect(readFileSync(log, 'utf8')).toContain('pr checks 12 --repo acme/shop --json name,state,bucket,link');
  });

  it('refuses a bad number or repo before running gh', async () => {
    const { env } = fakeGh();
    expect(await readPrChecks({ cwd: githubRepo(), repo: 'acme/shop', number: -1 }, env)).toMatchObject({ ok: false });
    expect(await readPrChecks({ cwd: githubRepo(), repo: '--web', number: 1 }, env)).toMatchObject({ ok: false });
  });

  it('reads a bucket from the state when gh gives none', () => {
    expect(parseChecks(JSON.stringify([{ name: 'lint', state: 'TIMED_OUT' }, { name: 'x', state: 'QUEUED' }])).map((each) => each.bucket)).toEqual([
      'fail',
      'pending',
    ]);
  });
});

describe('readPullRequest', () => {
  it('reads one pull request by repo and number', async () => {
    const { env, log } = fakeGh();
    const reply = await readPullRequest({ cwd: githubRepo(), repo: 'acme/site', number: 9 }, env);
    expect(reply).toMatchObject({ ok: true, pr: { number: 9, title: 'First try', state: 'merged', base: 'main' } });
    expect(readFileSync(log, 'utf8')).toContain('pr view 9 --repo acme/site --json number,title,state,isDraft');
  });

  it('refuses a bad number or repo before running gh, and says what gh said', async () => {
    const { env } = fakeGh();
    expect(await readPullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 0 }, env)).toMatchObject({ ok: false });
    expect(await readPullRequest({ cwd: githubRepo(), repo: '--web', number: 1 }, env)).toMatchObject({ ok: false });
    const failing = fakeGh({ exitCode: 1, stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 9.' });
    expect(await readPullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 9 }, failing.env)).toMatchObject({ ok: false, error: expect.stringContaining('#9 on acme/shop') });
  });
});

describe('readCheckLog', () => {
  it('keeps the lines up to the last error, without columns, times or colour codes', async () => {
    const { env, log } = fakeGh();
    const reply = await readCheckLog({ cwd: githubRepo(), link: 'https://github.com/acme/shop/actions/runs/111/job/222' }, env);
    expect(reply).toEqual({
      ok: true,
      lines: ['npm test', 'FAIL cart.test.ts > totals', '##[error]Process completed with exit code 1.'],
      cut: false,
    });
    expect(readFileSync(log, 'utf8')).toContain('run view --job 222 --repo acme/shop --log-failed');
  });

  it('says a check outside Actions has no log here', async () => {
    const { env } = fakeGh();
    expect(await readCheckLog({ cwd: githubRepo(), link: 'https://example.com/ci/1' }, env)).toMatchObject({
      ok: false,
      error: expect.stringContaining('does not run on GitHub Actions'),
    });
  });

  it('cuts to the last lines and a size cap', () => {
    const raw = Array.from({ length: 200 }, (_, at) => `line ${at}`).join('\n');
    const tail = logTail(raw, 80);
    expect(tail.cut).toBe(true);
    expect(tail.lines).toHaveLength(80);
    expect(tail.lines.at(-1)).toBe('line 199');
    const huge = logTail('x'.repeat(50_000));
    expect(huge.lines[0]?.length).toBeLessThanOrEqual(16_000);
  });
});

describe('parsing links and remotes', () => {
  it('reads owner/name from GitHub remotes only', () => {
    expect(repoOfUrl('git@github.com:acme/shop.git')).toBe('acme/shop');
    expect(repoOfUrl('https://github.com/acme/shop')).toBe('acme/shop');
    expect(repoOfUrl('ssh://git@github.com/acme/shop.git')).toBe('acme/shop');
    expect(repoOfUrl('https://gitlab.com/acme/shop')).toBeNull();
  });

  it('reads the job of an Actions link only', () => {
    expect(jobOfLink('https://github.com/acme/shop/actions/runs/1/job/2')).toEqual({ repo: 'acme/shop', job: '2' });
    expect(jobOfLink('https://github.com/acme/shop/runs/2')).toBeNull();
  });
});

const HEAD = 'a'.repeat(40);

/** An open pull request GitHub says can merge now, head `HEAD`: what `gh pr view --json` gives. */
function mergeablePr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 290,
    title: 'Merge button',
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/acme/shop/pull/290',
    reviewDecision: '',
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    headRefName: 'feat/cart',
    headRefOid: HEAD,
    baseRefName: 'main',
    updatedAt: '2026-12-13T10:00:00Z',
    mergedAt: null,
    ...overrides,
  };
}

/**
 * A fake `gh` for merging: `pr view` answers `pr`, `repo view` answers `settings`,
 * `pr merge` exits `mergeExit` with `mergeStderr`. Each call's arguments are logged
 * one per line, a file per call, so a test reads exactly what gh was given.
 */
function fakeMergeGh(
  options: { pr?: Record<string, unknown>; settings?: Record<string, boolean>; mergeExit?: number; mergeStderr?: string } = {}
): { env: NodeJS.ProcessEnv; calls: () => string[][] } {
  const bin = scratch('harbor-merge-bin-');
  const logs = join(bin, 'calls');
  mkdirSync(logs);
  writeFileSync(join(bin, 'pr.json'), JSON.stringify(options.pr ?? mergeablePr()));
  writeFileSync(
    join(bin, 'repo.json'),
    JSON.stringify(options.settings ?? { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true })
  );
  const script = join(bin, 'gh');
  // One log file per call (by pid): the reads run side by side, so a shared file could interleave.
  writeFileSync(
    script,
    `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg" >> '${logs}/'$$; done\ncase "$1 $2" in\n` +
      `  "pr view") cat '${bin}/pr.json' ;;\n` +
      `  "repo view") cat '${bin}/repo.json' ;;\n` +
      `  "pr merge") printf '%s\\n' '${options.mergeStderr ?? ''}' >&2; exit ${options.mergeExit ?? 0} ;;\n` +
      `esac\n`
  );
  chmodSync(script, 0o755);
  const calls = (): string[][] =>
    readdirSync(logs).map((name) => readFileSync(join(logs, name), 'utf8').replace(/\n$/, '').split('\n'));
  return { env: { ...ENV, PATH: `${bin}:${ENV['PATH'] ?? ''}` }, calls };
}

function mergeCall(calls: string[][]): string[] | undefined {
  return calls.find((args) => args[0] === 'pr' && args[1] === 'merge');
}

describe('mergePullRequest', () => {
  it('squash-merges when the repo allows it, naming the repo and the head commit seen', async () => {
    const { env, calls } = fakeMergeGh();
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, env)).toEqual({ ok: true, method: 'squash' });
    expect(mergeCall(calls())).toEqual(['pr', 'merge', '290', '--repo', 'acme/shop', '--squash', '--match-head-commit', HEAD]);
    expect(calls().find((args) => args[0] === 'repo')).toEqual([
      'repo',
      'view',
      'acme/shop',
      '--json',
      'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed',
    ]);
  });

  it('falls back to a merge commit, then rebase, as the repo allows', async () => {
    const merge = fakeMergeGh({ settings: { squashMergeAllowed: false, mergeCommitAllowed: true, rebaseMergeAllowed: true } });
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, merge.env)).toEqual({ ok: true, method: 'merge' });
    expect(mergeCall(merge.calls())).toContain('--merge');
    const rebase = fakeMergeGh({ settings: { squashMergeAllowed: false, mergeCommitAllowed: false, rebaseMergeAllowed: true } });
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, rebase.env)).toEqual({ ok: true, method: 'rebase' });
    expect(mergeCall(rebase.calls())).toContain('--rebase');
  });

  it('picks squash, else merge, else rebase, else none', () => {
    expect(pickMergeMethod({ squash: true, merge: true, rebase: true })).toBe('squash');
    expect(pickMergeMethod({ squash: false, merge: true, rebase: true })).toBe('merge');
    expect(pickMergeMethod({ squash: false, merge: false, rebase: true })).toBe('rebase');
    expect(pickMergeMethod({ squash: false, merge: false, rebase: false })).toBeNull();
  });

  it('never passes --admin, --auto or --delete-branch, whatever the method', () => {
    for (const method of ['squash', 'merge', 'rebase'] as const) {
      const args = mergeArgs(7, 'acme/shop', method, HEAD);
      for (const banned of ['--admin', '--auto', '--delete-branch', '-d']) expect(args).not.toContain(banned);
    }
  });

  it('refuses a bad number, repo or head before running gh', async () => {
    const { env, calls } = fakeMergeGh();
    const cwd = githubRepo();
    for (const request of [
      { cwd, repo: 'acme/shop', number: 0, head: HEAD },
      { cwd, repo: 'acme/shop', number: 1.5, head: HEAD },
      { cwd, repo: 'acme/shop', number: '290', head: HEAD },
      { cwd, repo: '--admin', number: 290, head: HEAD },
      { cwd, repo: 'acme/shop; rm -rf ~', number: 290, head: HEAD },
      { cwd, repo: 'acme/shop/extra', number: 290, head: HEAD },
      { cwd, repo: 'acme/shop', number: 290, head: 'main' },
      { cwd, repo: 'acme/shop', number: 290 },
      null,
    ]) {
      expect(await mergePullRequest(request, env)).toMatchObject({ ok: false });
    }
    expect(calls()).toEqual([]);
  });

  it('refuses, without merging, a pull request that is not ready on GitHub now', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ isDraft: true }, 'a draft'],
      [{ state: 'CLOSED' }, 'closed'],
      [{ state: 'MERGED' }, 'already merged'],
      [{ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, 'cannot be merged right now'],
      [{ mergeStateStatus: 'BLOCKED' }, 'cannot be merged right now'],
      [{ mergeStateStatus: 'UNSTABLE' }, 'cannot be merged right now'],
      [{ headRefOid: 'b'.repeat(40) }, 'new commits were pushed'],
    ];
    for (const [change, words] of cases) {
      const { env, calls } = fakeMergeGh({ pr: mergeablePr(change) });
      expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, env)).toMatchObject({
        ok: false,
        error: expect.stringContaining(words),
      });
      expect(mergeCall(calls())).toBeUndefined();
    }
  });

  it("merges a HAS_HOOKS pull request, and says why in plain words when GitHub refuses", async () => {
    const hooks = fakeMergeGh({ pr: mergeablePr({ mergeStateStatus: 'HAS_HOOKS' }) });
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, hooks.env)).toMatchObject({ ok: true });
    const refused = fakeMergeGh({ mergeExit: 1, mergeStderr: 'X Pull request acme/shop#290 is not mergeable: the base branch policy prohibits the merge.' });
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, refused.env)).toEqual({
      ok: false,
      error:
        'Harbor could not merge #290 into main: GitHub said "X Pull request acme/shop#290 is not mergeable: the base branch policy prohibits the merge.". Open it on GitHub to see what blocks it, then try again.',
    });
    const moved = fakeMergeGh({ mergeExit: 1, mergeStderr: 'GraphQL: Head branch was modified. Review and try the merge again.' });
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, moved.env)).toMatchObject({
      ok: false,
      error: expect.stringContaining('new commits were pushed'),
    });
  });

  it('says a slow merge may still have landed', async () => {
    const bin = scratch('harbor-merge-slow-');
    const script = join(bin, 'gh');
    writeFileSync(join(bin, 'pr.json'), JSON.stringify(mergeablePr()));
    writeFileSync(
      script,
      `#!/bin/sh\ncase "$1 $2" in\n  "pr view") cat '${bin}/pr.json' ;;\n  "repo view") echo '{"squashMergeAllowed":true}' ;;\n  "pr merge") sleep 5 ;;\nesac\n`
    );
    chmodSync(script, 0o755);
    const env = { ...ENV, PATH: `${bin}:${ENV['PATH'] ?? ''}` };
    expect(await mergePullRequest({ cwd: githubRepo(), repo: 'acme/shop', number: 290, head: HEAD }, env, undefined, 300)).toMatchObject({
      ok: false,
      error: expect.stringContaining('It may still have merged'),
    });
  });

  it('runs gh without a shell', () => {
    const source = readFileSync(join(__dirname, '..', 'thread-prs.ts'), 'utf8');
    expect(source).not.toMatch(/shell\s*:/);
    expect(source).not.toContain('node:child_process');
    const runner = readFileSync(join(__dirname, '..', 'git-actions.ts'), 'utf8');
    const body = runner.slice(runner.indexOf('export function run('), runner.indexOf('export function run(') + 600);
    expect(body).toContain('execFile(');
    expect(body).not.toMatch(/shell\s*:\s*true/);
  });
});

describe('the merge bridge', () => {
  it('has a channel answered by main', () => {
    expect(CHANNELS.threadMergePullRequest).toBe('harbor:thread-merge-pull-request');
    expect(mainCapabilities()).toContain('threadMergePullRequest');
  });
});
