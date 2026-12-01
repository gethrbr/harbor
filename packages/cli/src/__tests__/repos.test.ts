import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ReposModule = typeof import('../repos.js');

let home: string;
let repos: ReposModule;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-repos-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  repos = await import('../repos.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('the repo registry', () => {
  it('round-trips a checkout', async () => {
    await repos.rememberRepo({
      originUrl: 'github.com/acme/app',
      path: '/Users/test/app',
      addedAt: '2026-08-19T10:00:00.000Z',
    });
    expect(await repos.readRepoRegistry()).toEqual([
      {
        originUrl: 'https://github.com/acme/app',
        path: '/Users/test/app',
        addedAt: '2026-08-19T10:00:00.000Z',
      },
    ]);
  });

  it('keeps TWO checkouts of one repository', async () => {
    await repos.rememberRepo({ originUrl: 'github.com/acme/app', path: '/a', addedAt: '' });
    await repos.rememberRepo({ originUrl: 'github.com/acme/app', path: '/b', addedAt: '' });
    expect((await repos.readRepoRegistry()).map((row) => row.path).sort()).toEqual([
      '/a',
      '/b',
    ]);
  });

  it('re-adding the same path updates rather than duplicates', async () => {
    await repos.rememberRepo({ originUrl: 'github.com/acme/old', path: '/a', addedAt: '' });
    await repos.rememberRepo({ originUrl: 'github.com/acme/new', path: '/a', addedAt: '' });
    const rows = await repos.readRepoRegistry();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.originUrl).toBe('https://github.com/acme/new');
  });

  it('returns empty rather than throwing on a corrupt file', async () => {
    await writeFile(repos.repoRegistryFile(), '{ not json', 'utf8');
    expect(await repos.readRepoRegistry()).toEqual([]);
  });

  it('drops rows that are missing a path or an origin', async () => {
    await writeFile(
      repos.repoRegistryFile(),
      JSON.stringify({ version: 1, repos: [{ path: '/a' }, { originUrl: 'o' }, 7, null] }),
      'utf8'
    );
    expect(await repos.readRepoRegistry()).toEqual([]);
  });

  it('writes into ~/.harbor, the directory both surfaces share', async () => {
    expect(repos.repoRegistryFile()).toBe(join(home, 'repos.json'));
    await repos.rememberRepo({ originUrl: 'o', path: '/a', addedAt: '' });
    expect(JSON.parse(await readFile(repos.repoRegistryFile(), 'utf8')).version).toBe(1);
  });
});

describe('noteCheckout: the seam `bind` and `sync` use', () => {
  it('records the origin normalised, with the path beside it', async () => {
    await repos.noteCheckout(
      'git@github.com:acme/app.git',
      '/Users/test/app',
      new Date('2026-08-20T09:00:00.000Z')
    );
    expect(await repos.readRepoRegistry()).toEqual([
      {
        originUrl: 'https://github.com/acme/app',
        path: '/Users/test/app',
        addedAt: '2026-08-20T09:00:00.000Z',
      },
    ]);
  });

  it('never fails its caller', async () => {
    vi.stubEnv('HARBOR_HOME', join(home, 'not-a-dir', 'harbor'));
    vi.resetModules();
    await writeFile(join(home, 'not-a-dir'), 'a file where a directory would go', 'utf8');
    const isolated = await import('../repos.js');
    const entry = { originUrl: 'github.com/acme/app', path: '/Users/test/app', addedAt: '' };
    await expect(isolated.rememberRepo(entry)).rejects.toThrow();
    await expect(
      isolated.noteCheckout('github.com/acme/app', '/Users/test/app')
    ).resolves.toBeUndefined();
  });
});

describe('concurrent edits', () => {
  it('keeps every add when several land at once', async () => {
    const entries = Array.from({ length: 8 }, (_, index) => ({
      originUrl: `github.com/acme/repo-${index}`,
      path: `/Users/test/repo-${index}`,
      addedAt: '2026-08-19T10:00:00.000Z',
    }));

    await Promise.all(entries.map((entry) => repos.rememberRepo(entry)));

    const stored = await repos.readRepoRegistry();
    expect(stored).toHaveLength(entries.length);
    expect([...stored].map((entry) => entry.path).sort()).toEqual(
      entries.map((entry) => entry.path).sort()
    );
  });
});
