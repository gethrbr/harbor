// Cross-process read-modify-write for config files that two programs both own.
//
// Two programs editing `~/.claude/settings.json` at once would silently drop
// one edit. The protocol: create `<lock>` with `open(..., 'wx')` (an atomic
// test-and-set), write `{pid, hostname, at}` into it, spin with backoff until
// the holder releases or the lock ages out, then read, transform and write to
// `<file>.tmp` and rename (atomic within a filesystem). Release in a `finally`.
//
// `flock`/`fcntl` are avoided: advisory locks differ across macOS, Linux and
// Windows and are unreliable on network filesystems. `O_EXCL` create works
// everywhere.

import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

import { locksDir } from './paths.js';

/**
 * How long a lock may be held before another process breaks it.
 *
 * Every critical section here takes milliseconds, so this is the bound on how
 * long a process killed mid-section can block everyone else. Too short and a
 * paused laptop's writer loses its lock; too long and a crashed process wedges
 * the others. It is the default; `staleMs` overrides it for a caller that
 * holds the lock around slow work.
 */
export const LOCK_STALE_MS = 10_000;

/** Total time a caller waits for a live holder before giving up. */
export const LOCK_WAIT_MS = 15_000;

const POLL_MIN_MS = 5;
const POLL_MAX_MS = 100;

export class LockTimeoutError extends Error {
  constructor(readonly lockPath: string) {
    super(
      `Timed out waiting for ${lockPath}. Another harbor process ` +
        `is holding it; retry in a moment.`
    );
    this.name = 'LockTimeoutError';
  }
}

/**
 * The lockfile guarding `targetPath`.
 *
 * Named by a hash of the absolute target rather than placed beside it, because
 * the targets are other programs' config directories (`~/.claude`, `~/.codex`)
 * and dropping our lockfiles in them lets another program's cleanup delete
 * one mid-section. The digest is truncated only for legibility - collisions
 * across the two or three paths we lock are not a real concern.
 */
export function lockPathFor(targetPath: string): string {
  const digest = createHash('sha256').update(targetPath).digest('hex').slice(0, 16);
  return join(locksDir(), `${digest}.lock`);
}

interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly at: string;
  readonly target: string;
  /**
   * Unique per ACQUISITION, and the field that makes a release safe.
   *
   * Not `pid`: a pid is meaningless across hosts, is recycled, and is the
   * same for two sequential acquisitions by one process - so it cannot answer
   * *is the lockfile sitting here right now the one I created*. That is the
   * only question `releaseIfOurs` needs, and a fresh random answers it.
   */
  readonly token: string;
}

/** The token on success, `null` when somebody else holds it. */
async function tryAcquire(lockPath: string, target: string): Promise<string | null> {
  const token = randomUUID();
  try {
    const handle = await open(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    const owner: LockOwner = {
      pid: process.pid,
      host: hostname(),
      at: new Date().toISOString(),
      target,
      token,
    };
    try {
      await handle.writeFile(JSON.stringify(owner), 'utf8');
    } finally {
      await handle.close();
    }
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw err;
  }
}

/** Is the lockfile on disk still the one this acquisition created? */
async function stillOurs(lockPath: string, token: string): Promise<boolean> {
  try {
    const owner = JSON.parse(await readFile(lockPath, 'utf8')) as Partial<LockOwner>;
    return owner.token === token;
  } catch {
    // Absent or unparseable: not provably ours, so treat it as lost.
    return false;
  }
}

/**
 * Release the lock, but only if we still hold it.
 *
 * An unconditional `rm` could delete a successor's lock after ours was broken
 * as stale. This narrows that window but cannot close it: another process can
 * still break our lock between the read and the `rm`, because the filesystem
 * has no atomic compare-and-delete.
 */
async function releaseIfOurs(lockPath: string, token: string): Promise<void> {
  if (!(await stillOurs(lockPath, token))) return;
  await rm(lockPath, { force: true });
}

/**
 * Break a lock whose holder is gone. Answers whether it broke one.
 *
 * Staleness is judged by the lockfile's mtime, not the `pid` inside it: a pid
 * is only meaningful on the same host and can be recycled. The return value
 * lets the acquire loop retry at once, so a non-blocking caller (`waitMs: 0`)
 * that repaired a dead lock still takes it. See `withFileLock`.
 */
async function breakIfStale(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    if (Date.now() - info.mtimeMs < staleMs) return false;
    await rm(lockPath, { force: true });
    return true;
  } catch {
    // Vanished under us - which is the outcome we wanted anyway.
    return false;
  }
}

/**
 * Say we are still here, by touching the lockfile `breakIfStale` measures.
 *
 * Renewing lets a long section keep a short staleness bound: a live holder is
 * distinguishable from a dead one. It touches only our own lockfile; once a
 * waiter has taken the lock, the file at that path is theirs.
 */
async function touchIfOurs(lockPath: string, token: string): Promise<void> {
  try {
    if (!(await stillOurs(lockPath, token))) return;
    const now = new Date();
    await utimes(lockPath, now, now);
  } catch {
    // A renewal that failed is not a section that failed. The lock simply ages
    // as it would have without one.
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What a critical section can ask about the lock protecting it.
 *
 * A lock that can be broken has to be able to say it was. Holding it is
 * not a fact that stays true for the length of the section - `breakIfStale`
 * makes it revocable by design - so any writer whose correctness depends on
 * exclusivity has to re-ask before it commits. `updateFileLocked` is that
 * writer, and this is how it asks.
 */
export interface LockHandle {
  /** False once a waiter judged us stale and took the lock from under us. */
  stillHeld(): Promise<boolean>;
}

export interface FileLockOptions {
  /** Total time to wait for a live holder before throwing `LockTimeoutError`. */
  readonly waitMs?: number;
  /**
   * How long this lock may sit UNTOUCHED before a waiter breaks it.
   *
   * A property of the SECTION, not of the caller's patience. Sized for
   * how long we are willing to be blocked by a holder that was `kill -9`'d,
   * which is only the same number as the section's own duration when the
   * section is short. Pair a raised bound with `renewMs`.
   */
  readonly staleMs?: number;
  /** Touch the lockfile this often while the section runs. See `touchIfOurs`. */
  readonly renewMs?: number;
}

/**
 * Run `critical` while holding an exclusive cross-process lock on `targetPath`.
 */
export async function withFileLock<T>(
  targetPath: string,
  critical: (lock: LockHandle) => Promise<T>,
  opts: FileLockOptions = {}
): Promise<T> {
  const lockPath = lockPathFor(targetPath);
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  const deadline = Date.now() + (opts.waitMs ?? LOCK_WAIT_MS);
  let delay = POLL_MIN_MS;
  let token: string | null = null;
  for (;;) {
    token = await tryAcquire(lockPath, targetPath);
    if (token !== null) break;
    // A lock we just dispossessed does not count against the deadline: the
    // holder is gone, so there is nobody left to wait for. Terminating, because
    // the successor lock is created with a CURRENT mtime and is therefore not
    // stale on the next pass.
    if (await breakIfStale(lockPath, staleMs)) continue;
    if (Date.now() >= deadline) throw new LockTimeoutError(lockPath);
    await sleep(delay);
    delay = Math.min(delay * 2, POLL_MAX_MS);
  }

  const held = token;
  const renew =
    opts.renewMs === undefined
      ? null
      : setInterval(() => void touchIfOurs(lockPath, held), opts.renewMs);
  // A renewal timer must never be the reason a one-shot CLI process refuses
  // to exit; it exists to say we are alive, not to keep us alive.
  renew?.unref?.();
  try {
    return await critical({ stillHeld: () => stillOurs(lockPath, held) });
  } finally {
    if (renew) clearInterval(renew);
    await releaseIfOurs(lockPath, held);
  }
}

/**
 * Atomic whole-file write: temp file in the same directory, then `rename`.
 *
 * The temp file is in the same directory because `rename` is only atomic
 * within one filesystem. The mode is `0600` by default, since the files here
 * carry bearer tokens. `mode: 'preserve'` keeps the existing file's mode, for
 * files the user owns (`CLAUDE.md`, `AGENTS.md`), so a sync does not change
 * their permissions; `rename` would otherwise keep the temp file's mode.
 */
export async function writeFileAtomic(
  path: string,
  contents: string,
  options: { readonly mode?: number | 'preserve' } = {}
): Promise<void> {
  const requested = options.mode ?? 0o600;
  const mode =
    requested === 'preserve'
      ? await stat(path)
          .then((s) => s.mode & 0o777)
          .catch(() => null)
      : requested;

  // Write through a symlink, never over it. `rename(2)` replaces the link
  // itself, so a symlinked config (for example `~/.claude/settings.json` in a
  // dotfiles repo) would be swapped for a regular file. Resolving first also
  // keeps the tmp file on the same filesystem, which keeps the rename atomic.
  // A path that does not exist yet has nothing to resolve; use it unchanged.
  const target = await realpath(path).catch(() => path);

  // A name of its own per call: two writes of one file in one process (callers
  // that hold no lock) once shared `<file>.<pid>.tmp`, so one could rename the
  // other's half-written bytes into place.
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    // `mode: null`, so omit it, so a brand-new file lands at the OS default under
    // the user's umask rather than at ours.
    await writeFile(tmp, contents, {
      encoding: 'utf8',
      ...(mode === null ? {} : { mode }),
    });
    await rename(tmp, target);
  } catch (err) {
    // A full disk or a refused rename must not leave a stray temp file beside the config.
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * Create a config directory `0700`, and tighten it if it already exists.
 *
 * The second half is the point. `mkdir`'s `mode` applies only when the
 * directory is created, so a `~/.claude` that predates us - or was made by a
 * process with a looser umask - keeps whatever mode it had, and we then write
 * bearer tokens into it, so this re-modes it. Best-effort on purpose: the directory is the user's
 * own, and failing an install because we could not re-mode it would be worse
 * than the loose bit.
 */
export async function ensureConfigDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  try {
    await chmod(dir, 0o700);
  } catch {
    // The directory is the user's; a failed tighten is not a failed install.
  }
}

/** Read a file, or `''` when it does not exist. Any other error propagates. */
export async function readIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

/** Every attempt lost the lock mid-transform - better than a silent clobber. */
export class LockLostError extends Error {
  constructor(readonly path: string) {
    super(
      `Could not complete an exclusive update of ${path}: the lock was broken ` +
        `mid-write on every attempt. Another harbor process is ` +
        `contending for it, or this machine was suspended mid-update; retry.`
    );
    this.name = 'LockLostError';
  }
}

/** Enough to ride out a suspend or a slow contender; short of spinning forever. */
const UPDATE_ATTEMPTS = 3;

/**
 * Take the lock, read, transform, write atomically and release. Every config
 * mutation in this package goes through here so none can skip a step.
 *
 * Holding the lock at the read does not mean holding it at the write: a
 * section that outlives `LOCK_STALE_MS` can have its lock broken, and its
 * write would then erase the other writer's whole edit. The `stillHeld` check
 * catches that and re-runs the read-modify-write against what the winner left
 * on disk.
 */
export async function updateFileLocked(
  path: string,
  transform: (existing: string) => string | Promise<string>
): Promise<void> {
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
    const lostTheLock = await withFileLock(path, async (lock) => {
      const existing = await readIfExists(path);
      const next = await transform(existing);
      if (next === existing) return false;
      if (!(await lock.stillHeld())) return true;
      await writeFileAtomic(path, next);
      return false;
    });
    if (!lostTheLock) return;
  }
  throw new LockLostError(path);
}
