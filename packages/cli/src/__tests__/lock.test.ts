import { existsSync, utimesSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LOCK_STALE_MS,
  LockLostError,
  lockPathFor,
  updateFileLocked,
  withFileLock,
  writeFileAtomic,
} from '../lock.js';

let home = '';
let target = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-lock-'));
  process.env.HARBOR_HOME = home;
  target = join(home, 'settings.json');
});

afterEach(async () => {
  delete process.env.HARBOR_HOME;
  await rm(home, { recursive: true, force: true });
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** Age the live lockfile past the staleness bound, as a suspend would. */
function backdateLock(): void {
  const when = new Date(Date.now() - (LOCK_STALE_MS + 1_000));
  utimesSync(lockPathFor(target), when, when);
}

describe('a dispossessed holder does not delete its successor’s lock', () => {
  it('leaves the lockfile alone when the lock was broken under it', async () => {
    let bInside = false;
    let lockfileDuringB = false;

    const a = withFileLock(target, async () => {
      backdateLock();
      while (!bInside) await tick();
      await tick();
    });

    await tick();

    const b = withFileLock(target, async () => {
      bInside = true;
      await tick();
      await tick();
      lockfileDuringB = existsSync(lockPathFor(target));
    });

    await Promise.all([a, b]);
    expect(lockfileDuringB).toBe(true);
  });

  it('so a third writer cannot enter while the second still holds it', async () => {
    let bInside = false;
    let aDone = false;
    let cEnteredDuringB = false;

    const a = withFileLock(target, async () => {
      backdateLock();
      while (!bInside) await tick();
      await tick();
    }).then(() => {
      aDone = true;
    });

    await tick();

    const b = withFileLock(target, async () => {
      bInside = true;
      while (!aDone) await tick();
      await tick();
      // C arrives after A has released. It must WAIT, not walk in.
      let cDone = false;
      const c = withFileLock(
        target,
        async () => {
          if (bInside) cEnteredDuringB = true;
        },
        { waitMs: 120 }
      )
        .catch(() => undefined)
        .then(() => {
          cDone = true;
        });
      await tick();
      await tick();
      bInside = false;
      await c;
      expect(cDone).toBe(true);
    });

    await Promise.all([a, b]);
    expect(cEnteredDuringB).toBe(false);
  });
});

describe('a dispossessed holder does not commit its stale read', () => {
  it('re-runs the transform against what the winner actually wrote', async () => {
    await writeFile(target, 'v0', 'utf8');

    const seen: string[] = [];
    let brokenOnce = false;

    // The slow writer: on its first pass it loses the lock mid-transform, and a
    // second writer commits `v1` underneath it.
    await updateFileLocked(target, async (existing) => {
      seen.push(existing);
      if (!brokenOnce) {
        brokenOnce = true;
        backdateLock();
        // A second process takes the broken lock and writes.
        await withFileLock(target, async () => {
          await writeFile(target, 'v1', 'utf8');
        });
      }
      return `${existing}+mine`;
    });

    expect(await readFile(target, 'utf8')).toBe('v1+mine');
    expect(seen).toEqual(['v0', 'v1']);
  });

  it('refuses rather than clobbering when every attempt loses the lock', async () => {
    await writeFile(target, 'v0', 'utf8');

    await expect(
      updateFileLocked(target, async (existing) => {
        backdateLock();
        await withFileLock(target, async () => {
          await writeFile(target, 'stolen', 'utf8');
        });
        return `${existing}+mine`;
      })
    ).rejects.toBeInstanceOf(LockLostError);

    // Refusing loudly beats writing quietly: the other writer's edit survives.
    expect(await readFile(target, 'utf8')).toBe('stolen');
  });

  it('still writes normally when the lock is held throughout', async () => {
    await writeFile(target, 'v0', 'utf8');
    await updateFileLocked(target, async (existing) => `${existing}+mine`);
    expect(await readFile(target, 'utf8')).toBe('v0+mine');
  });
});

describe('a renewed lock is judged by whether its holder is alive', () => {
  const STALE_MS = 200;
  const HOLD_MS = 600;
  const WAIT_MS = 400;

  const sleepMs = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  it('keeps a section that outlives the staleness bound three times over', async () => {
    let bEntered = false;
    let aKeptIt = false;

    const a = withFileLock(
      target,
      async (lock) => {
        await sleepMs(HOLD_MS);
        aKeptIt = await lock.stillHeld();
      },
      { staleMs: STALE_MS, renewMs: 25 }
    );
    await tick();

    const b = withFileLock(target, async () => {
      bEntered = true;
    }, { waitMs: WAIT_MS, staleMs: STALE_MS });

    await expect(b).rejects.toThrow(/Timed out waiting/);
    await a;

    expect(bEntered).toBe(false);
    expect(aKeptIt).toBe(true);
  });

  it('loses the same section when nothing renews it', async () => {
    let bEntered = false;
    let aKeptIt = true;

    const a = withFileLock(
      target,
      async (lock) => {
        await sleepMs(HOLD_MS);
        aKeptIt = await lock.stillHeld();
      },
      { staleMs: STALE_MS }
    );
    await tick();

    await withFileLock(target, async () => {
      bEntered = true;
    }, { waitMs: WAIT_MS, staleMs: STALE_MS });
    await a;

    expect(bEntered).toBe(true);
    expect(aKeptIt).toBe(false);
  });
});

describe('writeFileAtomic writes THROUGH a symlink, never over it', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'harbor-symlink-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('leaves the symlink a symlink, and updates what it points AT', async () => {
    const real = join(dir, 'dotfiles-settings.json');
    const link = join(dir, 'settings.json');
    await writeFile(real, '{"v":0}', 'utf8');
    await symlink(real, link);

    await writeFileAtomic(link, '{"v":1}');

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    // The one that actually matters: the dotfiles repo saw the write.
    expect(await readFile(real, 'utf8')).toBe('{"v":1}');
  });

  it('still creates a plain file when the path does not exist yet', async () => {
    const fresh = join(dir, 'nested', 'new.json');
    await writeFileAtomic(fresh, '{"new":true}');
    expect(await readFile(fresh, 'utf8')).toBe('{"new":true}');
  });

  it('falls back to the link path when the symlink is broken', async () => {
    const link = join(dir, 'broken.json');
    await symlink(join(dir, 'does-not-exist.json'), link);
    await writeFileAtomic(link, '{"healed":true}');
    expect(await readFile(link, 'utf8')).toBe('{"healed":true}');
  });

  it("preserves the TARGET's mode through the link, not the link's", async () => {
    const real = join(dir, 'real.json');
    const link = join(dir, 'link.json');
    await writeFile(real, '{"v":0}', 'utf8');
    await chmod(real, 0o640);
    await symlink(real, link);

    await writeFileAtomic(link, '{"v":1}', { mode: 'preserve' });

    expect((await stat(real)).mode & 0o777).toBe(0o640);
  });

  it('two writes of one file at once each land whole, and leave no temp file', async () => {
    const path = join(dir, 'twice.json');
    const big = (char: string): string => `{"v":"${char.repeat(2_000_000)}"}`;
    const results = await Promise.allSettled([writeFileAtomic(path, big('a')), writeFileAtomic(path, big('b'))]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect([big('a'), big('b')]).toContain(await readFile(path, 'utf8'));
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('removes its temp file when the rename is refused', async () => {
    const path = join(dir, 'a-folder');
    await mkdir(join(path, 'inside'), { recursive: true });
    await expect(writeFileAtomic(path, '{}')).rejects.toThrow();
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
