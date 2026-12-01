// A local log of what the action detector saw, for grading it later.
//
// Why it exists: a replay of old agent sessions cannot tell what a script did once its
// worktree is gone (whether `node bench.mjs` called a pay-per-use API). This log keeps, for every Bash
// call, the actions the detector found and a copy of every file it read to decide, so the
// detector can be graded against what was on disk at the time the command ran.
//
// Off unless the person turns it on, and it stays on this machine. It records command text
// and script bodies, so it is opt-in by a flag file (`~/.harbor/action-shadow.on`), is never
// uploaded, and is written owner-only. Bodies are stored once per content hash, so a script run a
// hundred times costs one copy. Best-effort: any error writes nothing and changes no decision.

import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';

import { COMMAND_START, commandActions } from './_action-command.mjs';
import { HARBOR_DIR } from './_shared.mjs';
import { defaultIo, spendReason } from './_spend-command.mjs';

/** A bound on the log, so a machine left on for months cannot fill its disk. */
const LOG_MAX_BYTES = 200_000_000;

/** A `cd` in the command, whose target a later relative script path is read from. */
const CD = new RegExp(`${COMMAND_START}cd\\s+([^\\s;&|()'"\`]+)`, 'g');

/** A script path written in the command (`scripts/bench.mjs`, `./run.sh`). */
const NAMED_SCRIPT = /[\w./~-]*[\w-]\.(?:m?[jt]s|cjs|py|sh)(?![\w.])/g;

/** Whether this machine keeps the log. */
export function shadowOn(dir = HARBOR_DIR) {
  try {
    return existsSync(join(dir, 'action-shadow.on'));
  } catch {
    return false;
  }
}

/**
 * `commandActions` for a Bash call, and, when the log is on, one row in `action-shadow.jsonl`:
 * the command, its cwd and session, the actions found, and the files read to decide (path and
 * content hash; each body saved under `action-shadow/<hash>`). Returns the actions either way.
 */
export function shadowCommandActions(command, cwd, sessionId, { dir = HARBOR_DIR, now = new Date() } = {}) {
  if (!shadowOn(dir)) return commandActions(command, cwd);
  const read = new Map();
  const io = {
    ...defaultIo,
    readText(path) {
      const text = defaultIo.readText(path);
      if (text !== null && !read.has(path)) read.set(path, text);
      return text;
    },
  };
  const actions = commandActions(command, cwd, { spendReason: (c, w) => spendReason(c, w, io) });
  try {
    // A miss is a script the detector did not follow, so every script the command names is kept too.
    const bases = [cwd || '/'];
    for (const [, to] of String(command).matchAll(CD)) if (!to.includes('$')) bases.push(resolve(bases.at(-1), to));
    for (const [name] of String(command).matchAll(NAMED_SCRIPT)) {
      if (name.includes('$')) continue;
      for (const base of isAbsolute(name) ? ['/'] : bases) if (io.readText(resolve(base, name)) !== null) break;
    }
    const blobs = join(dir, 'action-shadow');
    mkdirSync(blobs, { recursive: true, mode: 0o700 });
    const files = [];
    for (const [path, text] of read) {
      const sha = createHash('sha256').update(text).digest('hex').slice(0, 32);
      const blob = join(blobs, sha);
      if (!existsSync(blob)) writeFileSync(blob, text, { mode: 0o600 });
      files.push({ path, sha });
    }
    const log = join(dir, 'action-shadow.jsonl');
    if (existsSync(log) && statSync(log).size > LOG_MAX_BYTES) return actions;
    const row = { at: now.toISOString(), sessionId: sessionId ?? null, cwd, command, actions, files };
    appendFileSync(log, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // best-effort: the log never changes what the hook decides.
  }
  return actions;
}
