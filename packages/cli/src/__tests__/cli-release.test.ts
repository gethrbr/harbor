import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_PACKAGE } from '../cli-package.js';

type ReleaseModule = typeof import('../cli-release.js');

let home: string;
let release: ReleaseModule;

/** A registry that answers with `version`, and counts how often it was asked. */
function registry(version: string): { fetchImpl: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ version }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls: () => calls };
}

const dead = (async () => {
  throw new Error('ENOTFOUND registry.npmjs.org');
}) as unknown as typeof fetch;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-release-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  release = await import('../cli-release.js');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('compareVersions', () => {
  it.each([
    ['0.1.2', '0.2.0', 'older'],
    ['0.2.0', '0.1.2', 'newer'],
    ['0.2.0', '0.2.0', 'same'],
    ['0.9.0', '0.10.0', 'older'], // the one a string compare gets wrong
    ['1.0.0', '0.99.99', 'newer'],
    ['0.2', '0.2.0', 'same'], // a missing segment is zero, not a mismatch
    ['0.2.0-beta.1', '0.2.0', 'older'], // a prerelease precedes its release
    ['0.2.0', '0.2.0-beta.1', 'newer'],
    ['0.2.0-beta.1', '0.2.0-beta.2', 'older'],
  ])('%s vs %s is %s', (a, b, expected) => {
    const result = release.compareVersions(a, b);
    const actual = result < 0 ? 'older' : result > 0 ? 'newer' : 'same';
    expect(actual).toBe(expected);
  });

  it('treats an unparseable version as behind everything', () => {
    // `readCliVersion` answers `'unknown'` when it cannot find its package.json.
    // That must not sort as NEWER, which would hide every future release from a
    // machine whose install is already unusual.
    expect(release.compareVersions('unknown', '0.2.0')).toBeLessThan(0);
  });
});

describe('settleCliRelease', () => {
  const verdict = (latest: string): Record<string, unknown> => ({
    latest,
    current: '0.1.0',
    behind: true,
    command: 'harbor update',
    checkedAt: '2026-10-26T06:49:04.412Z',
  });

  it('marks the verdict current once this binary is the release it named', async () => {
    const current = await (await import('../machine.js')).readCliVersion();
    await writeFile(join(home, 'cli-release.json'), JSON.stringify(verdict(current)));

    await release.settleCliRelease();

    const stored = JSON.parse(await readFile(join(home, 'cli-release.json'), 'utf8'));
    expect(stored).toMatchObject({
      latest: current,
      current,
      behind: false,
      checkedAt: '2026-10-26T06:49:04.412Z',
    });
  });

  it('leaves a verdict that names a newer release', async () => {
    await writeFile(join(home, 'cli-release.json'), JSON.stringify(verdict('99.0.0')));

    await release.settleCliRelease();

    const stored = JSON.parse(await readFile(join(home, 'cli-release.json'), 'utf8'));
    expect(stored).toMatchObject({ latest: '99.0.0', behind: true });
  });

  it('writes nothing when there is no verdict', async () => {
    await release.settleCliRelease();
    await expect(readFile(join(home, 'cli-release.json'), 'utf8')).rejects.toThrow();
  });
});

describe('refreshCliRelease', () => {
  it('writes the verdict, not the raw version', async () => {
    const npm = registry('9.9.9');
    const check = await release.refreshCliRelease({ fetchImpl: npm.fetchImpl });

    expect(check.kind).toBe('checked');
    const stored = JSON.parse(await readFile(join(home, 'cli-release.json'), 'utf8'));
    expect(stored).toMatchObject({
      latest: '9.9.9',
      behind: true,
      command: `npx ${CLI_PACKAGE}@latest init`,
    });
    expect(typeof stored.current).toBe('string');
    expect(stored.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('is not behind its own version', async () => {
    const current = (await import('../machine.js')).readCliVersion;
    const npm = registry(await current());
    const check = await release.refreshCliRelease({ fetchImpl: npm.fetchImpl });
    expect(check.kind === 'checked' && check.release.behind).toBe(false);
  });

  it('serves the cached verdict inside the TTL without asking again', async () => {
    const npm = registry('9.9.9');
    const at = new Date('2026-08-28T10:00:00Z');
    await release.refreshCliRelease({ fetchImpl: npm.fetchImpl, now: at });
    const again = await release.refreshCliRelease({
      fetchImpl: npm.fetchImpl,
      now: new Date('2026-08-28T14:00:00Z'), // 4h later, inside the 6h TTL
    });

    expect(again.kind).toBe('cached');
    expect(npm.calls()).toBe(1);
  });

  it('asks again once the TTL is past', async () => {
    const npm = registry('9.9.9');
    await release.refreshCliRelease({
      fetchImpl: npm.fetchImpl,
      now: new Date('2026-08-28T10:00:00Z'),
    });
    await release.refreshCliRelease({
      fetchImpl: npm.fetchImpl,
      now: new Date('2026-08-28T20:00:00Z'),
    });
    expect(npm.calls()).toBe(2);
  });

  it('ignores the TTL when forced, which is what `doctor` does', async () => {
    const npm = registry('9.9.9');
    await release.refreshCliRelease({ fetchImpl: npm.fetchImpl });
    const forced = await release.refreshCliRelease({ fetchImpl: npm.fetchImpl, force: true });
    expect(forced.kind).toBe('checked');
    expect(npm.calls()).toBe(2);
  });

  it('treats a clock that jumped backwards as fresh, not as a reason to poll', async () => {
    // A `checkedAt` in the future would otherwise make `age` negative on every
    // tick, and every tick would hit the registry.
    const npm = registry('9.9.9');
    await release.refreshCliRelease({
      fetchImpl: npm.fetchImpl,
      now: new Date('2026-08-28T20:00:00Z'),
    });
    const earlier = await release.refreshCliRelease({
      fetchImpl: npm.fetchImpl,
      now: new Date('2026-08-28T10:00:00Z'),
    });
    expect(earlier.kind).toBe('cached');
    expect(npm.calls()).toBe(1);
  });

  describe('failing soft', () => {
    it('reports unreachable and writes nothing when the registry is down', async () => {
      const check = await release.refreshCliRelease({ fetchImpl: dead });
      expect(check.kind).toBe('unreachable');
      await expect(readFile(join(home, 'cli-release.json'), 'utf8')).rejects.toThrow();
    });

    it('leaves a PREVIOUS verdict alone when the registry goes down', async () => {
      const npm = registry('9.9.9');
      await release.refreshCliRelease({
        fetchImpl: npm.fetchImpl,
        now: new Date('2026-08-28T10:00:00Z'),
      });
      const later = await release.refreshCliRelease({
        fetchImpl: dead,
        now: new Date('2026-09-28T10:00:00Z'),
      });

      expect(later.kind).toBe('unreachable');
      expect((await release.readCliRelease())?.latest).toBe('9.9.9');
    });

    it.each([
      ['a 500', new Response('nope', { status: 500 })],
      ['HTML from a proxy', new Response('<html>captive portal</html>', { status: 200 })],
      ['JSON with no version', new Response('{}', { status: 200 })],
      ['a blank version', new Response('{"version":"   "}', { status: 200 })],
    ])('says unreachable on %s', async (_label, response) => {
      const fetchImpl = (async () => response.clone()) as unknown as typeof fetch;
      expect((await release.refreshCliRelease({ fetchImpl })).kind).toBe('unreachable');
    });
  });

  describe('readCliRelease', () => {
    it('is null when no daemon has ever run here', async () => {
      expect(await release.readCliRelease()).toBeNull();
    });

    it.each([
      ['truncated mid-write', '{"latest":"9.9.9",'],
      ['not an object', '"0.2.0"'],
      ['missing the fields it exists for', '{"checkedAt":"2026-08-28T10:00:00Z"}'],
    ])('is null when the file is %s', async (_label, body) => {
      await writeFile(join(home, 'cli-release.json'), body);
      expect(await release.readCliRelease()).toBeNull();
    });
  });
});
