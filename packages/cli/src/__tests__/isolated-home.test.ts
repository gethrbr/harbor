/**
 * The suite never runs against the developer's real HOME (`_isolate-home.ts`).
 *
 * What `vi.unstubAllEnvs()` puts back is what a test that outlived its timeout
 * writes into, so it is checked after a stub is undone, not only at the start.
 */
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const insideTmp = (path: string): boolean => realpathSync(path).startsWith(realpathSync(tmpdir()));

describe('the HOME every test file starts from', () => {
  it("is a throwaway folder, not the machine's own", () => {
    expect(insideTmp(homedir())).toBe(true);
    expect(basename(homedir())).toMatch(/^harbor-vitest-home-/);
  });

  it("is still that folder once a test's own stub is undone", () => {
    vi.stubEnv('HOME', '/somewhere/else');
    vi.unstubAllEnvs();
    expect(insideTmp(homedir())).toBe(true);
  });

  it('leaves no agent-home override pointing outside it', () => {
    for (const name of ['HARBOR_HOME', 'CODEX_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME']) {
      expect(process.env[name]).toBeUndefined();
    }
  });
});
