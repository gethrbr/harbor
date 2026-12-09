/**
 * Builds the desktop app, then starts the scratch account (`rig/setup.sh`).
 * A folder left by a run that crashed is torn down first.
 *
 *   E2E_REUSE=1   use the account a kept run left (`E2E_KEEP=1`), as it is
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { DESKTOP_DIR, RIG_DIR, workDir } from './harness/paths';

export default function globalSetup(): void {
  const work = workDir();
  if (process.env['E2E_REUSE'] === '1' && existsSync(join(work, 'env.json'))) return;
  if (existsSync(work)) execFileSync(join(RIG_DIR, 'teardown.sh'), [work], { stdio: 'inherit' });
  execFileSync('npm', ['run', 'build'], { cwd: DESKTOP_DIR, stdio: 'inherit' });
  execFileSync(join(RIG_DIR, 'setup.sh'), [work], { stdio: 'inherit' });
}
