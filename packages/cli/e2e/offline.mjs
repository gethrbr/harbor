#!/usr/bin/env node
// The offline gate - every suite that needs no backend and no install.
//
// Runs them all and aggregates, rather than `a.mjs && b.mjs`. The chain form
// hides the tail: a red suite stops the ones after it, so their own breakage
// stays invisible. A gate should tell you everything that is wrong in one pass.
//
// Exit code is the worst of the suites: 0 all green, 1 assertions failed,
// 3 an environment precondition was missing.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITES = [
  'heal.e2e.mjs',
  'install.e2e.mjs',
  'hooks.e2e.mjs',
  // The browser sign-in's suite: only where that sign-in is, so not in the open-source copy.
  'login.e2e.mjs',
  'capture.e2e.mjs',
  'uninstall.e2e.mjs',
].filter((suite) => existsSync(join(HERE, suite)));

const run = (script) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HERE, script)], { stdio: 'inherit' });
    child.on('close', (status) => resolve(status ?? 1));
  });

const results = [];
for (const suite of SUITES) results.push([suite, await run(suite)]);

const failed = results.filter(([, status]) => status !== 0);
console.log('\n════════ OFFLINE GATE ════════');
for (const [suite, status] of results) {
  console.log(`  ${status === 0 ? '✓' : '✗'} ${suite}${status === 0 ? '' : `  (exit ${status})`}`);
}
console.log(`════════ ${results.length - failed.length}/${results.length} suites green ════════\n`);

process.exit(failed.length === 0 ? 0 : Math.max(...failed.map(([, status]) => status)));
