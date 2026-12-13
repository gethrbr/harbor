/**
 * To fix, with real clicks: apply, undo and skip, each checked on disk, in
 * what the CLI reads back, and in the counts the sidebar and page show.
 */
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  answerSheets,
  appliedCount,
  cliPlacesOf,
  fileText,
  harbor,
  launchApp,
  openChanges,
  resetFixtures,
  takeSheets,
  undoNewest,
  type RunningApp,
} from '../harness/app';

let running: RunningApp;

const NAMED = 'Prefer named exports over default exports.';
const KEEP_ONE = 'Keep the copy in CLAUDE.md';
const READ_AGENTS = 'Make Claude read AGENTS.md';

test.beforeAll(async () => {
  await resetFixtures();
  running = await launchApp();
});

test.beforeEach(async () => {
  await resetFixtures();
});

test.afterAll(async () => {
  await running?.close();
});

async function openFix(): Promise<void> {
  await running.page.goto(`${running.env.webOrigin}/fix`);
  await expect(running.page.getByRole('heading', { name: 'To fix', level: 1 })).toBeVisible();
}

/** The number on the sidebar's To fix link (0 when it shows none). */
async function sidebarCount(): Promise<number> {
  const label = (await running.page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^To fix/ }).textContent()) ?? '';
  const match = /(\d+)/.exec(label);
  return match ? Number(match[1]) : 0;
}

/** "5 things to fix, in 3 groups." as 5. */
async function pageCount(): Promise<number> {
  const text = (await running.page.getByText(/things? to fix/).first().textContent()) ?? '';
  const match = /(\d+) things? to fix/.exec(text);
  return match ? Number(match[1]) : 0;
}

test('apply "Written twice": the copy leaves style.mdc, CLAUDE.md keeps it, counts drop; Undo puts it back and counts return', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const mdc = join(env.repos.api, '.cursor', 'rules', 'style.mdc');
  const claudeMd = join(env.repos.api, 'CLAUDE.md');
  const mdcBefore = fileText(mdc);
  const claudeBefore = fileText(claudeMd);
  await openFix();
  await expect.poll(pageCount).toBeGreaterThan(0);
  const before = await pageCount();
  expect(await sidebarCount()).toBe(before);

  await page.getByRole('list', { name: 'Things to fix' }).getByRole('button', { name: KEEP_ONE }).click();
  await expect.poll(() => fileText(mdc)).not.toContain(NAMED);
  expect(fileText(claudeMd)).toBe(claudeBefore);
  expect(await cliPlacesOf(NAMED)).toEqual([claudeMd]);
  await expect.poll(pageCount).toBe(before - 1);
  await expect.poll(sidebarCount).toBe(before - 1);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(mdc)).toBe(mdcBefore);
  expect(await cliPlacesOf(NAMED)).toEqual([mdc, claudeMd].sort());
  await openFix();
  await expect.poll(pageCount).toBe(before);
  await expect.poll(sidebarCount).toBe(before);
});

test('apply "A file an agent never reads": CLAUDE.md gets one line at the top and nothing else; Undo takes it out', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const claudeMd = join(env.repos.api, 'CLAUDE.md');
  const before = fileText(claudeMd);
  await openFix();
  await page.getByRole('list', { name: 'Things to fix' }).getByRole('button', { name: READ_AGENTS }).click();
  await expect.poll(() => fileText(claudeMd)).not.toBe(before);
  const after = fileText(claudeMd);
  expect(after).toContain('AGENTS.md');
  expect(after.endsWith(before)).toBe(true);
  expect(after.slice(0, after.length - before.length).trim().split('\n')).toHaveLength(1);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(claudeMd)).toBe(before);
});

test('Cancel on the sheet: nothing is written and the card stays', async () => {
  const { page, env } = running;
  const mdc = join(env.repos.api, '.cursor', 'rules', 'style.mdc');
  const mdcBefore = fileText(mdc);
  await openFix();
  const before = await pageCount();
  await takeSheets(running);
  await answerSheets(running, 'Cancel');
  await page.getByRole('list', { name: 'Things to fix' }).getByRole('button', { name: KEEP_ONE }).click();
  await expect.poll(async () => (await takeSheets(running)).length).toBe(1);
  expect(fileText(mdc)).toBe(mdcBefore);
  await expect(page.getByRole('list', { name: 'Things to fix' }).getByRole('button', { name: KEEP_ONE })).toBeVisible();
  expect(await pageCount()).toBe(before);
});

// Skip once only moved the pane, so the card stayed and no count moved
// (decided 2026-12-09). It takes the card off the list on the server now.
test('Skip takes the card off the list: no file changes, counts drop, it stays off after a reload, and Undo or the CLI put it back', async () => {
  const { page, env } = running;
  const mdc = join(env.repos.api, '.cursor', 'rules', 'style.mdc');
  const claudeMd = join(env.repos.api, 'CLAUDE.md');
  const mdcBefore = fileText(mdc);
  const claudeBefore = fileText(claudeMd);
  // The card's row: with the pane open the row keeps its words and the pane
  // holds the buttons, so the row itself says whether the card is listed.
  const keepOne = page.getByRole('list', { name: 'Things to fix' }).getByRole('button', { name: /^Written twice / });
  const decision = page.getByRole('region', { name: 'Decision' });
  const skipIt = async (): Promise<void> => {
    await page.getByRole('button', { name: /^Written twice / }).click();
    await expect(decision).toBeVisible();
    await decision.getByRole('button', { name: 'Skip' }).click();
  };
  await openFix();
  await expect.poll(pageCount).toBeGreaterThan(1);
  const before = await pageCount();
  await takeSheets(running);

  await skipIt();
  // The pane moves to the next card; nothing was asked or written.
  await expect(decision).not.toContainText('Written twice');
  await expect(decision).toContainText(`of ${before - 1}`);
  expect(await takeSheets(running)).toHaveLength(0);
  await expect(keepOne).toHaveCount(0);
  await expect.poll(pageCount).toBe(before - 1);
  await expect.poll(sidebarCount).toBe(before - 1);
  expect(fileText(mdc)).toBe(mdcBefore);
  expect(fileText(claudeMd)).toBe(claudeBefore);
  expect(await harbor(['needs', 'skipped'])).toContain('1 card skipped.');

  // The toast's Undo puts it back.
  await page.locator('[data-sonner-toast]').getByRole('button', { name: 'Undo' }).click();
  await expect(keepOne).toBeVisible();
  await expect.poll(pageCount).toBe(before);
  await expect.poll(sidebarCount).toBe(before);

  // Skipped again, it stays off after a reload; the CLI puts it back.
  await skipIt();
  await expect.poll(pageCount).toBe(before - 1);
  await openFix();
  await expect.poll(pageCount).toBe(before - 1);
  await expect(keepOne).toHaveCount(0);
  expect(await harbor(['needs', 'unskip', '1'])).toMatch(/^Back in harbor needs: /);
  await openFix();
  await expect.poll(pageCount).toBe(before);
  await expect(keepOne).toBeVisible();
  expect(fileText(mdc)).toBe(mdcBefore);
  expect(fileText(claudeMd)).toBe(claudeBefore);
});
