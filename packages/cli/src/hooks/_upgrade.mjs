// "Update available!" - the terminal half.
//
// Reads a verdict, never computes one. `src/cli-release.ts` (run by the daily
// job) asks the npm registry, compares, and writes `cli-release.json`. This module
// notices that file says `behind: true` and hands back one line; version
// arithmetic on the prompt path would be wrong on machines we cannot see.
//
// It rides the `systemMessage` field recall already sends, which Claude Code and
// Codex render and Cursor discards (`hooks/_receipt.mjs`). It shows on every
// prompt until the machine updates; `init` marks the verdict current
// (`settleCliRelease`). Any error is `null`.
// Runs in the user's Node: built-ins and `./_printable.mjs` only.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { printable } from './_printable.mjs';

/** Mirrors `paths.ts#cliReleaseFile`. */
const RELEASE_BASENAME = 'cli-release.json';

/**
 * Render the line, given a verdict. Exported for the render tests, which should
 * not have to build a filesystem to assert on copy.
 *
 * The shape matches what agents already print for themselves
 * (`Update available! Run: …`). Yellow with the command in bold, because the host
 * draws hook lines grey and a grey line reads as a log. Only Claude Code and
 * Codex are sent it (`receiptCapable`). `NO_COLOR` keeps it plain.
 *
 * Those codes are the only ones it prints: the version came off the registry, so
 * it and the command are cleaned before they are wrapped.
 */
export function renderUpgradeNotice(release) {
  if (release === null || typeof release !== 'object') return null;
  if (release.behind !== true) return null;
  const latest = typeof release.latest === 'string' ? printable(release.latest) : '';
  const command = typeof release.command === 'string' ? printable(release.command) : '';
  if (latest === '' || command === '') return null;
  const noColor = typeof process.env.NO_COLOR === 'string' && process.env.NO_COLOR !== '';
  if (noColor) return `⚓ harbor ${latest} is available. Run: ${command}`;
  return `\u001b[33m⚓ harbor ${latest} is available. Run: \u001b[1m${command}\u001b[0m`;
}

/**
 * The update line for this turn, or `null`.
 *
 * @param harborDir `HARBOR_DIR` from `_shared.mjs`, passed in so the two never
 *   disagree about which home is in play.
 */
export function upgradeNotice(harborDir) {
  let release;
  try {
    release = JSON.parse(readFileSync(join(harborDir, RELEASE_BASENAME), 'utf8'));
  } catch {
    // No daily job has run here yet, or the file is mid-write. Nothing to say.
    return null;
  }
  return renderUpgradeNotice(release);
}
