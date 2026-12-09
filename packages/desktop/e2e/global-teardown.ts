/** Stops what the rig started and removes the scratch folder (`rig/teardown.sh`). */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { RIG_DIR, workDir } from './harness/paths';

export default function globalTeardown(): void {
  if (process.env['E2E_REUSE'] === '1') return;
  execFileSync(join(RIG_DIR, 'teardown.sh'), [workDir()], { stdio: 'inherit' });
}
