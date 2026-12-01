import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'harbor-vitest-home-'));

process.env.HOME = home;
process.env.USERPROFILE = home;
for (const name of ['HARBOR_HOME', 'CODEX_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME']) {
  delete process.env[name];
}
