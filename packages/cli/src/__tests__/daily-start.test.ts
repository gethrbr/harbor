import { existsSync } from 'node:fs';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error - untyped `.mjs`, deliberate: this exercises the FILE the
// agent executes, not a re-typed copy of it.
import * as daily from '../../hooks/_daily.mjs';

interface Spawned {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: Record<string, unknown>;
  readonly stampExisted: boolean;
  unrefCalled: boolean;
  errorHandled: boolean;
}

interface StartInput {
  readonly now?: number;
  readonly dir: string;
  readonly execPath: string;
  readonly spawnImpl: (command: string, args: string[], options: Record<string, unknown>) => unknown;
  readonly force?: boolean;
}

const startDaily = (input: StartInput): boolean => daily.startDaily(input) as boolean;
const dailyDue = (now: number, dir: string): boolean => daily.dailyDue(now, dir) as boolean;
const runsAsBinary = (execPath: string): boolean => daily.runsAsBinary(execPath) as boolean;

const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const HOOK = '/Users/x/.harbor/bin/session-context.mjs';

let dir: string;
let spawned: Spawned[];

/** Records the call the way `child_process.spawn` would receive it. */
function fakeSpawn(command: string, args: string[], options: Record<string, unknown>): unknown {
  const call: Spawned = {
    command,
    args,
    options,
    stampExisted: existsSync(join(dir, 'daily-at')),
    unrefCalled: false,
    errorHandled: false,
  };
  spawned.push(call);
  return {
    on: (event: string) => {
      if (event === 'error') call.errorHandled = true;
    },
    unref: () => {
      call.unrefCalled = true;
    },
  };
}

async function stampAt(at: number): Promise<void> {
  const path = join(dir, 'daily-at');
  await writeFile(path, '');
  await utimes(path, at / 1000, at / 1000);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-daily-'));
  spawned = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('when the daily job is due', () => {
  it('is due on a machine that has never started it', () => {
    expect(dailyDue(NOW, dir)).toBe(true);
  });

  it('is not due within a day of the last start', async () => {
    await stampAt(NOW - 23 * HOUR_MS);
    expect(dailyDue(NOW, dir)).toBe(false);
  });

  it('is due again a day after the last start', async () => {
    await stampAt(NOW - 24 * HOUR_MS);
    expect(dailyDue(NOW, dir)).toBe(true);
  });

  it('is due when the stamp is from the future', async () => {
    await stampAt(NOW + HOUR_MS);
    expect(dailyDue(NOW, dir)).toBe(true);
  });

  it('is not due when the stamp is a moment ahead of the clock', async () => {
    await stampAt(NOW + 50);
    expect(dailyDue(NOW, dir)).toBe(false);
  });
});

describe('which process may start it', () => {
  it('is the compiled binary, under a hook name', () => {
    expect(runsAsBinary(HOOK)).toBe(true);
    // The name PowerShell runs on Windows.
    expect(runsAsBinary('/x/.harbor/bin/session-context.exe')).toBe(true);
  });

  it('is never node running a dev checkout', () => {
    expect(runsAsBinary('/usr/local/bin/node')).toBe(false);
    expect(runsAsBinary('/x/nodejs/node.exe')).toBe(false);
  });
});

describe('startDaily', () => {
  it('starts the binary detached with the daily flag, after writing the stamp', () => {
    expect(startDaily({ now: NOW, dir, execPath: HOOK, spawnImpl: fakeSpawn })).toBe(true);

    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.command).toBe(HOOK);
    expect(spawned[0]?.args).toEqual(['--harbor-daily']);
    expect(spawned[0]?.options).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(spawned[0]?.stampExisted).toBe(true);
    // The prompt never waits on it, and a failed spawn never crashes the hook.
    expect(spawned[0]?.unrefCalled).toBe(true);
    expect(spawned[0]?.errorHandled).toBe(true);
  });

  it('starts nothing on the next prompt the same day', () => {
    const today = Date.now();
    startDaily({ now: today, dir, execPath: HOOK, spawnImpl: fakeSpawn });
    expect(startDaily({ now: today, dir, execPath: HOOK, spawnImpl: fakeSpawn })).toBe(false);
    expect(spawned).toHaveLength(1);
  });

  it('starts it again the same day when forced, for a new checkout', () => {
    const today = Date.now();
    startDaily({ now: today, dir, execPath: HOOK, spawnImpl: fakeSpawn });
    expect(startDaily({ now: today, dir, execPath: HOOK, spawnImpl: fakeSpawn })).toBe(false);
    expect(
      startDaily({ now: today, dir, execPath: HOOK, spawnImpl: fakeSpawn, force: true })
    ).toBe(true);
    expect(spawned).toHaveLength(2);
  });

  it('starts nothing while another session is claiming the day', async () => {
    await writeFile(join(dir, 'daily-at.lock'), '');
    expect(startDaily({ now: NOW, dir, execPath: HOOK, spawnImpl: fakeSpawn })).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(existsSync(join(dir, 'daily-at'))).toBe(false);
  });

  it('breaks a claim left by a hook that died, and starts the job', async () => {
    const lock = join(dir, 'daily-at.lock');
    await writeFile(lock, '');
    const old = (Date.now() - 60_000) / 1000;
    await utimes(lock, old, old);
    expect(startDaily({ now: NOW, dir, execPath: HOOK, spawnImpl: fakeSpawn })).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('starts nothing under node, even when forced', () => {
    expect(
      startDaily({ now: NOW, dir, execPath: '/usr/local/bin/node', spawnImpl: fakeSpawn, force: true })
    ).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it('starts nothing, and writes no stamp, under node', () => {
    expect(
      startDaily({ now: NOW, dir, execPath: '/usr/local/bin/node', spawnImpl: fakeSpawn })
    ).toBe(false);
    expect(spawned).toHaveLength(0);
    // A stamp here would hold off the binary's first run for a day.
    expect(existsSync(join(dir, 'daily-at'))).toBe(false);
  });

  it('never throws in front of recall when the spawn does', () => {
    const throwing = (): never => {
      throw new Error('EACCES');
    };
    expect(startDaily({ now: NOW, dir, execPath: HOOK, spawnImpl: throwing })).toBe(false);
  });
});
