/**
 * Memory (what Claude Code saves on its own), with real clicks: each action is checked
 * in the memory files on disk and in what the CLI reads back.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  answerSheets,
  appliedCount,
  cliItems,
  fileText,
  launchApp,
  openChanges,
  resetFixtures,
  sidePane,
  takeSheets,
  undoNewest,
  type RunningApp,
  knowledgeList,
} from '../harness/app';

let running: RunningApp;

const STRIPE = 'the payments service is Stripe';
const STAGING = 'staging deploys run from the main branch';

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

function memoryDir(): string {
  const slug = running.env.repos.api.replace(/[/.]/g, '-');
  return join(running.env.home, '.claude', 'projects', slug, 'memory');
}

async function openNotes(): Promise<void> {
  await running.page.goto(`${running.env.webOrigin}/knowledge?view=table&type=notes`);
  await expect(running.page.getByRole('region', { name: 'Agent memory' })).toBeVisible();
}

function noteRow(text: string): ReturnType<RunningApp['page']['getByRole']> {
  return knowledgeList(running.page).getByRole('button', { name: text, exact: true });
}

/** The note rows' names, top to bottom. */
async function noteOrder(): Promise<string[]> {
  const rows = knowledgeList(running.page)
    .getByRole('listitem')
    .filter({ has: running.page.getByRole('checkbox', { name: /^Pick "/ }) });
  const names: string[] = [];
  for (const row of await rows.all()) {
    const label = await row.getByRole('checkbox').getAttribute('aria-label');
    names.push((label ?? '').replace(/^Pick "/, '').replace(/"$/, ''));
  }
  return names;
}

test('both notes are listed, and Changed sorts them by date, newest first', async () => {
  await openNotes();
  await expect(noteRow(STRIPE)).toBeVisible();
  await expect(noteRow(STAGING)).toBeVisible();
  const sort = running.page.getByRole('button', { name: /^Changed/ });
  await sort.click();
  await expect.poll(noteOrder).toEqual([STRIPE, STAGING]);
  await sort.click();
  await expect.poll(noteOrder).toEqual([STAGING, STRIPE]);
});

test('edit a note: only its description line changes, the frontmatter stays whole, and Undo puts the file back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const after = 'the payments service is Stripe, in test mode outside production';
  const file = join(memoryDir(), 'stripe.md');
  const index = join(memoryDir(), 'MEMORY.md');
  const before = fileText(file);
  const indexBefore = fileText(index);
  await openNotes();
  await noteRow(STRIPE).click();
  const pane = sidePane(page);
  await takeSheets(running);
  await pane.getByRole('textbox').first().fill(after);
  await pane.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => fileText(file)).toContain(after);
  expect(await takeSheets(running)).toHaveLength(1);
  // Found by this suite (2026-12-08, fixed): the edit used to fold `---`,
  // `name:` and `description:` onto one line, breaking the note for Claude Code.
  expect(fileText(file)).toBe(before.replace(`description: ${STRIPE}`, `description: ${after}`));
  expect((await cliItems()).some((item) => item.text === after)).toBe(true);
  expect(fileText(index)).toBe(indexBefore);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(file)).toBe(before);
  await expect.poll(() => fileText(index)).toBe(indexBefore);
});

test('Delete a note asks first (Cancel keeps it), then removes the file and its index line; Undo brings both back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const file = join(memoryDir(), 'stripe.md');
  const index = join(memoryDir(), 'MEMORY.md');
  const before = fileText(file);
  const indexBefore = fileText(index);
  await openNotes();

  // Cancel in the app's own question.
  await page.getByRole('button', { name: `Manage: ${STRIPE}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: /cancel|keep/i }).first().click();
  expect(existsSync(file)).toBe(true);

  // Yes in the app, then Cancel on the native sheet: still nothing written.
  await page.getByRole('button', { name: `Manage: ${STRIPE}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await takeSheets(running);
  await answerSheets(running, 'Cancel');
  await page.getByRole('alertdialog').getByRole('button', { name: /delete|remove/i }).last().click();
  await expect.poll(async () => (await takeSheets(running)).length).toBe(1);
  expect(existsSync(file)).toBe(true);
  expect(fileText(index)).toBe(indexBefore);

  // Yes and Apply.
  await page.getByRole('button', { name: `Manage: ${STRIPE}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /delete|remove/i }).last().click();
  await expect.poll(() => existsSync(file)).toBe(false);
  expect(fileText(index)).not.toContain('stripe.md');
  expect(fileText(index)).toContain('staging.md');
  await expect(noteRow(STRIPE)).toHaveCount(0);

  await openChanges(page, since, 2);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(file)).toBe(true);
  expect(fileText(file)).toBe(before);
  await expect.poll(() => fileText(index)).toBe(indexBefore);
});

test('Give a note to Codex: Codex then reads it, from a file Codex reads; Undo takes it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  await openNotes();
  await noteRow(STRIPE).click();
  const pane = sidePane(page);
  await pane.getByRole('button', { name: 'Give to Codex' }).click();
  await expect.poll(async () => {
    const items = await cliItems();
    return items.some((item) => item.text.includes('Stripe') && item.loadedBy.includes('codex'));
  }).toBe(true);
  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(async () => {
    const items = await cliItems();
    return items.some((item) => item.text.includes('Stripe') && item.loadedBy.includes('codex'));
  }).toBe(false);
});
