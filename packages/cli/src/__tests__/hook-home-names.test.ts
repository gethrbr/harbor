import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
// point of the test is to exercise the FILE the hook actually executes.
import { homeNameCounts } from '../../hooks/_action-command.mjs';

const HOOKS = fileURLToPath(new URL('../hooks/', import.meta.url));

/** The first path segment of each `join(HARBOR_DIR, '...')` and `${HARBOR_DIR}/...` in the hooks. */
function namesTheHooksKeep(): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(HOOKS).filter((f) => f.endsWith('.mjs'))) {
    const text = readFileSync(join(HOOKS, file), 'utf8');
    const aliases = new Set(['HARBOR_DIR']);
    for (const m of text.matchAll(/\b(\w+)\s*=\s*HARBOR_DIR\b/g)) aliases.add(m[1]);
    for (const alias of aliases) {
      for (const m of text.matchAll(new RegExp(`join\\(\\s*${alias}\\s*,\\s*'([^']+)'`, 'g'))) names.add(m[1].split('/')[0]);
      for (const m of text.matchAll(new RegExp(`\\$\\{${alias}\\}/([^\`/'"\\s]+)`, 'g'))) names.add(m[1]);
    }
  }
  return [...names].sort();
}

describe('the names at the top of Harbor\'s home', () => {
  it('finds the names the hooks keep there (the scan still works)', () => {
    const names = namesTheHooksKeep();
    expect(names).toContain('synced-origins.json');
    expect(names).toContain('guardrails-refreshed-at');
    // Kept through an alias of HARBOR_DIR: the scan must reach them.
    expect(names).toContain('daily-at');
    expect(names.length).toBeGreaterThan(15);
  });

  it('counts every one of them as a write before it exists', () => {
    const missed = namesTheHooksKeep().filter((name) => !homeNameCounts(name));
    expect(missed, 'add these to HOME_NAMES in _action-command.mjs').toEqual([]);
  });

  it('does not count an ordinary word', () => {
    for (const word of ['ci', 'pkg', 'scripts.prepare', 'x', '.v', 'migrate', 'dist']) {
      expect(homeNameCounts(word), word).toBe(false);
    }
  });

  it('counts a guard name in any case, and any word that is not a plain name', () => {
    for (const word of [
      'ALLOW-ONCE.JSON', 'Allow-Once.Json', 'LOCKS', 'Server', 'INSTALL-SECRET',
      'require("fs").renameSync("bin","x")', "import shutil; shutil.rmtree('bin')",
      "allow-once.js''on", 'allow-once.js""on', 'allow-once.js\\on', 'allow-once.{json,json}',
      'A=allow-once.json', 'action-shadow.on',
    ]) {
      expect(homeNameCounts(word), word).toBe(true);
    }
  });
});
