// Names the development Electron "Harbor", so `electron .` shows Harbor in the
// Dock and the Cmd-Tab switcher, not "Electron". The packaged app is already
// Harbor (electron-builder's productName); this is for the dev line only.
//
// The Dock reads the name from Electron.app's own Info.plist (CFBundleName and
// CFBundleDisplayName), which app.setName cannot change. This sets both with
// plutil. It touches nothing outside node_modules/electron, runs only on macOS,
// and does nothing when the names are already right, so it can run on every
// install and every start.
//
//   node scripts/dev-name.mjs [path/to/Info.plist]

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEV_NAME = 'Harbor';
const KEYS = ['CFBundleName', 'CFBundleDisplayName'];

const here = dirname(fileURLToPath(import.meta.url));
const electronDir = resolve(here, '..', 'node_modules', 'electron');
export const DEV_PLIST = join(electronDir, 'dist', 'Electron.app', 'Contents', 'Info.plist');

function read(plist, key) {
  try {
    return execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim();
  } catch {
    return null; // The key is not there.
  }
}

/**
 * Sets the bundle names in `plist` to "Harbor". Returns the keys it changed (none
 * when they already say Harbor). `allowOutside` is for tests, which use a temp plist.
 */
export function nameDevApp(plist = DEV_PLIST, { allowOutside = false } = {}) {
  if (!allowOutside && !resolve(plist).startsWith(electronDir + sep)) {
    throw new Error(`dev-name: ${plist} is not inside node_modules/electron, so it was left alone.`);
  }
  const changed = [];
  for (const key of KEYS) {
    if (read(plist, key) === DEV_NAME) continue;
    execFileSync('plutil', ['-replace', key, '-string', DEV_NAME, plist]);
    changed.push(key);
  }
  return changed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plist = process.argv[2] ?? DEV_PLIST;
  if (process.platform !== 'darwin') {
    process.exit(0);
  }
  if (!existsSync(plist)) {
    // No Electron installed yet (or not on this platform's layout): nothing to name.
    process.exit(0);
  }
  try {
    const changed = nameDevApp(plist);
    if (changed.length > 0) console.log(`dev-name: the dev Electron is now named ${DEV_NAME}.`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
