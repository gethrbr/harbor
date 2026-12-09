/**
 * A To fix apply survives the page leaving: the app writes the file and tells
 * Harbor itself, so a reload or a click away between the write and its report
 * still leaves a Changes row whose Undo puts the file back exactly.
 */
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { appliedCount, fileText, launchApp, openChanges, resetFixtures, undoNewest, type RunningApp } from '../harness/app';

let running: RunningApp;

const NAMED = 'Prefer named exports over default exports.';
const KEEP_ONE = 'Keep the copy in CLAUDE.md';
const PAGE_REPORT = '**/knowledge/findings/*/applied';

test.beforeAll(async () => {
  await resetFixtures();
  running = await launchApp();
});

test.afterAll(async () => {
  await running?.close();
});

test('apply, then leave the page before it could report: Changes still lists it, and Undo restores the file exactly', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const mdc = join(env.repos.api, '.cursor', 'rules', 'style.mdc');
  const claudeMd = join(env.repos.api, 'CLAUDE.md');
  const mdcBefore = fileText(mdc);
  const claudeBefore = fileText(claudeMd);

  await page.goto(`${env.webOrigin}/fix`);
  await expect(page.getByRole('heading', { name: 'To fix', level: 1 })).toBeVisible();
  // The page's own report never arrives, as when it is reloaded mid-way.
  let pageReports = 0;
  await page.route(PAGE_REPORT, async (route) => {
    pageReports += 1;
    await route.abort();
  });

  await page.getByRole('list', { name: 'Things to fix' }).getByRole('button', { name: KEEP_ONE }).click();
  await expect.poll(() => fileText(mdc), { timeout: 30_000 }).not.toContain(NAMED);
  await page.goto(`${env.webOrigin}/`);
  await page.unroute(PAGE_REPORT);
  expect(pageReports).toBe(0);
  expect(fileText(claudeMd)).toBe(claudeBefore);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(mdc)).toBe(mdcBefore);
  expect(fileText(claudeMd)).toBe(claudeBefore);
});
