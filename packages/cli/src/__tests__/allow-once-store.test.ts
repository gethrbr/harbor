import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Refusal {
  readonly code: string;
  readonly ruleId: string;
  readonly at?: string;
}

interface Grant {
  readonly code: string;
  readonly reason: string;
}

interface AllowOnceModule {
  readonly ALLOW_ONCE_TTL_MS: number;
  readonly REFUSAL_TTL_MS: number;
  readonly REFUSALS_PATH: string;
  readonly ALLOW_ONCE_PATH: string;
  refusalCode(ruleId: string, fingerprint: string): string;
  normalizeCode(raw: unknown): string;
  noteRefusal(entry: Refusal, now?: number): void;
  findRefusal(code: string, now?: number): Refusal | null;
  grantAllowOnce(refusal: Refusal, reason: string, now?: number): Grant;
  liveGrants(now?: number): Map<string, Grant>;
  takeGrants(codes: readonly string[], now?: number): boolean;
  personOnlyVerb(calls: ReadonlyArray<{ program: string; argv: readonly string[] }>): string | null;
}

const T0 = Date.parse('2026-10-05T10:00:00.000Z');

let home: string;
let store: AllowOnceModule;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-allow-once-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.resetModules();
  // @ts-expect-error - a plain `.mjs` with no types; the interface above is its shape.
  store = (await import('../../hooks/_allow-once.mjs')) as AllowOnceModule;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/** A live lock on `target`, as another hook mid-write would hold it. Returns its path. */
async function holdLock(target: string): Promise<string> {
  // @ts-expect-error - a plain `.mjs` with no types; the same instance the store imported.
  const shared = (await import('../../hooks/_shared.mjs')) as { lockPathFor(path: string): string };
  const lock = shared.lockPathFor(target);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
  return lock;
}

describe('the code', () => {
  it('is six characters of Crockford base32, and the same for the same rule and call', () => {
    const code = store.refusalCode('git-reset-hard', 'git reset --hard HEAD~1');
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
    expect(store.refusalCode('git-reset-hard', 'git reset --hard HEAD~1')).toBe(code);
    expect(store.refusalCode('git-reset-hard', 'git reset --hard origin/main')).not.toBe(code);
    expect(store.refusalCode('git-push-force', 'git reset --hard HEAD~1')).not.toBe(code);
  });

  it.each([
    ['k7q2xm', 'K7Q2XM'],
    [' K7Q-2XM ', 'K7Q2XM'],
    ['O0I1L1', '001111'],
    ['', ''],
  ])('reads %j as a person typed it, as %j', (typed, code) => {
    expect(store.normalizeCode(typed)).toBe(code);
  });

  it('reads anything but a string as no code', () => {
    expect(store.normalizeCode(undefined)).toBe('');
    expect(store.normalizeCode(42)).toBe('');
  });
});

describe('refusals.json', () => {
  it('finds a refusal by the code a person retyped, for a day and no longer', () => {
    store.noteRefusal({ code: 'K7Q20M', ruleId: 'git-reset-hard' }, T0);
    expect(store.findRefusal('k7q2om', T0 + 60_000)?.ruleId).toBe('git-reset-hard');
    expect(store.findRefusal('K7Q20M', T0 + store.REFUSAL_TTL_MS + 1)).toBeNull();
    expect(store.findRefusal('', T0)).toBeNull();
  });

  it('keeps one entry per code, the latest', () => {
    store.noteRefusal({ code: 'AAAAAA', ruleId: 'first' }, T0);
    store.noteRefusal({ code: 'AAAAAA', ruleId: 'second' }, T0 + 1_000);
    const { entries } = JSON.parse(readFileSync(store.REFUSALS_PATH, 'utf8')) as { entries: Refusal[] };
    expect(entries.map((e) => e.ruleId)).toEqual(['second']);
  });

  it('keeps the last fifty, so a session refused in a loop cannot grow it forever', () => {
    for (let i = 0; i < 60; i += 1) {
      store.noteRefusal({ code: `C${String(i).padStart(5, '0')}`, ruleId: `r${i}` }, T0 + i);
    }
    const { entries } = JSON.parse(readFileSync(store.REFUSALS_PATH, 'utf8')) as { entries: Refusal[] };
    expect(entries).toHaveLength(50);
    expect(entries[0]?.ruleId).toBe('r10');
    expect(entries.at(-1)?.ruleId).toBe('r59');
  });

  it('drops expired refusals when it writes the next one', () => {
    store.noteRefusal({ code: 'OLD000', ruleId: 'old' }, T0);
    store.noteRefusal({ code: 'NEW000', ruleId: 'new' }, T0 + store.REFUSAL_TTL_MS + 1);
    const { entries } = JSON.parse(readFileSync(store.REFUSALS_PATH, 'utf8')) as { entries: Refusal[] };
    expect(entries.map((e) => e.ruleId)).toEqual(['new']);
  });

  it('keeps every refusal written by hooks running at the same moment', async () => {
    const module = fileURLToPath(new URL('../../hooks/_allow-once.mjs', import.meta.url));
    const writers = Array.from({ length: 8 }, (_, i) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `const m = await import(${JSON.stringify(module)}); m.noteRefusal({ code: 'P${i}0000', ruleId: 'r${i}' });`,
          ],
          { env: { PATH: process.env.PATH ?? '', HOME: home, HARBOR_HOME: home }, stdio: 'ignore' }
        );
        child.on('exit', resolve);
      })
    );
    expect(await Promise.all(writers)).toEqual(Array(8).fill(0));
    const { entries } = JSON.parse(readFileSync(store.REFUSALS_PATH, 'utf8')) as { entries: Refusal[] };
    expect(entries.map((e) => e.ruleId).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `r${i}`));
  });

  it('writes a file only its owner can read', () => {
    store.noteRefusal({ code: 'AAAAAA', ruleId: 'r' }, T0);
    expect(statSync(store.REFUSALS_PATH).mode & 0o777).toBe(0o600);
  });
});

describe('allow-once.json', () => {
  const refusal = { code: 'K7Q2XM', ruleId: 'git-reset-hard' };

  it('waits ten minutes for its call, and no longer', () => {
    store.grantAllowOnce(refusal, 'scratch', T0);
    expect(store.liveGrants(T0 + store.ALLOW_ONCE_TTL_MS - 1).get('K7Q2XM')?.reason).toBe('scratch');
    expect(store.liveGrants(T0 + store.ALLOW_ONCE_TTL_MS + 1).size).toBe(0);
  });

  it('replaces an earlier grant for the same code, so typing it twice lets one call through', () => {
    store.grantAllowOnce(refusal, 'first', T0);
    store.grantAllowOnce(refusal, 'second', T0 + 1_000);
    const live = store.liveGrants(T0 + 2_000);
    expect(live.size).toBe(1);
    expect(live.get('K7Q2XM')?.reason).toBe('second');
  });

  it('spends exactly the grants it is given', () => {
    store.grantAllowOnce(refusal, 'one', T0);
    store.grantAllowOnce({ code: 'P0P0P0', ruleId: 'other' }, 'two', T0);
    expect(store.takeGrants(['K7Q2XM'], T0 + 1_000)).toBe(true);
    expect([...store.liveGrants(T0 + 1_000).keys()]).toEqual(['P0P0P0']);
  });

  it('lets one of two hooks that both saw the grant spend it, and refuses the other', () => {
    store.grantAllowOnce(refusal, 'one', T0);
    const seenByBoth = store.liveGrants(T0 + 1_000);
    expect(seenByBoth.has('K7Q2XM')).toBe(true);
    expect(store.takeGrants(['K7Q2XM'], T0 + 1_000)).toBe(true);
    expect(store.takeGrants(['K7Q2XM'], T0 + 1_000)).toBe(false);
  });

  it('fails closed while another process holds the list, and spends nothing', async () => {
    store.grantAllowOnce(refusal, 'one', T0);
    const held = await holdLock(store.ALLOW_ONCE_PATH);
    expect(store.takeGrants(['K7Q2XM'], T0 + 1_000)).toBe(false);
    rmSync(held, { force: true });
    expect(store.liveGrants(T0 + 1_000).has('K7Q2XM')).toBe(true);
    expect(store.takeGrants(['K7Q2XM'], T0 + 1_000)).toBe(true);
  });

  it('says so, rather than reporting a grant, when the list stays held', async () => {
    await holdLock(store.ALLOW_ONCE_PATH);
    expect(() => store.grantAllowOnce(refusal, 'one', T0)).toThrow(/allow-once list/);
    expect(store.liveGrants(T0).size).toBe(0);
  });

  it('reads a missing or broken file as no grants', () => {
    expect(store.liveGrants(T0).size).toBe(0);
    writeFileSync(store.ALLOW_ONCE_PATH, '{not json');
    expect(store.liveGrants(T0).size).toBe(0);
  });
});

describe('the verbs only a person types', () => {
  const call = (program: string, ...argv: string[]) => [{ program, argv }];

  it.each([
    [call('harbor', 'allow-once', 'K7Q2XM', '--because', 'x'), 'allow-once'],
    [call('harbor', 'dispute', 'K7Q2XM', 'wrong'), 'dispute'],
    [call('harborloop', 'allow-once', 'K7Q2XM'), 'allow-once'],
    [call('harborloop-teams', 'allow-once', 'K7Q2XM'), 'allow-once'],
    [call('harborloop@0.5.21', 'dispute', 'K7Q2XM', 'wrong'), 'dispute'],
    [call('/usr/local/bin/harbor', '--json', 'dispute', 'K7Q2XM', 'wrong'), 'dispute'],
    // A value flag before the verb is something the CLI parser accepts.
    [call('harbor', '--cwd', '/repo', 'allow-once', 'K7Q2XM', '--because', 'x'), 'allow-once'],
    // #30 + #32: every verb that switches Harbor off on this machine.
    [call('harbor', 'off'), 'off'],
    [call('harbor', 'off', '--global'), 'off'],
    [call('harbor', 'on', '--global'), 'on'],
    [call('harbor', 'uninstall'), 'uninstall'],
    // `--project` takes `check` as its value, so the CLI runs `off`.
    [call('harbor', '--project', 'check', 'off'), 'off'],
    [call('harbor', '--cwd=/repo', 'off', '--capture'), 'off'],
    // #98: moving a repo's Space, and signing this machine in or out.
    [call('harbor', 'bind', '--project', 'Sandbox'), 'bind'],
    [call('harbor', 'bind', 'Sandbox'), 'bind'],
    [call('harborloop', 'logout'), 'logout'],
    [call('harbor', 'login', '--workspace', 'ws_2'), 'login'],
    // The CLI started by its file: past a runner's flags and their values, or sourced.
    [call('bash', '-x', 'harbor.sh', 'logout'), 'logout'],
    [call('.', 'harbor.sh', 'off'), 'off'],
    [call('node', '-r', 'tsx/cjs', '/x/node_modules/harborloop/bin/harbor.mjs', 'uninstall'), 'uninstall'],
    [call('node', 'harborloop/dist/index.js', 'bind', 'Sandbox'), 'bind'],
    // The local sign-in sends the install secret to the server it names.
    [call('harbor', 'init', '--local'), 'init --local'],
    [call('harbor', 'init', '--server', 'http://localhost:9999'), 'init --local'],
    [call('harborloop', 'init', '--server=http://127.0.0.1:4100'), 'init --local'],
    [call('harbor', 'login', '--local'), 'login'],
    // `harbor local` runs `init --local` itself, and installs the server it is given.
    [call('harbor', 'local'), 'local'],
    [call('harborloop', 'local', '--server-package', '/tmp/x.tgz'), 'local'],
    [call('harbor', 'local', 'stop'), 'local'],
    // Approving what agents learned, and changing what they get, is the person's.
    [call('harbor', 'review', 'approve', '--all'), 'review'],
    [call('harbor', 'review', '--list'), 'review'],
    [call('harbor', 'rules', 'rm', 'abc123'), 'rules'],
    [call('harbor', '--space', 'Shop', 'rules', 'add', 'x'), 'rules'],
    [call('harborloop', 'spaces', 'rm', 'Shop', '--yes'), 'spaces'],
    // An agent must not switch off the guardrail that stopped it, or touch the rest.
    [call('harbor', 'guardrails', 'mode', 'ffff11', 'observe'), 'guardrails'],
    [call('harbor', 'guardrails', 'rm', 'ffff11', '--yes'), 'guardrails'],
    [call('harbor', 'howtos', 'revert', 'hhhh11', '2'), 'howtos'],
    [call('harbor', 'handoffs', 'withdraw', 'aaaa11'), 'handoffs'],
    [call('harbor', 'home', '--days', '7'), 'home'],
    [call('harbor', 'settings', 'capture', 'auto'), 'settings'],
    // Writing the agents' own rules files, notes, skills and settings, or undoing it.
    [call('harbor', 'instructions', 'rm', 'abc123', '--yes'), 'instructions'],
    [call('harbor', 'memory', 'edit', 'abc123', '--file', 'x.md'), 'memory'],
    [call('harbor', 'skills', 'off', 'cook', '--agent', 'codex'), 'skills'],
    [call('harbor', 'needs', 'fix', 'a7ce07', 'keep-one', '--yes'), 'needs'],
    [call('harbor', 'history', 'undo', '--last'), 'history'],
    // The page names are second names for the same commands: the guard reads them so.
    [call('harbor', 'fix', 'a7ce07', 'keep-one', '--yes'), 'needs'],
    [call('harbor', 'blocked', 'mode', 'ffff11', 'observe'), 'guardrails'],
    [call('harbor', 'changes', 'undo', '--last'), 'history'],
    // Putting a file back as it was is the person's.
    [call('harbor', 'restore', '--file', '/Users/me/code/app/CLAUDE.md'), 'restore'],
    [call('harbor', 'restore', '--list'), 'restore'],
    [call('harbor', 'plugins', 'off', 'posthog@claude-plugins-official', '--yes'), 'plugins'],
    // Taking a project out of Harbor, or bringing it back, is the person's; so is the list.
    [call('harbor', 'projects', 'hide', 'stocks', '--yes'), 'projects'],
    [call('harbor', 'projects', 'show', '/Users/me/code/stocks'), 'projects'],
    [call('harbor', 'projects', '--json'), 'projects'],
    // `--help=1` runs the verb in the CLI, so it is no help exemption here either.
    [call('harbor', 'review', 'approve', '--all', '--help=1'), 'review'],
    [call('harbor', 'off', '--help=yes'), 'off'],
    [call('harbor', 'review', 'approve', '--all', '--help', '--help=1'), 'review'],
    [call('harbor', 'rules', 'rm', 'abc123', '-h', '--h=0'), 'rules'],
  ])('finds the verb in %j', (calls, verb) => {
    expect(store.personOnlyVerb(calls)).toBe(verb);
  });

  it.each([
    [call('harbor', 'doctor')],
    [call('harbor', 'check', 'harbor allow-once K7Q2XM')],
    [call('harbor', 'check', '--', 'harbor', 'allow-once', 'K7Q2XM')],
    [call('echo', 'allow-once')],
    [call('git', 'dispute')],
    // #30 + #32: the verb is the CLI's verb, not any word that looks like one.
    [call('harbor', 'check', 'npm', 'uninstall', 'lodash')],
    [call('harbor', 'check', '--', 'harbor', 'off', '--global')],
    [call('harbor', 'off', '--help')],
    [call('npm', 'uninstall', 'harborloop')],
    [call('harbor', 'bind', '--help')],
    [call('harbor', 'check', '--', 'harbor', 'logout')],
    // Code on the line runs no file, and a bare `dist/index.js` is anybody's package.
    [call('node', '-e', 'run()', 'harbor.mjs', 'off')],
    [call('node', 'dist/index.js', 'logout')],
    // The cloud init stays the agent's to run (AGENT_SETUP_PROMPT).
    [call('harbor', 'init')],
    [call('harbor', 'init', '--no-codex')],
    [call('harbor', 'init', '--local', '--help')],
  ])('leaves %j alone', (calls) => {
    expect(store.personOnlyVerb(calls)).toBeNull();
  });
});
