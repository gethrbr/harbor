// Where a session is (`hooks/_origin.mjs`): the repo's normalised origin, its git root, the
// origin Harbor Guard judges a folder by, and whether a path is inside the repo. Imported in
// process from the hook source, against real git repos in temporary folders.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LOCAL_REPO_HOST,
  OUTSIDE_REPOS_ORIGIN,
  gitOrigin,
  gitRoot,
  guardOrigin,
  isHomeFolder,
  isPathInside,
  isPathInsideRepo,
  localRepoKey,
  normalizeOriginUrl,
  placeOf,
  realpathBestEffort,
  repoRelativePath,
  sessionOrigin,
} from '../hooks/_origin.mjs';

let dir: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
  }).trim();

/** A git repo with one commit, optionally with an origin remote. */
function makeRepo(name: string, origin?: string): string {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', 'a.txt');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'first');
  if (origin !== undefined) git(repo, 'remote', 'add', 'origin', origin);
  return repo;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-origin-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(homedir(), '.harbor'), { recursive: true, force: true });
});

describe('normalizeOriginUrl', () => {
  it.each([
    ['git@github.com:Acme/App.git', 'https://github.com/acme/app'],
    ['ssh://git@gitlab.example.com:2222/Group/App.git', 'https://gitlab.example.com/group/app'],
    ['https://user:pw@www.GitHub.com/org/app.git/', 'https://github.com/org/app'],
    ['github.com/org/app', 'https://github.com/org/app'],
    ['  https://github.com/org/app  ', 'https://github.com/org/app'],
    ['', ''],
  ])('%s becomes %s', (raw, expected) => {
    expect(normalizeOriginUrl(raw)).toBe(expected);
  });

  it('reads null and undefined as nothing', () => {
    expect(normalizeOriginUrl(null)).toBe('');
    expect(normalizeOriginUrl(undefined)).toBe('');
  });

  it('applies the same rules to a url that does not parse', () => {
    expect(normalizeOriginUrl('https://bad host/Org/App.git/')).toBe('https://bad host/org/app');
  });
});

describe('git facts', () => {
  it("reads a repo's origin, root and first commit", () => {
    const repo = makeRepo('app', 'git@github.com:acme/app.git');
    mkdirSync(join(repo, 'sub'));
    expect(gitOrigin(join(repo, 'sub'))).toBe('git@github.com:acme/app.git');
    expect(gitRoot(join(repo, 'sub'))).toBe(repo);
    const first = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
    expect(localRepoKey(repo)).toBe(`https://${LOCAL_REPO_HOST}/${first}`);
  });

  it('answers null or empty outside a repo, and before a first commit', () => {
    expect(gitOrigin(dir)).toBeNull();
    expect(gitRoot(join(dir, 'missing'))).toBeNull();
    expect(localRepoKey(dir)).toBe('');
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    git(empty, 'init', '-q');
    expect(localRepoKey(empty)).toBe('');
    expect(gitOrigin(empty)).toBeNull();
  });
});

describe('sessionOrigin and guardOrigin', () => {
  it("keys a repo with a remote on that remote, bound or not", () => {
    const repo = makeRepo('app', 'https://github.com/Acme/App.git');
    expect(sessionOrigin(repo, new Set([OUTSIDE_REPOS_ORIGIN]))).toBe('https://github.com/acme/app');
  });

  it('keys a bound repo with no remote on its first commit', () => {
    const repo = makeRepo('local');
    const key = localRepoKey(repo);
    expect(sessionOrigin(repo, new Set([key]))).toBe(key);
    expect(sessionOrigin(repo, new Set())).toBe('');
    expect(sessionOrigin(repo, new Set([OUTSIDE_REPOS_ORIGIN]))).toBe(OUTSIDE_REPOS_ORIGIN);
  });

  it('sends a plain folder to the outside-repos key only when it is allowed, never the home folder', () => {
    expect(sessionOrigin(dir, new Set([OUTSIDE_REPOS_ORIGIN]))).toBe(OUTSIDE_REPOS_ORIGIN);
    expect(sessionOrigin(dir)).toBe('');
    vi.stubEnv('HOME', dir);
    expect(sessionOrigin(dir, new Set([OUTSIDE_REPOS_ORIGIN]))).toBe('');
  });

  it('judges a filed checkout by its registry row, the longest path winning', () => {
    const repo = makeRepo('app', 'https://github.com/acme/moved');
    mkdirSync(join(repo, 'inner'));
    mkdirSync(join(homedir(), '.harbor'), { recursive: true });
    writeFileSync(
      join(homedir(), '.harbor', 'repos.json'),
      JSON.stringify({
        repos: [
          { originUrl: 'https://github.com/acme/outer', path: dir },
          { originUrl: 'https://github.com/acme/filed', path: `${repo}/` },
          { originUrl: 'https://github.com/acme/stranger', path: join(dir, 'app-other') },
          null,
          { originUrl: 3, path: repo },
          { originUrl: 'x', path: '' },
        ],
      }),
    );
    const known = new Set(['https://github.com/acme/filed', 'https://github.com/acme/outer']);
    expect(guardOrigin(join(repo, 'inner'), known)).toBe('https://github.com/acme/filed');
    expect(guardOrigin(join(dir, 'loose'), known)).toBe('https://github.com/acme/outer');
    // The longest row decides even when Harbor no longer knows its origin: then the live one.
    expect(guardOrigin(join(dir, 'app-other'), known)).toBe('');
    // A filed origin Harbor no longer knows falls back to the live remote.
    expect(guardOrigin(repo, new Set(['https://github.com/acme/outer']))).toBe('https://github.com/acme/moved');
    expect(guardOrigin(repo)).toBe('https://github.com/acme/moved');
  });

  it('files a root-path row as holding everything, and ignores a registry with no rows', () => {
    mkdirSync(join(homedir(), '.harbor'), { recursive: true });
    const registry = join(homedir(), '.harbor', 'repos.json');
    writeFileSync(registry, JSON.stringify({ repos: [{ originUrl: 'https://github.com/acme/root', path: '/' }] }));
    expect(guardOrigin(dir, new Set(['https://github.com/acme/root']))).toBe('https://github.com/acme/root');
    writeFileSync(registry, JSON.stringify({ repos: 'none' }));
    expect(guardOrigin(dir, new Set(['https://github.com/acme/root']))).toBe('');
  });
});

describe('isHomeFolder and placeOf', () => {
  it('is the home folder itself only, read at call time', () => {
    vi.stubEnv('HOME', dir);
    expect(isHomeFolder(dir)).toBe(true);
    expect(isHomeFolder(`${dir}/`)).toBe(true);
    expect(isHomeFolder(join(dir, 'projects'))).toBe(false);
    expect(isHomeFolder('')).toBe(false);
    expect(isHomeFolder(undefined)).toBe(false);
  });

  it('names a place without printing the reserved key', () => {
    expect(placeOf(OUTSIDE_REPOS_ORIGIN)).toBe('in folders outside a repo');
    expect(placeOf('https://github.com/a/b')).toBe('in this repo');
    expect(placeOf('https://github.com/a/b', 'on')).toBe('on this repo');
  });
});

describe('paths inside a repo', () => {
  it('resolves a path that does not exist through its deepest real ancestor', () => {
    symlinkSync(dir, join(dir, 'link'));
    expect(realpathBestEffort(join(dir, 'link', 'gone', 'file.ts'))).toBe(join(dir, 'gone', 'file.ts'));
    expect(realpathBestEffort(dir)).toBe(dir);
  });

  it('tells inside from outside, through symlinks and relative paths', () => {
    symlinkSync(dir, join(dir, 'alias'));
    const root = join(dir, 'repo');
    mkdirSync(root);
    expect(isPathInside('src/a.ts', root, root)).toBe(true);
    expect(isPathInside(join(dir, 'alias', 'repo', 'b.ts'), root)).toBe(true);
    expect(isPathInside(root, root)).toBe(true);
    expect(isPathInside(join(dir, 'repo-other', 'x'), root)).toBe(false);
    expect(isPathInside('../x', root, root)).toBe(false);
    expect(isPathInside(' ', root)).toBe(false);
    expect(isPathInside('a', '')).toBe(false);
    expect(isPathInside(1, root)).toBe(false);
  });

  it('places a path in any worktree of the repo', () => {
    const repo = makeRepo('main', 'https://github.com/acme/app');
    const tree = join(dir, 'tree');
    git(repo, 'worktree', 'add', '-q', tree);
    expect(repoRelativePath(join(repo, 'src', 'a.ts'), repo)).toBe(join('src', 'a.ts'));
    expect(repoRelativePath(repo, repo)).toBe('');
    expect(repoRelativePath(join(tree, 'b.ts'), repo)).toBe('b.ts');
    expect(isPathInsideRepo(join(tree, 'b.ts'), repo)).toBe(true);
    expect(repoRelativePath(join(dir, 'elsewhere', 'c.ts'), repo)).toBeNull();
    expect(isPathInsideRepo(join(dir, 'elsewhere'), repo)).toBe(false);
  });

  it('answers null outside a repo and for blank input', () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    expect(repoRelativePath(join(dir, 'x'), plain)).toBeNull();
    expect(repoRelativePath('', plain)).toBeNull();
    expect(repoRelativePath('a', ' ')).toBeNull();
    expect(repoRelativePath(null, plain)).toBeNull();
  });
});
