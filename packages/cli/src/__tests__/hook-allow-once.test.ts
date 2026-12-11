// The code on a refusal and what a person can do with it (`hooks/_allow-once.mjs`), imported
// in process from the source file. `allow-once-store.test.ts` runs the full verb table against
// the shipped copy; this checks the store's own edges and the CLI-reading branches. Each test
// gets its own HARBOR_HOME and a fresh module, because the paths are fixed at import.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Store = typeof import('../hooks/_allow-once.mjs');

const T0 = Date.parse('2026-10-05T10:00:00.000Z');
const refusal = { code: 'K7Q2XM', ruleId: 'git-push-force' };

let home: string;
let store: Store;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-allow-once-unit-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  store = await import('../hooks/_allow-once.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/**
 * A live lock on `target`, as another hook mid-write would hold it: the same path
 * `lockPathFor` in `hooks/_lock.mjs` gives, owned by pid 1, which is always alive.
 */
function holdLock(target: string): string {
  const lock = join(home, 'locks', `${createHash('sha256').update(target).digest('hex').slice(0, 16)}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
  return lock;
}

describe('the code', () => {
  it('is six characters from an alphabet with no look-alikes, fixed per rule and call', () => {
    const code = store.refusalCode('rule', 'git push --force');
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
    expect(store.refusalCode('rule', 'git push --force')).toBe(code);
    expect(store.refusalCode('rule', 'git push -f')).not.toBe(code);
    expect(store.refusalCode('other', 'git push --force')).not.toBe(code);
  });

  it('reads a retyped code the way it was meant', () => {
    expect(store.normalizeCode(' k7q-2xm ')).toBe('K7Q2XM');
    expect(store.normalizeCode('OIL')).toBe('011');
    expect(store.normalizeCode(42)).toBe('');
  });
});

describe('refusals', () => {
  it('finds a noted refusal by its code for a day', () => {
    store.noteRefusal({ ...refusal, command: 'git push -f' }, T0);
    expect(store.findRefusal('k7q2xm', T0 + 1000)).toMatchObject({ ...refusal, command: 'git push -f' });
    expect(store.findRefusal('K7Q2XM', T0 + store.REFUSAL_TTL_MS + 1)).toBeNull();
    expect(store.findRefusal('', T0)).toBeNull();
    expect(store.findRefusal('ZZZZZZ', T0)).toBeNull();
  });

  it('keeps one entry per code and drops broken ones on the next write', () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(store.REFUSALS_PATH, JSON.stringify({ entries: [null, { code: 5 }, { code: 'OLD', at: 'never' }] }));
    store.noteRefusal(refusal, T0);
    store.noteRefusal({ ...refusal, ruleId: 'second' }, T0 + 1);
    const entries = (JSON.parse(readFileSync(store.REFUSALS_PATH, 'utf8')) as { entries: Array<{ ruleId: string }> }).entries;
    expect(entries.map((entry) => entry.ruleId)).toEqual(['second']);
  });

  it('notes nothing, and does not throw, while another hook holds the list', () => {
    holdLock(store.REFUSALS_PATH);
    expect(() => store.noteRefusal(refusal, T0)).not.toThrow();
    expect(store.findRefusal('K7Q2XM', T0)).toBeNull();
  });
});

describe('grants', () => {
  it('waits ten minutes, and a second grant for the code replaces the first', () => {
    const first = store.grantAllowOnce(refusal, 'one', T0);
    expect(first).toEqual({
      code: 'K7Q2XM',
      ruleId: 'git-push-force',
      reason: 'one',
      at: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + store.ALLOW_ONCE_TTL_MS).toISOString(),
    });
    store.grantAllowOnce(refusal, 'two', T0 + 1);
    expect([...store.liveGrants(T0 + 2).values()].map((grant) => grant.reason)).toEqual(['two']);
    expect(store.liveGrants(T0 + store.ALLOW_ONCE_TTL_MS + 2).size).toBe(0);
  });

  it('spends every code it is given, or none when one is missing', () => {
    store.grantAllowOnce(refusal, 'a', T0);
    store.grantAllowOnce({ code: 'AAAAAA', ruleId: 'r' }, 'b', T0);
    expect(store.takeGrants(['K7Q2XM', 'MISSING'], T0)).toBe(false);
    expect(store.liveGrants(T0).size).toBe(2);
    expect(store.takeGrants(['K7Q2XM'], T0)).toBe(true);
    expect([...store.liveGrants(T0).keys()]).toEqual(['AAAAAA']);
    expect(store.takeGrants(['K7Q2XM'], T0)).toBe(false);
  });

  it('refuses to spend, and refuses to grant, while the list is held', () => {
    store.grantAllowOnce(refusal, 'one', T0);
    const lock = holdLock(store.ALLOW_ONCE_PATH);
    expect(store.takeGrants(['K7Q2XM'], T0)).toBe(false);
    expect(() => store.grantAllowOnce(refusal, 'again', T0)).toThrow(/allow-once list/);
    rmSync(lock);
    expect(store.takeGrants(['K7Q2XM'], T0)).toBe(true);
  });

  it('reads a broken list as no grants', () => {
    writeFileSync(store.ALLOW_ONCE_PATH, '{oops');
    expect(store.liveGrants(T0).size).toBe(0);
  });
});

describe('cliCall', () => {
  it('finds the verb past flags and value flags, last value winning', () => {
    const { verb, flags } = store.cliCall(['--cwd', '/repo', '--json', '-v', 'review', '--space=a=b', 'approve']);
    expect(verb).toBe('review');
    expect([...flags].sort()).toEqual(['cwd', 'json', 'space', 'v']);
  });

  it('stops at -- only after check, and counts help only when it is bare', () => {
    expect(store.cliCall(['check', '--', 'off']).verb).toBe('check');
    expect(store.cliCall(['--', 'off']).verb).toBe('off');
    expect(store.cliCall(['off', '--help']).flags.has('help')).toBe(true);
    expect(store.cliCall(['off', '--help=1']).flags.has('help')).toBe(false);
    expect(store.cliCall('not a list')).toEqual({ verb: null, flags: new Set() });
  });

  it('does not take a flag-shaped word as a value', () => {
    const { verb, flags } = store.cliCall(['--project', '--json', 'off']);
    expect(verb).toBe('off');
    expect(flags.has('json')).toBe(true);
  });
});

describe('personOnlyVerb', () => {
  const call = (program: string, ...argv: string[]): Array<{ program: string; argv: string[] }> => [{ program, argv }];

  it.each([
    [call('harbor', 'off'), 'off'],
    [call('harbor.exe', 'logout'), 'logout'],
    [call('harborloop@1.2.3', 'blocked', 'mode', 'x'), 'guardrails'],
    [[{ program: 'harbor-runtime', rawProgram: '/h/.harbor/bin/.harbor-runtime', argv: ['uninstall'] }], 'uninstall'],
    [call('bash', '-o', 'pipefail', '/p/harbor.sh', 'off'), 'off'],
    [call('bun', '/x/harborloop-teams/dist/index.js', 'rules', 'rm', 'a'), 'rules'],
    [call('harbor', 'init', '--server', 'http://127.0.0.1:9'), 'init --local'],
  ])('finds the verb in %j', (calls, verb) => {
    expect(store.personOnlyVerb(calls)).toBe(verb);
  });

  it.each([
    [call('harbor', 'init')],
    [call('harbor', 'off', '-h')],
    [call('node', '--eval', 'x', 'harbor.mjs', 'off')],
    [call('node', 'build.js', 'off')],
    [call('sh')],
    [call('git', 'push')],
    [[null]],
  ])('leaves %j alone', (calls) => {
    expect(store.personOnlyVerb(calls)).toBeNull();
  });

  it('reads anything but a list as no calls', () => {
    expect(store.personOnlyVerb('harbor off')).toBeNull();
  });
});
