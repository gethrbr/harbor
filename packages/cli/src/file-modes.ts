// The permission bits an agent's config file had before Harbor first rewrote it.
//
// Every agent config write goes through `writeFileAtomic`, which lands the file
// at 0600, because those files carry Harbor's bearer. That is right while Harbor is
// installed and wrong after `uninstall`: a `settings.json` or `hooks.json` the user
// kept at 0644 would stay 0600. So the first time Harbor rewrites a file of the
// user's, its old mode is written down here, and `uninstall` puts it back once
// Harbor's entries are out.

import { chmod, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';

import { readIfExists, updateFileLocked } from './lock.js';
import { harborDir } from './paths.js';

/** `~/.harbor/original-modes.json`: config path → the mode it had before Harbor. */
export function originalModesFile(): string {
  return join(harborDir(), 'original-modes.json');
}

type Modes = Record<string, number>;

function parseModes(text: string): Modes {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(
        (entry): entry is [string, number] => typeof entry[1] === 'number'
      )
    );
  } catch {
    return {};
  }
}

/**
 * Write down `path`'s mode before a Harbor write changes it. The first note wins,
 * so a file Harbor has already set to 0600 is never recorded as the user's choice.
 *
 * Never throws: a file not there yet has no mode to keep, and a note that fails
 * costs one file's mode at uninstall, never an install.
 */
export async function noteOriginalMode(path: string): Promise<void> {
  // Only a file of this home is recorded in this home's Harbor folder. A caller
  // writing another home's config (a test's scratch dir, `--home`) would otherwise
  // leave its paths in the real record.
  const inside = relative(homedir(), path);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return;
  try {
    const mode = (await stat(path)).mode & 0o777;
    if (mode === 0o600) return;
    await updateFileLocked(originalModesFile(), (existing) => {
      const modes = parseModes(existing);
      if (path in modes) return existing;
      return `${JSON.stringify({ ...modes, [path]: mode }, null, 2)}\n`;
    });
  } catch {
    // See above.
  }
}

/**
 * Put the noted mode back on each of `cleaned` that has one. Returns the paths restored.
 *
 * Only files the caller has emptied of Harbor's bearer. A file whose teardown
 * failed still holds the token, and its old 0644 would hand that token to every
 * account on the machine. So the caller names the files it cleaned, and every other
 * noted file stays at 0600.
 */
export async function restoreOriginalModes(cleaned: ReadonlySet<string>): Promise<string[]> {
  const modes = parseModes(await readIfExists(originalModesFile()).catch(() => ''));
  const restored: string[] = [];
  for (const [path, mode] of Object.entries(modes)) {
    if (!cleaned.has(path)) continue;
    try {
      await chmod(path, mode);
      restored.push(path);
    } catch {
      // Gone since, or not ours to chmod any more: nothing to put back.
    }
  }
  return restored;
}
