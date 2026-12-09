// Cross-process file locks and atomic writes for the hooks' state files.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HARBOR_DIR } from './_home.mjs';
import { realpathBestEffort } from './_origin.mjs';

/**
 * `~/.harbor/locks/<sha256(target)[0..16]>.lock` - same as the CLI computes.
 *
 * Exported for the parity guard only. A lockfile path that drifts from
 * `src/lock.ts`'s does not fail: both processes take a lock, neither excludes
 * the other, and the loser's write silently vanishes - which is precisely the
 * failure this lock exists to remove, wearing the lock's own clothes.
 */
export function lockPathFor(targetPath) {
  const digest = createHash('sha256').update(targetPath).digest('hex').slice(0, 16);
  return join(HARBOR_DIR, 'locks', `${digest}.lock`);
}

/**
 * Best-effort O_EXCL lock. Returns a release fn, or null if we could not take it.
 *
 * Exported for the parity guard only - this is the THIRD implementation of a
 * protocol whose correctness is a property of all three agreeing, and drift is
 * not a compile error. `src/__tests__/parity.test.ts` pins the release
 * semantics; see `src/lock.ts`'s `releaseIfOurs` for why they are what they are.
 */
export function tryLock(targetPath, opts = {}) {
  const path = lockPathFor(targetPath);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // Unique per ACQUISITION - the field that makes the release safe. An
      // unconditional `rm` on release is a lock that stops locking: once a
      // section outlives the staleness bound, a waiter breaks the lock and
      // takes its own, and the original holder's release then deletes ITS
      // SUCCESSOR's. Everyone arriving after that acquires freely.
      // KEEP IN SYNC with `src/lock.ts`.
      const token = randomUUID();
      const fd = openSync(path, 'wx', 0o600);
      writeSync(
        fd,
        JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token })
      );
      closeSync(fd);
      const ours = () => {
        try {
          return JSON.parse(readFileSync(path, 'utf8')).token === token;
        } catch {
          return false;
        }
      };
      // A section that waits on the network can outlive the 10s staleness bound,
      // and a waiter would then break a lock that is still in use. Touching the
      // lockfile while the section runs keeps the short bound for a holder that
      // died, which is `src/lock.ts`'s `renewMs`. Only ever OUR lockfile: touching a
      // successor's would extend a stranger's lease. `unref` so a renewal never
      // keeps a hook alive past its work.
      const renew =
        typeof opts.renewMs === 'number' && opts.renewMs > 0
          ? setInterval(() => {
              try {
                if (!ours()) return;
                const now = new Date();
                utimesSync(path, now, now);
              } catch {
                /* best effort, as in src/lock.ts */
              }
            }, opts.renewMs)
          : null;
      renew?.unref?.();
      return () => {
        if (renew !== null) clearInterval(renew);
        try {
          if (!ours()) return; // broken as stale; not ours to remove
          rmSync(path, { force: true });
        } catch {
          /* absent or unreadable - nothing of ours to remove */
        }
      };
    } catch {
      // Held. Break it only if it is older than the CLI's own staleness bound;
      // otherwise give up - a hook that waits on a lock is a hook that eats the
      // prompt budget, and the next prompt will heal instead.
      try {
        const age = Date.now() - statSync(path).mtimeMs;
        if (age > 10_000) rmSync(path, { force: true });
        else return null;
      } catch {
        /* vanished - loop and retry the create */
      }
    }
  }
  return null;
}

/** A synchronous sleep: hooks run read-modify-writes synchronously, and a bounded wait needs one. */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no Atomics.wait here: the retry just comes sooner */
  }
}

/**
 * `tryLock`, retried for at most `waitMs`. Returns a release fn, or null.
 *
 * For the few sections whose loser loses something. `tryLock` gives up at once because most
 * hook writes are an optimisation the next prompt redoes; a one-shot grant taken twice, a
 * dropped refusal, a rotated runner token or the compact hook's latch are not redone by
 * anyone, so those wait briefly. A live holder is gone in milliseconds, so the bound only
 * matters when something is wrong.
 */
export function lockWithin(targetPath, waitMs, opts = {}) {
  const deadline = Date.now() + waitMs;
  let delay = 5;
  for (;;) {
    const release = tryLock(targetPath, opts);
    if (release !== null || Date.now() >= deadline) return release;
    sleepSync(Math.min(delay, Math.max(1, deadline - Date.now())));
    delay = Math.min(delay * 2, 50);
  }
}

/**
 * Write `contents` to `path` via temp-file + rename, so no reader sees a tear.
 *
 * The path is resolved first, because `rename(2)` replaces a symlink instead of writing
 * through it. The heal writes Claude's settings file, which is often symlinked into a dotfiles
 * repo; renaming over the link would detach it and leave the real file on the old bearer.
 * `realpathBestEffort` also keeps the tmp file beside the file it replaces, which makes the
 * rename atomic rather than a cross-filesystem copy.
 *
 * The CLI has the same rule in `src/lock.ts`'s `writeFileAtomic`. The two writers touch the
 * same files from different processes, so they must change together.
 */
export function writeAtomicSync(path, contents) {
  const target = realpathBestEffort(path);
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, contents, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    // A full disk or a refused rename must not leave a stray temp file beside the config.
    rmSync(tmp, { force: true });
    throw err;
  }
}
