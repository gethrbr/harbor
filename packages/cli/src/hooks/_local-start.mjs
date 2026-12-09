// Starts the local app again from the agents' hooks when it is down.
//
// Nothing starts the app at login, so after a reboot it is down until something
// asks. When this machine is signed in to the local app and it does not answer,
// the prompt hook starts it the way `harbor local` last did (`local/start.json`,
// written by `commands/local.ts`), and the next prompt gets the rules.
//
// One detached spawn, never waited on. The launcher refuses a second copy, and a
// claim file keeps several sessions from spawning one each. An app the person
// stopped stays stopped: `harbor local stop` removes `start.json`.

import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { HARBOR_DIR, HARBOR_HOME_IS_OWN, signedInToLocalApp } from './_shared.mjs';

/** One start per this window, however many sessions find the app down. */
export const LOCAL_START_WINDOW_MS = 60_000;

export function localStartFile(dir = HARBOR_DIR) {
  return join(dir, 'local', 'start.json');
}

/**
 * `{ command, args, logFile }`, or null when there is none or it is not ours.
 *
 * **It runs what the file names, so it trusts only the file `harbor local`
 * writes.** The file must belong to this user and be writable by no one else.
 * Its arguments and log must be exactly the launcher, state folder and log
 * under this Harbor home, and its command an absolute path. Anything else
 * starts nothing.
 */
export function readLocalStart(dir = HARBOR_DIR, platform = process.platform) {
  try {
    const file = localStartFile(dir);
    const info = statSync(file);
    if (!info.isFile()) return null;
    // Windows has no POSIX mode bits or uid: Node reports every writable file
    // as 0o666 and uid 0, so these checks would refuse every file and hooks
    // could never start the app. There the file sits in the user's own
    // profile, which only that user (and administrators) can write.
    if (platform !== 'win32') {
      if ((info.mode & 0o022) !== 0) return null;
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null;
    }
    const start = JSON.parse(readFileSync(file, 'utf8'));
    if (start === null || typeof start !== 'object') return null;
    const { command, args, logFile } = start;
    const state = join(dir, 'local');
    const launcher = join(dir, 'server', 'node_modules', 'harborloop-server', 'launcher.mjs');
    const ok =
      typeof command === 'string' &&
      isAbsolute(command) &&
      Array.isArray(args) &&
      args.length === 4 &&
      args[0] === launcher &&
      args[1] === 'run' &&
      args[2] === state &&
      typeof args[3] === 'string' &&
      /^\d{4,5}$/.test(args[3]) &&
      logFile === join(state, 'server.log');
    return ok ? { command, args, logFile } : null;
  } catch {
    return null;
  }
}

/** True for exactly one caller per window: the claim is a file only one can create. */
function claimStart(dir, now) {
  const claim = join(dir, 'local', 'start-at');
  try {
    if (now - statSync(claim).mtimeMs < LOCAL_START_WINDOW_MS) return false;
    rmSync(claim, { force: true });
  } catch {
    /* no claim yet */
  }
  try {
    closeSync(openSync(claim, 'wx', 0o600));
    return true;
  } catch {
    return false;
  }
}

/** What the app needs from the environment; its own settings live in its env file. */
const START_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'USERPROFILE'];

/**
 * The environment the app starts with. Not the hook's own: an agent's
 * environment can come from a repo (`NODE_OPTIONS=--require ./x.js`), and the
 * app outlives the session and serves every repo.
 */
export function startEnv(env = process.env) {
  const kept = {};
  for (const name of START_ENV) if (env[name] !== undefined) kept[name] = env[name];
  return kept;
}

/**
 * Start the local app when this machine uses one and `harbor local` left a way
 * to start it. Returns whether it started one. Never throws: the hook that calls
 * it is answering a prompt.
 */
export function startLocalApp({
  dir = HARBOR_DIR,
  now = Date.now(),
  onePerson = signedInToLocalApp,
  ownHome = HARBOR_HOME_IS_OWN,
  spawnImpl = spawn,
} = {}) {
  try {
    // A moved HARBOR_HOME can be a folder a repo ships: never run from one.
    if (!ownHome || !onePerson()) return false;
    const start = readLocalStart(dir);
    if (start === null) return false;
    if (!claimStart(dir, now)) return false;
    const fd = openSync(start.logFile, 'a', 0o600);
    try {
      const child = spawnImpl(start.command, start.args, {
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        env: startEnv(),
      });
      child.on?.('error', () => {});
      child.unref?.();
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/** What the person reads on the prompt that found the app down and started it. */
export const LOCAL_STARTING_NOTICE =
  '⚓ Harbor was not running, so it is starting now. Your rules reach the agent from your next prompt.';
