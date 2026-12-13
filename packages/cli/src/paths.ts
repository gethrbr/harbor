// The on-disk layout that the CLI and the hooks share, under `~/.harbor/*`.
//
// One source of truth for these paths: every file here is read by at least two
// processes, and a path duplicated across the CLI and a hook can drift. This
// is the state of the loop (allowlist, per-session markers, capture latches,
// auth blob).

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Test seam: `HARBOR_HOME` moves the whole directory.
 *
 * It is read on every call and `resolve`d, not frozen at import. Every
 * resolver in a process must agree on where `~/.harbor` is, because
 * `lockPathFor` hashes the target under this directory: a writer that resolves
 * it differently locks a different file and interlocks with nobody.
 */
function harborHomeOverride(): string | null {
  const raw = process.env['HARBOR_HOME']?.trim();
  return raw !== undefined && raw.length > 0 ? resolve(raw) : null;
}

export function harborDir(): string {
  return harborHomeOverride() ?? join(homedir(), '.harbor');
}

/**
 * A harbor path as it should appear in a message a person will act on.
 *
 * Use this instead of a `~/.harbor/...` literal: `HARBOR_HOME` moves the
 * directory. `~` is restored only when the path is under `$HOME`, since an
 * absolute `/Users/...` reads like a leaked internal path.
 * `hooks/_guardrail.mjs` carries the same helper, because the hooks are
 * standalone `.mjs` with no import path back into `src/`.
 */
export function displayPath(path: string): string {
  const home = homedir();
  return home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** `{ apiBase, origins, pause }`: the engagement gate and the off-switch. */
export function syncedOriginsFile(): string {
  return join(harborDir(), 'synced-origins.json');
}

/** Runner + MCP tokens, workspace id, api base. `0600`. */
export function authFile(): string {
  return join(harborDir(), 'auth.json');
}

/**
 * Where the hook scripts are installed.
 *
 * It is outside any application bundle, so moving or replacing an app does not
 * leave `~/.claude/settings.json` pointing at a path that does not resolve
 * (a hook with a missing command fails silently).
 */
export function hooksBinDir(): string {
  return join(harborDir(), 'bin');
}

/** Lockfiles for cross-process read-modify-write on shared config. */
export function locksDir(): string {
  return join(harborDir(), 'locks');
}

/**
 * One JSONL line per prompt recording why the read hook did or did not inject.
 *
 * Written by `hooks/_shared.mjs` (`recordRecallOutcome`), read by
 * `harbor doctor`. Purely local: the delivery rate is measurable from here with
 * no telemetry POST on the prompt path. Size-capped and restarted by the writer,
 * so a reader must treat it as a recent window and never as a complete history.
 */
export function recallOutcomesFile(): string {
  return join(harborDir(), 'recall-outcomes.jsonl');
}

/**
 * Handoff notes waiting to be saved, and each session's snapshot
 * (`snap-<vendor>-<sessionId>.json`: its last prompts and last reply).
 *
 * Written by `hooks/_handoff.mjs` (`HANDOFF_DIR`), read by `harbor threads`.
 * The hook's constant is fixed when the hook loads, so the CLI keeps its own
 * call-time copy; `threads.test.ts` pins that both name the same folder.
 */
export function handoffDir(): string {
  return join(harborDir(), 'handoff');
}

/**
 * What the guard stopped, one JSONL row per stop, each naming its agent session.
 *
 * Written by `hooks/_guardrail.mjs` (`noteGuardStop`, `GUARD_STOPS_PATH`), read by
 * `harbor thread`. When it passes 1 MB the writer moves it to {@link guardStopsOldFile},
 * so a reader reads both. `thread.test.ts` pins that both sides name the same files.
 */
export function guardStopsFile(): string {
  return join(harborDir(), 'guard-stops.jsonl');
}

/** The previous {@link guardStopsFile}, moved aside when it grew past its cap. */
export function guardStopsOldFile(): string {
  return join(harborDir(), 'guard-stops.1.jsonl');
}

/**
 * `{ id, createdAt }` - this machine's stable identity, minted once.
 *
 * It lives beside the config, not inside it: `synced-origins.json` is rewritten
 * by several writers, and an identity in a read-modify-write file could be
 * reissued. This file is written once and then only read.
 */
export function machineFile(): string {
  return join(harborDir(), 'machine.json');
}

/**
 * `{ latest, current, behind, command, checkedAt }` - what the daily job last
 * learned from the npm registry about newer releases of this CLI.
 *
 * It stores the verdict, not the raw version: the hooks are plain `.mjs` and
 * cannot import the TypeScript that compares versions, so the daily job does
 * the comparison once and writes the answer. Read by `hooks/_upgrade.mjs` and
 * `harbor doctor`. Absent is normal before the daily job has run; readers
 * treat it as "nothing to say".
 */
export function cliReleaseFile(): string {
  return join(harborDir(), 'cli-release.json');
}

/**
 * The binary the hooks in `hooksBinDir()` were hardlinked from, as that `init`'s
 * `process.execPath` named it.
 *
 * A hook, and the daily job the prompt hook starts, run AS one of those links, so
 * their own `process.execPath` is `~/.harbor/bin/<hook>`, which says nothing about how
 * harbor was installed. `upgradeCommandFor` reads this instead. Written by the compiled
 * hook installer only; absent on a source checkout.
 */
export function hooksLinkedFromFile(): string {
  return join(hooksBinDir(), '.harbor-linked-from');
}

/**
 * What the last `harbor init` on this machine was told to leave alone.
 *
 * `harbor update` re-runs `init`, and an `init` with no flags re-detects, so
 * this remembers choices such as `--no-daemon`, `--no-codex` and `--no-cursor`.
 * It is its own file because `state.ts#serialise` emits a closed object, so an
 * unknown key in `synced-origins.json` would be dropped on the next write.
 */
export function installChoicesFile(): string {
  return join(harborDir(), 'install.json');
}
