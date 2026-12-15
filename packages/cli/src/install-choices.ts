// What the last `harbor init` was told not to do, remembered for the next one.
//
// `harbor update` finishes by re-running `init` from the newly installed binary
// (`commands/update.ts`), and an `init` with no flags detects, so without this a
// machine set up with `--no-cursor` would get Cursor wired on update.
//
// The record is the last init's decision, not a sticky preference: each `init`
// overwrites it with what that run was asked to do, so `harbor init` with no flags
// clears an opt-out. Absence of a key means "not opted out"; only an explicit
// `false` is written, so an empty object is the same as no file at all.

import { readFile } from 'node:fs/promises';

import { ensureConfigDir, writeFileAtomic } from './lock.js';
import { harborDir, installChoicesFile } from './paths.js';

/**
 * The `--no-*` flags that survive an update.
 *
 * `--no-bind` is absent: re-binding the repo an update runs in is idempotent, and
 * the flag is about one directory, not this machine's install. The rules import is
 * absent too, because an update never sends rules files ({@link initArgv} always
 * passes `--no-import-rules`). Older records may carry an `importRules` or `daemon`
 * key, which is read and ignored.
 */
export interface InstallChoices {
  /** `--no-codex` was given. */
  readonly codex: boolean;
  /** `--no-cursor` was given. */
  readonly cursor: boolean;
  /**
   * `--no-copilot` was given. Optional because an older record carries no such
   * key, and an absent key opts out of nothing.
   */
  readonly copilot?: boolean;
  /** `--no-gemini` was given. Optional for the reason `copilot` is. */
  readonly gemini?: boolean;
  /** `--no-opencode` was given. Optional for the reason `copilot` is. */
  readonly opencode?: boolean;
  /** `--no-antigravity` was given. Optional for the reason `copilot` is. */
  readonly antigravity?: boolean;
}

export const NO_OPT_OUTS: InstallChoices = {
  codex: true,
  cursor: true,
};

function readFlag(obj: Record<string, unknown>, key: string): boolean {
  // `!== false`, so a hand-edited junk value leaves the agent wired rather than
  // silently dropping it. Only the literal `false` is an opt-out.
  return obj[key] !== false;
}

/** What the last `init` decided. A missing or unreadable file opts out of nothing. */
export async function readInstallChoices(): Promise<InstallChoices> {
  let raw: string;
  try {
    raw = await readFile(installChoicesFile(), 'utf8');
  } catch {
    return NO_OPT_OUTS;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NO_OPT_OUTS;
    }
    const obj = parsed as Record<string, unknown>;
    return {
      codex: readFlag(obj, 'codex'),
      cursor: readFlag(obj, 'cursor'),
      copilot: readFlag(obj, 'copilot'),
      gemini: readFlag(obj, 'gemini'),
      opencode: readFlag(obj, 'opencode'),
      antigravity: readFlag(obj, 'antigravity'),
    };
  } catch {
    return NO_OPT_OUTS;
  }
}

/**
 * Record what this `init` was asked to do.
 *
 * Never throws. An unwritable state directory must not fail an `init`
 * that has already installed the hooks - the cost of losing this file is one
 * re-detected agent on the next update, and the cost of throwing here is a
 * half-installed machine.
 */
export async function writeInstallChoices(choices: InstallChoices): Promise<void> {
  const body: Record<string, boolean> = {};
  if (!choices.codex) body.codex = false;
  if (!choices.cursor) body.cursor = false;
  if (choices.copilot === false) body.copilot = false;
  if (choices.gemini === false) body.gemini = false;
  if (choices.opencode === false) body.opencode = false;
  if (choices.antigravity === false) body.antigravity = false;
  try {
    await ensureConfigDir(harborDir());
    await writeFileAtomic(installChoicesFile(), `${JSON.stringify(body, null, 2)}\n`);
  } catch {
    // Best effort, on purpose. See above.
  }
}

/**
 * The argv `harbor update` must re-run `init` with.
 *
 * Always starts with `init`, so a caller spawns `<binary> ...initArgv(choices)`
 * and cannot forget the verb. Always `--no-import-rules`: an update re-runs `init`
 * to re-point the hooks, and sending a repo's rules files is not part of that. Only a
 * person running `init` is asked.
 */
export function initArgv(choices: InstallChoices): readonly string[] {
  const argv = ['init'];
  if (!choices.codex) argv.push('--no-codex');
  if (!choices.cursor) argv.push('--no-cursor');
  if (choices.copilot === false) argv.push('--no-copilot');
  if (choices.gemini === false) argv.push('--no-gemini');
  if (choices.opencode === false) argv.push('--no-opencode');
  if (choices.antigravity === false) argv.push('--no-antigravity');
  argv.push('--no-import-rules');
  return argv;
}
