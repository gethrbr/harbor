import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import {
  commitError,
  commitFiles,
  isGitHubUrl,
  openPullRequest,
  pushBranch,
  pushError,
  readGitStatus,
  undoCommit,
  type GitStatusReply,
} from '../git-actions.js';

const made: string[] = [];

function scratch(prefix = 'harbor-git-'): string {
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
const GIT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-git-path-')));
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A repo on `branch` with one commit, and a bare repo as its origin (never a network remote). */
function repoWithRemote(branch = 'feat/cart'): { repo: string; bare: string } {
  const bare = scratch('harbor-git-bare-');
  git(bare, 'init', '-q', '--bare', '-b', 'master');
  const repo = scratch();
  git(repo, 'init', '-q', '-b', 'master');
  write(repo, 'a.ts', 'one\n');
  write(repo, 'b.ts', 'two\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', '-u', 'origin', 'master');
  if (branch !== 'master') git(repo, 'checkout', '-q', '-b', branch);
  return { repo, bare };
}

function repoState(reply: GitStatusReply): Extract<GitStatusReply, { state: 'repo' }> {
  if (!reply.ok || reply.state !== 'repo') throw new Error(`not a repo reply: ${JSON.stringify(reply)}`);
  return reply;
}

describe('the bridge', () => {
  it('has a channel for each git action, answered by main', () => {
    for (const name of ['gitStatus', 'gitCommit', 'gitUndoCommit', 'gitPush', 'gitOpenPullRequest'] as const) {
      expect(CHANNELS[name]).toMatch(/^harbor:git-/);
      expect(mainCapabilities()).toContain(name);
    }
  });
});

describe('reading the branch', () => {
  it('says a plain folder is not a repo, and refuses a relative path', async () => {
    expect(await readGitStatus(scratch(), ENV)).toEqual({ ok: true, state: 'not-a-repo' });
    expect(await readGitStatus('relative/path', ENV)).toMatchObject({ ok: false });
  });

  it('reads the branch, its upstream and ahead and behind', async () => {
    const { repo } = repoWithRemote();
    let state = repoState(await readGitStatus(repo, ENV));
    expect(state).toMatchObject({ branch: 'feat/cart', upstream: null, origin: true, onDefault: false, defaultBranch: 'master' });

    git(repo, 'push', '-q', '-u', 'origin', 'feat/cart');
    write(repo, 'a.ts', 'one\nmore\n');
    git(repo, 'commit', '-q', '-am', 'more');
    state = repoState(await readGitStatus(repo, ENV));
    expect(state).toMatchObject({ upstream: 'origin/feat/cart', ahead: 1, behind: 0 });
    expect(state.head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('marks master as the default branch', async () => {
    const { repo } = repoWithRemote('master');
    expect(repoState(await readGitStatus(repo, ENV))).toMatchObject({ branch: 'master', onDefault: true });
  });
});

describe('committing the files shown', () => {
  it('commits exactly the paths given, and leaves other staged and changed work alone', async () => {
    const { repo } = repoWithRemote();
    write(repo, 'a.ts', 'one changed\n');
    write(repo, 'b.ts', 'two changed\n');
    write(repo, 'new/c.ts', 'new file\n');
    write(repo, 'staged.ts', 'someone staged this\n');
    git(repo, 'add', 'staged.ts');

    const reply = await commitFiles({ cwd: repo, paths: ['a.ts', 'new/c.ts'], message: 'Fix the cart\n\nbody' }, ENV);
    expect(reply).toMatchObject({ ok: true, subject: 'Fix the cart', files: 2 });
    if (!reply.ok) return;
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(reply.sha);
    expect(reply.sha.startsWith(reply.short)).toBe(true);

    const inCommit = git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort();
    expect(inCommit).toEqual(['a.ts', 'new/c.ts']);
    // The other staged file is still staged and not committed; b.ts is still only changed.
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('staged.ts');
    expect(git(repo, 'diff', '--name-only')).toBe('b.ts');
  });

  it('commits a deleted file and both sides of a rename', async () => {
    const { repo } = repoWithRemote();
    unlinkSync(join(repo, 'b.ts'));
    git(repo, 'mv', 'a.ts', 'moved.ts');
    git(repo, 'reset', '-q');
    const reply = await commitFiles({ cwd: repo, paths: ['b.ts', 'moved.ts', 'a.ts'], message: 'Move and drop' }, ENV);
    expect(reply).toMatchObject({ ok: true });
    expect(git(repo, 'ls-files').split('\n').sort()).toEqual(['moved.ts']);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('treats a path as a literal file name, never a pattern', async () => {
    const { repo } = repoWithRemote();
    write(repo, 'a.ts', 'changed\n');
    write(repo, 'b.ts', 'changed\n');
    const reply = await commitFiles({ cwd: repo, paths: ['*.ts'], message: 'glob' }, ENV);
    expect(reply.ok).toBe(false);
    expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('refuses paths outside the repo, an empty message and an empty list', async () => {
    const { repo } = repoWithRemote();
    write(repo, 'a.ts', 'changed\n');
    for (const paths of [['../outside'], ['/etc/hosts'], ['a/../../x']]) {
      const reply = await commitFiles({ cwd: repo, paths, message: 'x' }, ENV);
      expect(reply).toMatchObject({ ok: false, error: expect.stringContaining('outside the repo') });
    }
    expect(await commitFiles({ cwd: repo, paths: ['a.ts'], message: '   ' }, ENV)).toEqual({ ok: false, error: 'Write a commit message first.' });
    expect(await commitFiles({ cwd: repo, paths: [], message: 'x' }, ENV)).toMatchObject({ ok: false });
    expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('says in plain words that git does not know who you are', async () => {
    const { repo } = repoWithRemote();
    git(repo, 'config', 'user.useConfigOnly', 'true');
    write(repo, 'a.ts', 'changed\n');
    const bare: NodeJS.ProcessEnv = { ...ENV };
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete bare[key];
    const reply = await commitFiles({ cwd: repo, paths: ['a.ts'], message: 'x' }, bare);
    expect(reply).toMatchObject({ ok: false, error: expect.stringContaining('Git does not know who you are') });
  });
});

describe('undoing the commit', () => {
  it('moves the branch back and keeps the changes staged', async () => {
    const { repo } = repoWithRemote();
    const before = git(repo, 'rev-parse', 'HEAD');
    write(repo, 'a.ts', 'changed\n');
    const reply = await commitFiles({ cwd: repo, paths: ['a.ts'], message: 'x' }, ENV);
    if (!reply.ok) throw new Error(reply.error);
    expect(await undoCommit({ cwd: repo, sha: reply.sha }, ENV)).toEqual({ ok: true });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('a.ts');
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe('changed\n');
  });

  it('does nothing once HEAD has moved past that commit', async () => {
    const { repo } = repoWithRemote();
    write(repo, 'a.ts', 'changed\n');
    const reply = await commitFiles({ cwd: repo, paths: ['a.ts'], message: 'x' }, ENV);
    if (!reply.ok) throw new Error(reply.error);
    write(repo, 'b.ts', 'later\n');
    git(repo, 'commit', '-q', '-am', 'later');
    const head = git(repo, 'rev-parse', 'HEAD');
    const undo = await undoCommit({ cwd: repo, sha: reply.sha }, ENV);
    expect(undo).toMatchObject({ ok: false, error: expect.stringContaining('the branch has moved since') });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('refuses a commit that is already pushed, and the first commit', async () => {
    const { repo } = repoWithRemote();
    write(repo, 'a.ts', 'changed\n');
    const reply = await commitFiles({ cwd: repo, paths: ['a.ts'], message: 'x' }, ENV);
    if (!reply.ok) throw new Error(reply.error);
    git(repo, 'push', '-q', '-u', 'origin', 'feat/cart');
    expect(await undoCommit({ cwd: repo, sha: reply.sha }, ENV)).toMatchObject({ ok: false, error: expect.stringContaining('already pushed') });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(reply.sha);

    const lone = scratch();
    git(lone, 'init', '-q', '-b', 'main');
    write(lone, 'x.ts', 'x\n');
    const first = await commitFiles({ cwd: lone, paths: ['x.ts'], message: 'first' }, ENV);
    if (!first.ok) throw new Error(first.error);
    expect(await undoCommit({ cwd: lone, sha: first.sha }, ENV)).toMatchObject({ ok: false, error: expect.stringContaining('first commit') });
  });

  it('refuses something that is not a sha', async () => {
    const { repo } = repoWithRemote();
    expect(await undoCommit({ cwd: repo, sha: 'HEAD' }, ENV)).toMatchObject({ ok: false });
  });
});

describe('pushing', () => {
  it('with no upstream asks for one, then pushes and sets origin/<branch>', async () => {
    const { repo, bare } = repoWithRemote();
    write(repo, 'a.ts', 'changed\n');
    git(repo, 'commit', '-q', '-am', 'work');

    const first = await pushBranch({ cwd: repo }, ENV);
    expect(first).toMatchObject({ ok: false, error: expect.stringContaining('has no upstream yet') });

    expect(await pushBranch({ cwd: repo, setUpstream: true }, ENV)).toEqual({ ok: true, upstream: 'origin/feat/cart' });
    expect(git(bare, 'rev-parse', 'refs/heads/feat/cart')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feat/cart');

    write(repo, 'b.ts', 'more\n');
    git(repo, 'commit', '-q', '-am', 'more');
    expect(await pushBranch({ cwd: repo }, ENV)).toEqual({ ok: true, upstream: 'origin/feat/cart' });
    expect(git(bare, 'rev-parse', 'refs/heads/feat/cart')).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('refuses the default branch unless the person ticked it', async () => {
    const { repo, bare } = repoWithRemote('master');
    write(repo, 'a.ts', 'changed\n');
    git(repo, 'commit', '-q', '-am', 'on master');
    const before = git(bare, 'rev-parse', 'refs/heads/master');

    const refused = await pushBranch({ cwd: repo }, ENV);
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('Tick "Push to master"') });
    expect(git(bare, 'rev-parse', 'refs/heads/master')).toBe(before);

    expect(await pushBranch({ cwd: repo, toDefault: true }, ENV)).toMatchObject({ ok: true });
    expect(git(bare, 'rev-parse', 'refs/heads/master')).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('never force pushes: a remote that moved on is left as it is, in plain words', async () => {
    const { repo, bare } = repoWithRemote();
    git(repo, 'push', '-q', '-u', 'origin', 'feat/cart');
    // Someone else pushes to the same branch.
    const other = scratch();
    execFileSync('git', ['clone', '-q', '-b', 'feat/cart', bare, other], { env: ENV, stdio: 'ignore' });
    write(other, 'b.ts', 'theirs\n');
    git(other, 'commit', '-q', '-am', 'theirs');
    git(other, 'push', '-q');
    const theirs = git(bare, 'rev-parse', 'refs/heads/feat/cart');

    write(repo, 'a.ts', 'mine\n');
    git(repo, 'commit', '-q', '-am', 'mine');
    const reply = await pushBranch({ cwd: repo }, ENV);
    expect(reply).toMatchObject({ ok: false, error: expect.stringContaining('has commits this branch does not have') });
    expect(git(bare, 'rev-parse', 'refs/heads/feat/cart')).toBe(theirs);
  });

  it('says a missing origin and a detached HEAD in plain words', async () => {
    const repo = scratch();
    git(repo, 'init', '-q', '-b', 'work');
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'a');
    expect(await pushBranch({ cwd: repo, setUpstream: true }, ENV)).toMatchObject({ ok: false, error: expect.stringContaining('no remote named origin') });
    git(repo, 'checkout', '-q', '--detach');
    expect(await pushBranch({ cwd: repo }, ENV)).toMatchObject({ ok: false, error: expect.stringContaining('detached HEAD') });
  });
});

describe('plain words for git errors', () => {
  it('says what went wrong, why and the way out', () => {
    expect(pushError('To x\n ! [rejected] main -> main (fetch first)\nerror: failed to push', 'origin/main')).toContain('Pull them in first');
    expect(pushError("fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'origin/x')).toContain('could not sign in');
    expect(pushError('ssh: Could not resolve host: github.com', 'origin/x')).toContain('could not be reached');
    expect(pushError('remote: error: GH006: Protected branch update failed', 'origin/main')).toContain('protected');
    expect(pushError('fatal: something odd', 'origin/x')).toContain('git said "something odd"');
    expect(commitError('fatal: Unable to create \'/r/.git/index.lock\': File exists.', '')).toContain('another git command');
    expect(commitError('', 'nothing to commit, working tree clean')).toContain('already match the last commit');
  });

  it('knows a GitHub remote', () => {
    expect(isGitHubUrl('git@github.com:acme/shop.git')).toBe(true);
    expect(isGitHubUrl('https://github.com/acme/shop')).toBe(true);
    expect(isGitHubUrl('ssh://git@github.com/acme/shop.git')).toBe(true);
    expect(isGitHubUrl('https://gitlab.com/acme/shop')).toBe(false);
    expect(isGitHubUrl('https://github.com.evil.io/acme/shop')).toBe(false);
    expect(isGitHubUrl('/tmp/bare')).toBe(false);
  });
});

describe('opening a pull request', () => {
  /** A fake `gh` that writes its arguments down and opens nothing. */
  function fakeGh(): { env: NodeJS.ProcessEnv; log: string } {
    const bin = scratch('harbor-git-bin-');
    const log = join(bin, 'calls.txt');
    const script = join(bin, 'gh');
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\npwd >> '${log}'\n`);
    chmodSync(script, 0o755);
    return { env: { ...ENV, PATH: `${bin}:${ENV['PATH'] ?? ''}` }, log };
  }

  /** A repo whose origin names GitHub, with the upstream set by hand: nothing ever reaches the network. */
  function githubRepo(): string {
    const repo = scratch();
    git(repo, 'init', '-q', '-b', 'main');
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'a');
    git(repo, 'checkout', '-q', '-b', 'feat/cart');
    git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/shop.git');
    git(repo, 'update-ref', 'refs/remotes/origin/feat/cart', 'HEAD');
    git(repo, 'config', 'branch.feat/cart.remote', 'origin');
    git(repo, 'config', 'branch.feat/cart.merge', 'refs/heads/feat/cart');
    return repo;
  }

  it('offers it only with gh on the PATH and a GitHub remote', async () => {
    const repo = githubRepo();
    expect(repoState(await readGitStatus(repo, ENV)).pullRequest).toBe(false);
    const { env } = fakeGh();
    expect(repoState(await readGitStatus(repo, env)).pullRequest).toBe(true);

    const local = repoWithRemote();
    expect(repoState(await readGitStatus(local.repo, env)).pullRequest).toBe(false);
    expect(await openPullRequest({ cwd: local.repo }, env)).toMatchObject({ ok: false });
  });

  it('runs gh pr create --web for the pushed branch, in the repo', async () => {
    const repo = githubRepo();
    const { env, log } = fakeGh();
    expect(await openPullRequest({ cwd: repo }, env)).toEqual({ ok: true });
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['pr', 'create', '--web', '--head', 'feat/cart', repo]);
  });

  it('says gh is missing in plain words', async () => {
    const repo = githubRepo();
    expect(await openPullRequest({ cwd: repo }, ENV)).toMatchObject({ ok: false, error: expect.stringContaining('(gh) is not on the PATH') });
  });
});
