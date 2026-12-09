/** Where the e2e rig lives and where a run's scratch account goes. */
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const E2E_DIR = resolve(here, '..');
export const DESKTOP_DIR = resolve(E2E_DIR, '..');
export const REPO_ROOT = resolve(DESKTOP_DIR, '..', '..');
export const RIG_DIR = join(E2E_DIR, 'rig');
export const CLI = join(REPO_ROOT, 'packages', 'cli', 'dist', 'index.js');

/**
 * The run's scratch folder: `E2E_WORK`, else one fixed folder beside the
 * checkout. Read at call time, so a test that sets it is honoured.
 */
export function workDir(): string {
  return process.env['E2E_WORK'] ?? join(homedir(), 'harbor-km-e2e', 'e2e-run');
}
