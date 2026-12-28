/**
 * What a first-time walk through the app found hard to read (2026-12-09):
 * each row names the right file, and no name or button is cut past use.
 */
import { expect, test, type Locator } from '@playwright/test';

import { launchApp, resetFixtures, type RunningApp } from '../harness/app';

let running: RunningApp;

test.beforeAll(async () => {
  await resetFixtures();
  running = await launchApp();
});

test.afterAll(async () => {
  await running?.close();
});

/** Whether a box shows all of its text (nothing cut with an ellipsis). */
async function whole(box: Locator): Promise<boolean> {
  return box.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
}

test("Rules files names OpenCode's global AGENTS.md by its own folder, not Codex's", async () => {
  const { page, env } = running;
  await page.goto(`${env.webOrigin}/knowledge?view=table`);
  const row = page.getByRole('listitem').filter({ hasText: 'Ask before deleting any file.' }).first();
  await expect(row).toContainText('.config/opencode/AGENTS.md');
  await expect(row).not.toContainText('.codex/AGENTS.md');
});

test("To fix: a shared rule's copies say their file, and the pane's button stays inside the pane", async () => {
  const { page, env } = running;
  await page.goto(`${env.webOrigin}/fix`);
  // Any "Only some agents get it" card: an earlier run may have skipped one.
  await page.getByText(/don't reach every agent\.$/).first().click();
  const pane = page.locator('aside').filter({ hasText: /don't reach every agent\. Send/ }).first();
  await expect(pane).toBeVisible();
  // Each copy of a rule says its file ("CLAUDE.md", "style.mdc", a path from home).
  await expect(pane.getByText(/^\S*\.(md|mdc)$/).first()).toBeVisible();
  const send = pane.getByRole('button', { name: /^Send them to/ });
  const paneBox = await pane.boundingBox();
  const sendBox = await send.boundingBox();
  expect(paneBox && sendBox).toBeTruthy();
  if (paneBox && sendBox) {
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width + 1);
  }
});

test('Projects shows each project name whole', async () => {
  const { page, env } = running;
  await page.goto(`${env.webOrigin}/projects`);
  for (const name of ['shop-api', 'shop-web']) {
    const cell = page.getByTitle(name, { exact: true }).first();
    await expect(cell).toBeVisible();
    expect(await whole(cell)).toBe(true);
  }
});

test('Who gets what names a file inside its project, whole', async () => {
  const { page, env } = running;
  await page.goto(`${env.webOrigin}/coverage`);
  const style = page.getByRole('row').filter({ hasText: '.cursor/rules/style.mdc' }).first();
  await expect(style).toContainText('shop-api');
  expect(await whole(style.getByText('.cursor/rules/style.mdc', { exact: true }))).toBe(true);
});
