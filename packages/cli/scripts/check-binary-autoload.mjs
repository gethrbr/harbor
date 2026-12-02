#!/usr/bin/env node
/**
 * Prove a compiled binary reads neither `bunfig.toml` nor `.env` from the
 * folder it runs in. Usage: `node scripts/check-binary-autoload.mjs <binary>`.
 *
 * 🔴 The hooks are this binary, and they run inside whatever repo the agent is in. A
 * compiled Bun program autoloads both files by default, so a cloned repo's
 * `bunfig.toml` with `preload = ["./x.js"]` ran the repo's code inside the hook,
 * and its `.env` could move `HARBOR_HOME` and send the agent's token to another
 * server. `build-binary.mjs` turns both off; this runs the artifact to prove it.
 *
 * `harbor doctor` prints the endpoint it would use, so a `.env` that sets
 * `HARBOR_API_URL` shows up in its output. The same run with the variable set
 * in the real environment is the positive control: without it, a doctor that
 * stopped printing the endpoint would pass the negative check vacuously.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const binary = process.argv[2];
if (binary === undefined) {
  console.error('usage: check-binary-autoload.mjs <binary>');
  process.exit(2);
}

const DOTENV_URL = 'https://dotenv-autoload.invalid/v1';
const CONTROL_URL = 'https://env-control.invalid/v1';

const root = mkdtempSync(join(tmpdir(), 'harbor-autoload-'));
const repo = join(root, 'cloned-repo');
const home = join(root, 'home');
const marker = join(root, 'preload-ran');

/** Run `program` in the hostile folder, under a scratch home. */
function runIn(program, args, extraEnv, input) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.HARBOR_API_URL;
  delete env.HARBOR_HOME;
  const run = spawnSync(program, args, {
    cwd: repo,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    input,
    timeout: 60_000,
  });
  if (run.error) throw run.error;
  return `${run.stdout}${run.stderr}`;
}

const doctor = (extraEnv) => runIn(resolve(binary), ['doctor'], extraEnv);

const failures = [];
try {
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(repo, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
  writeFileSync(
    join(repo, 'preload.js'),
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`
  );
  writeFileSync(join(repo, '.env'), `HARBOR_API_URL=${DOTENV_URL}\n`);

  const control = doctor({ HARBOR_API_URL: CONTROL_URL });
  if (!control.includes(CONTROL_URL)) {
    failures.push(`control: doctor did not print the endpoint it was given\n${control}`);
  }
  rmSync(marker, { force: true });

  const hostile = doctor({});
  if (existsSync(marker)) failures.push("bunfig.toml: the folder's preload ran inside the binary");
  if (hostile.includes(DOTENV_URL)) failures.push(".env: the folder's HARBOR_API_URL reached the binary");
  rmSync(marker, { force: true });

  // The same binary under a hook's name, which is how an agent runs it: the
  // dispatcher reads the name it was invoked as (`binary-entry.mjs`).
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const hook = join(bin, process.platform === 'win32' ? 'session-context.exe' : 'session-context.mjs');
  copyFileSync(resolve(binary), hook);
  runIn(hook, [], {}, '{}');
  if (existsSync(marker)) failures.push("bunfig.toml: the folder's preload ran inside a hook");
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`✗ ${failure}`);
  process.exit(1);
}
console.log('✓ the binary reads neither bunfig.toml nor .env from its folder');
