// The prompt hook starts the local app again when it is down (`hooks/_local-start.mjs`):
// only on a machine signed in to it, only the way `harbor local` last started it,
// once per window, and never after the person stopped it.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LOCAL_START_WINDOW_MS, readLocalStart, startEnv, startLocalApp } from '../hooks/_local-start.mjs';

interface Spawned {
  readonly command: string;
  readonly args: readonly string[];
  readonly detached: boolean;
}

let dir: string;
let spawned: Spawned[];

const spawnImpl = (command: string, args: readonly string[], options: { detached: boolean }): { unref: () => void } => {
  spawned.push({ command, args, detached: options.detached });
  return { unref: () => undefined };
};

const NODE = '/usr/local/bin/node';
const launcher = (): string => join(dir, 'server', 'node_modules', 'harborloop-server', 'launcher.mjs');
const startArgs = (): string[] => [launcher(), 'run', join(dir, 'local'), '4100'];

function saveStart(overrides: Record<string, unknown> = {}, mode = 0o600): void {
  const file = join(dir, 'local', 'start.json');
  writeFileSync(file, JSON.stringify({ command: NODE, args: startArgs(), logFile: join(dir, 'local', 'server.log'), ...overrides }));
  chmodSync(file, mode);
}

const own = { ownHome: true, onePerson: () => true } as const;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-local-start-'));
  mkdirSync(join(dir, 'local'));
  spawned = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('startLocalApp', () => {
  it('starts the app the way harbor local last did, detached', () => {
    saveStart();
    expect(startLocalApp({ dir, ...own, spawnImpl })).toBe(true);
    expect(spawned).toEqual([{ command: NODE, args: startArgs(), detached: true }]);
  });

  it('starts it once however many prompts find it down, then again after the window', () => {
    saveStart();
    const now = Date.now();
    expect(startLocalApp({ dir, now, ...own, spawnImpl })).toBe(true);
    expect(startLocalApp({ dir, now: now + 1000, ...own, spawnImpl })).toBe(false);
    expect(startLocalApp({ dir, now: now + LOCAL_START_WINDOW_MS + 1000, ...own, spawnImpl })).toBe(true);
    expect(spawned).toHaveLength(2);
  });

  it('starts nothing after harbor local stop, which takes the start file away', () => {
    expect(startLocalApp({ dir, ...own, spawnImpl })).toBe(false);
    expect(spawned).toEqual([]);
  });

  it('starts nothing on a machine signed in to the cloud', () => {
    saveStart();
    expect(startLocalApp({ dir, ownHome: true, onePerson: () => false, spawnImpl })).toBe(false);
    expect(spawned).toEqual([]);
  });

  it('starts nothing from a start file that is not one', () => {
    writeFileSync(join(dir, 'local', 'start.json'), JSON.stringify({ command: '', args: 'rm -rf /' }), { mode: 0o600 });
    expect(startLocalApp({ dir, ...own, spawnImpl })).toBe(false);
    expect(spawned).toEqual([]);
  });

  it("starts nothing from a moved Harbor home, which a repo could ship", () => {
    saveStart();
    expect(startLocalApp({ dir, ownHome: false, onePerson: () => true, spawnImpl })).toBe(false);
    expect(spawned).toEqual([]);
  });

  it('starts nothing from a start file others can write', () => {
    saveStart({}, 0o622);
    expect(startLocalApp({ dir, ...own, spawnImpl })).toBe(false);
    expect(spawned).toEqual([]);
  });

  // Windows has no POSIX mode bits: Node reports every writable file as 0o666,
  // so the check refused every start file and hooks never started the app there.
  it('reads the start file on Windows, where every file looks writable by all', () => {
    saveStart({}, 0o666);
    expect(readLocalStart(dir, 'darwin')).toBeNull();
    expect(readLocalStart(dir, 'win32')).toEqual({
      command: NODE,
      args: startArgs(),
      logFile: join(dir, 'local', 'server.log'),
    });
  });

  it('still refuses a start file that is not one on Windows', () => {
    saveStart({ command: 'node' }, 0o666);
    expect(readLocalStart(dir, 'win32')).toBeNull();
  });

  it.each([
    ['a script that is not the launcher', { args: ['/tmp/evil.mjs', 'run', '/x', '4100'] }],
    ['a relative command', { command: 'node' }],
    ['a log outside the state folder', { logFile: '/tmp/log' }],
    ['extra arguments', { args: ['--eval', 'x'] }],
  ])('starts nothing from %s', (_name, overrides) => {
    saveStart(overrides);
    expect(startLocalApp({ dir, ...own, spawnImpl })).toBe(false);
    expect(spawned).toEqual([]);
  });
});

describe('the environment the app starts with', () => {
  it('is what it needs to run, not what the agent or a repo set', () => {
    expect(
      startEnv({
        PATH: '/usr/bin',
        HOME: '/Users/someone',
        LANG: 'en_US.UTF-8',
        NODE_OPTIONS: '--require ./x.js',
        ANTHROPIC_API_KEY: 'sk-ant-test',
        DATABASE_URL: 'postgresql://elsewhere',
      })
    ).toEqual({ PATH: '/usr/bin', HOME: '/Users/someone', LANG: 'en_US.UTF-8' });
  });
});
