/**
 * Gemini CLI and OpenCode, with real clicks: their files are listed with their
 * logos, a rule given to Gemini lands in the repo's GEMINI.md, an edit to a
 * GEMINI.md rule reaches the file, and Undo puts each file back. Checked on
 * disk and in what `harbor knowledge --json` reads back.
 */
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  appliedCount,
  cliItems,
  fileText,
  launchApp,
  openChanges,
  resetFixtures,
  ruleRow,
  sidePane,
  undoNewest,
  type RunningApp,
  knowledgeList,
} from '../harness/app';

let running: RunningApp;

const REPO_GEMINI = 'Keep route handlers under src/routes.';
const GLOBAL_GEMINI = 'Explain each shell command before running it.';
const GLOBAL_OPENCODE = 'Ask before deleting any file.';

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

async function openRules(): Promise<void> {
  await running.page.goto(`${running.env.webOrigin}/knowledge?view=table`);
  await expect(running.page.getByRole('region', { name: 'Rules files' })).toBeVisible();
}

function rulesRow(text: string): ReturnType<RunningApp['page']['getByRole']> {
  return knowledgeList(running.page).getByRole('listitem').filter({ hasText: text });
}

/** Who the CLI says reads the rule with these words, wherever it is written. */
async function readersOf(text: string): Promise<string[]> {
  const items = (await cliItems()).filter((item) => item.text === text);
  return [...new Set(items.flatMap((item) => item.loadedBy))].sort();
}

test("Gemini's and OpenCode's files are scanned, each rule with its agent's logo", async () => {
  const { env } = running;
  const items = await cliItems();
  const at = (text: string): string | undefined => items.find((item) => item.text === text)?.source.path;
  expect(at(REPO_GEMINI)).toBe(join(env.repos.api, 'GEMINI.md'));
  expect(at(GLOBAL_GEMINI)).toBe(join(env.home, '.gemini', 'GEMINI.md'));
  expect(at(GLOBAL_OPENCODE)).toBe(join(env.home, '.config', 'opencode', 'AGENTS.md'));
  expect(await readersOf(REPO_GEMINI)).toEqual(['gemini']);
  expect(await readersOf(GLOBAL_OPENCODE)).toEqual(['opencode']);

  await openRules();
  await expect(rulesRow(REPO_GEMINI).getByRole('img', { name: 'Read by Gemini CLI' })).toBeVisible();
  await expect(rulesRow(GLOBAL_GEMINI).getByRole('img', { name: 'Read by Gemini CLI' })).toBeVisible();
  await expect(rulesRow(GLOBAL_OPENCODE).getByRole('img', { name: 'Read by OpenCode' })).toBeVisible();
});

test("a skill in the repo's .gemini/skills is listed as Gemini's", async () => {
  const { page, env } = running;
  const skill = (await cliItems()).find(
    (item) => item.source.kind === 'skill' && item.source.path === join(env.repos.api, '.gemini', 'skills', 'db-migrate', 'SKILL.md'),
  );
  expect(skill?.loadedBy).toEqual(['gemini']);
  await page.goto(`${env.webOrigin}/knowledge?type=skills`);
  const row = page.getByRole('listitem').filter({ hasText: /database migration/ });
  await expect(row.getByRole('img', { name: 'Read by Gemini CLI' })).toBeVisible();
});

test('Give a rule to Gemini: written to the repo GEMINI.md, then Gemini reads it; Undo takes it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const words = 'Prefer named exports over default exports.';
  const geminiMd = join(env.repos.api, 'GEMINI.md');
  const before = fileText(geminiMd);
  expect(await readersOf(words)).not.toContain('gemini');

  await openRules();
  await ruleRow(page, words).click();
  await sidePane(page).getByRole('button', { name: 'Give to Gemini CLI' }).click();
  await expect.poll(() => fileText(geminiMd)).toContain(words);
  // Added at the end: nothing already in the file moved.
  expect(fileText(geminiMd).startsWith(before.trimEnd())).toBe(true);
  await expect.poll(() => readersOf(words)).toContain('gemini');

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(geminiMd)).toBe(before);
  await expect.poll(() => readersOf(words)).not.toContain('gemini');
});

test('edit a rule in GEMINI.md: Save writes the file, Undo puts it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const after = 'Keep every route handler under src/routes.';
  const geminiMd = join(env.repos.api, 'GEMINI.md');
  const before = fileText(geminiMd);

  await openRules();
  await ruleRow(page, REPO_GEMINI).click();
  const pane = sidePane(page);
  await pane.getByRole('textbox', { name: 'The rule’s words' }).fill(after);
  await pane.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => fileText(geminiMd)).toContain(after);
  expect(fileText(geminiMd).replace(after, REPO_GEMINI)).toBe(before);
  await expect.poll(() => readersOf(after)).toEqual(['gemini']);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(geminiMd)).toBe(before);
});
