// Which bound repo a name means, for `harbor spaces move` and `unbind`.

import { describe, expect, it } from 'vitest';

import type { RepoBinding } from '../api.js';
import { OUTSIDE_REPOS_ORIGIN } from '../origin.js';
import { findSpaceRepo, spaceRepos, type SpaceRepo } from '../space-repos.js';

const binding = (id: string, originUrl: string, extra: Partial<RepoBinding> = {}): RepoBinding => ({
  id,
  originUrl,
  displayName: null,
  spaceId: null,
  spaceName: null,
  ...extra,
});

const REPOS: SpaceRepo[] = spaceRepos(
  [
    binding('b1', 'https://github.com/acme/shop-api'),
    binding('b2', 'https://github.com/acme/web', { displayName: 'Storefront' }),
    binding('b3', 'https://gitlab.com/other/web'),
    binding('b4', OUTSIDE_REPOS_ORIGIN),
  ],
  [{ originUrl: 'https://github.com/acme/shop-api', path: '/code/shop', addedAt: '2026-12-01T00:00:00.000Z' }]
);

const noRepo = (): string => '';

describe('spaceRepos', () => {
  it('names each repo by its folder, then its app name, then its remote, and leaves out work outside a repo', () => {
    expect(REPOS.map((r) => [r.name, r.path])).toEqual([
      ['shop', '/code/shop'],
      ['Storefront', null],
      ['web', null],
    ]);
  });
});

describe('findSpaceRepo', () => {
  it('finds a repo by folder name, app name, remote or the remote\'s last part', () => {
    expect(findSpaceRepo(REPOS, 'shop', '/', noRepo).bindingId).toBe('b1');
    expect(findSpaceRepo(REPOS, 'storefront', '/', noRepo).bindingId).toBe('b2');
    expect(findSpaceRepo(REPOS, 'shop-api', '/', noRepo).bindingId).toBe('b1');
    expect(findSpaceRepo(REPOS, 'git@github.com:acme/shop-api.git', '/', noRepo).bindingId).toBe('b1');
  });

  it('finds the repo a folder is in, by path or by its remote', () => {
    expect(findSpaceRepo(REPOS, '.', '/code/shop', noRepo).bindingId).toBe('b1');
    expect(findSpaceRepo(REPOS, '/elsewhere/clone', '/', () => 'https://gitlab.com/other/web').bindingId).toBe('b3');
  });

  it('asks for the folder when a name means two repos', () => {
    expect(() => findSpaceRepo(REPOS, 'web', '/', noRepo)).toThrow('More than one repo is called "web"');
  });

  it('says what to do with a folder that is not bound, or not a repo', () => {
    expect(() => findSpaceRepo(REPOS, '/tmp/x', '/', () => 'https://github.com/acme/new')).toThrow(
      'x is not bound to Harbor yet. Turn Harbor on there first: run harbor bind in it.'
    );
    expect(() => findSpaceRepo(REPOS, '/tmp/x', '/', noRepo)).toThrow('/tmp/x is not a git repo');
    expect(() => findSpaceRepo(REPOS, ' ', '/', noRepo)).toThrow('Name the repo');
  });
});
