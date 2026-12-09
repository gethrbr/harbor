// `npm run km:dev-data` posts made-up data through the local sign-in, so it
// must refuse the real ~/.harbor. Every home here is a made-up path or a
// scratch folder; nothing reads or writes the real home.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { checkDevDataHome } from '../knowledge/dev-data-guard.js';

const HOME = '/scratch/home';

describe('km:dev-data guard', () => {
  it('refuses when HARBOR_HOME is not set, even with a scratch HARBOR_DATA_DIR', () => {
    for (const env of [{}, { HARBOR_HOME: '  ' }, { HARBOR_DATA_DIR: '/scratch/data' }]) {
      const result = checkDevDataHome(env, HOME);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain('HARBOR_HOME is not set');
        expect(result.message).toContain('HARBOR_HOME=/tmp/harbor-dev npm run km:dev-data -w harborloop');
      }
    }
  });

  it('refuses the real ~/.harbor and anything inside it, however it is written', () => {
    for (const harborHome of [`${HOME}/.harbor`, `${HOME}/.harbor/`, `${HOME}/x/../.harbor`, `${HOME}/.harbor/sub`]) {
      const result = checkDevDataHome({ HARBOR_HOME: harborHome }, HOME);
      expect(result.ok, harborHome).toBe(false);
      if (!result.ok) expect(result.message).toContain('is your own ~/.harbor');
    }
  });

  it('runs on a scratch home outside ~/.harbor', () => {
    for (const harborHome of ['/tmp/harbor-dev', `${HOME}/.harbor-dev`, `${HOME}/scratch/.harbor`]) {
      expect(checkDevDataHome({ HARBOR_HOME: harborHome }, HOME)).toEqual({ ok: true, harborHome });
    }
  });
});

describe('the km:dev-data script', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'km-dev-data-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it('exits before reading any sign-in when HARBOR_HOME is not set', () => {
    const cliRoot = fileURLToPath(new URL('../..', import.meta.url));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: scratch };
    delete env['HARBOR_HOME'];
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/km-dev-data.mjs'], {
      cwd: cliRoot,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('km:dev-data stopped');
    expect(run.stdout).toBe('');
  }, 60_000);
});
