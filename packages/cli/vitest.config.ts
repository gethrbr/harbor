import { readFileSync } from 'node:fs';

import { defineConfig } from 'vitest/config';

interface KnownFailures {
  readonly files: Record<string, string>;
}

/**
 * The test files that still fail on Windows (`windows-known-failures.json`, each with
 * why). On Windows `npm test` leaves them out, so the windows-latest CI job gates every
 * other file. `HARBOR_WINDOWS_KNOWN_FAILURES=only` runs just them (CI's step that may
 * fail), `=all` runs everything. Other systems always run everything.
 */
function windowsSelection(): { include: string[]; exclude: string[] } {
  const all = ['src/__tests__/**/*.test.ts'];
  if (process.platform !== 'win32') return { include: all, exclude: [] };
  const mode = process.env['HARBOR_WINDOWS_KNOWN_FAILURES'] ?? 'skip';
  if (mode === 'all') return { include: all, exclude: [] };
  const known = JSON.parse(readFileSync(new URL('./windows-known-failures.json', import.meta.url), 'utf8')) as KnownFailures;
  const files = Object.keys(known.files).map((name) => `src/__tests__/${name}`);
  return mode === 'only' ? { include: files, exclude: [] } : { include: all, exclude: files };
}

const selection = windowsSelection();

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: selection.include,
    exclude: ['**/node_modules/**', ...selection.exclude],
    // Before any test file: a test that times out must never finish in the real
    // HOME. See the file.
    setupFiles: ['src/__tests__/_isolate-home.ts'],
    // Half the cores, not one worker per core. Many tests spawn hook processes of
    // their own, so a worker per core put load 55 on 12 cores and 32 tests ran past
    // their time limits (2026-12-07). Here, not in the npm script, so `npx vitest`
    // gets it too.
    maxWorkers: '50%',
  },
});
