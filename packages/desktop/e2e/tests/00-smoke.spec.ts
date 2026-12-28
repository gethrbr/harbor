/**
 * The app opens on the scratch account, signed in, shows the sidebar, and the
 * scan finds the fixture repos' rules.
 */
import { expect, test } from '@playwright/test';

import { launchApp, waitForScan, type RunningApp } from '../harness/app';

let running: RunningApp;

test.beforeAll(async () => {
  running = await launchApp();
});

test.afterAll(async () => {
  await running?.close();
});

test('opens signed in, with the sidebar and the fixture rules', async () => {
  const { page } = running;
  await expect(page.getByRole('navigation').first()).toBeVisible();
  await waitForScan(page);
  await page.goto(`${running.env.webOrigin}/knowledge`);
  await expect(page.getByRole('complementary', { name: 'Vault explorer' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('searchbox', { name: 'Search vault' }).fill('vitest');
  await expect(page.getByText('Use vitest, never jest.').first()).toBeVisible({ timeout: 60_000 });
});
