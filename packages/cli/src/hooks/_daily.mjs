// Once a day, from the prompt hook: start `harbor daily` in the background.
//
// The job renews the sign-in, sends repo facts, reports this machine's CLI version and checks
// npm for a newer harborloop (see `src/daily.ts`). The prompt hook starts it at most once a day.
//
// Started, never waited on, like `_guardrail-refresh.mjs`: write the stamp, spawn the binary
// detached, return. The prompt hook calls it as it exits, after registering the checkout.
//
// The compiled binary only. The hooks run as hardlinks to it, and `binary-entry.mjs` hands
// `--harbor-daily` to the CLI. A hook run by node (a dev checkout) starts nothing;
// `harbor daily` runs the same work by hand.

import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { HARBOR_DIR } from './_shared.mjs';

/** At most one run per this interval, per machine. */
export const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The argument `binary-entry.mjs` routes to the CLI's daily job. Mirrors `binary-entry.mjs`. */
export const DAILY_FLAG = '--harbor-daily';

/** Mirrors `src/daily.ts`'s readers: the stamp is the only state this module keeps. */
export function dailyStampPath(dir = HARBOR_DIR) {
  return join(dir, 'daily-at');
}

/**
 * How far ahead of `now` a stamp may be and still count as written just now.
 *
 * Without it, a session that read the clock a moment before another wrote the stamp
 * saw a stamp "from the future", took it for a moved clock, and started a second job.
 */
const FUTURE_SLACK_MS = 60 * 1000;

/**
 * Whether the last start is old enough to start another.
 *
 * A stamp from the future (a clock moved backwards) is due: the other answer is a
 * machine that stops renewing its sign-in until its clock catches up.
 */
export function dailyDue(now = Date.now(), dir = HARBOR_DIR) {
  try {
    const age = now - statSync(dailyStampPath(dir)).mtimeMs;
    return age < -FUTURE_SLACK_MS || age >= DAILY_INTERVAL_MS;
  } catch {
    return true;
  }
}

/** Beside the stamp, so claiming the day needs nothing but the directory the stamp is in. */
function claimLockPath(dir) {
  return join(dir, 'daily-at.lock');
}

/** A claim lock older than this belongs to a hook that died between create and remove. */
const CLAIM_STALE_MS = 10_000;

/**
 * Take the day: true for exactly one of several sessions that find the job due at once.
 *
 * Checking the stamp and then writing it was two steps, so two sessions prompting
 * together could both read "due" before either wrote, and both started the job. The
 * check and the write now run while holding a file only one process can create (`wx`),
 * and the stamp is read again inside it. A session that finds the claim held starts
 * nothing: the holder is starting the job right now.
 */
function claimDay(now, dir, force) {
  const lock = claimLockPath(dir);
  let held = false;
  for (let attempt = 0; attempt < 2 && !held; attempt += 1) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      held = true;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs <= CLAIM_STALE_MS) return false;
        rmSync(lock, { force: true });
      } catch {
        /* vanished: try the create again */
      }
    }
  }
  if (!held) return false;
  try {
    if (!force && !dailyDue(now, dir)) return false;
    writeFileSync(dailyStampPath(dir), '', { encoding: 'utf8', mode: 0o600 });
    return true;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** True when this process is the compiled binary, invoked under a hook's name. */
export function runsAsBinary(execPath = process.execPath) {
  const self = basename(execPath);
  return self.endsWith('.mjs') || /^session-[a-z]+\.exe$/i.test(self);
}

/**
 * Start the daily job when one is due, or at once with `force`. Returns whether it started one.
 *
 * The stamp is written before the spawn, so several sessions prompting in the same second
 * start one job, and a failed job is not retried on every prompt for the rest of the day.
 *
 * `force` is for a checkout the prompt hook has just registered: this job writes its
 * `x-harbor-origin` project entry, and until then every `record_learning` from that repo
 * lands at workspace scope.
 *
 * Never throws: the hook that calls it is answering a prompt.
 */
export function startDaily({
  now = Date.now(),
  dir = HARBOR_DIR,
  execPath = process.execPath,
  spawnImpl = spawn,
  force = false,
} = {}) {
  try {
    if (!runsAsBinary(execPath)) return false;
    // The cheap check first, outside the claim: on every prompt but one a day the
    // answer is "not due", and that must stay a single `stat`.
    if (!force && !dailyDue(now, dir)) return false;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!claimDay(now, dir, force)) return false;
    const child = spawnImpl(execPath, [DAILY_FLAG], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    // A spawn that fails (a binary replaced mid-update) reports asynchronously; unhandled,
    // that event would crash the hook it never concerned.
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
