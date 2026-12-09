/**
 * End-to-end tests of the desktop app: the real Electron app, driven by real
 * clicks, against a whole scratch Mac account with its own Harbor app
 * (`rig/setup.sh`). Each test checks the files on disk and what the `harbor`
 * CLI reports, not only the page.
 *
 *   cd packages/desktop && npm run e2e
 *   E2E_KEEP=1 npm run e2e        keep the scratch folder afterwards
 *
 * One worker: the tests share one scratch account and one app.
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list']],
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  outputDir: './results',
});
