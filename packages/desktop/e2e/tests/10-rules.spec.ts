/**
 * Rules, with real clicks: every action is checked in the files on disk and in
 * what `harbor knowledge --json` reads back, not only on the page.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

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
  ruleRow,
  scanCount,
  sidePane,
  takeSheets,
  undoNewest,
  waitForScanAfter,
  type RunningApp,
  knowledgeList,
} from '../harness/app';

const run = promisify(execFile);

let running: RunningApp;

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

async function openLearnings(): Promise<void> {
  await running.page.goto(`${running.env.webOrigin}/knowledge?view=table&type=learnings`);
  await expect(running.page.getByRole('region', { name: 'Learnings' })).toBeVisible();
}

test('edit a rule written in two files: Cancel restores, Save writes both, Undo puts both back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const before = 'Use vitest, never jest.';
  const after = 'Use vitest for every test, never jest.';
  const agentsMd = join(env.repos.api, 'AGENTS.md');
  const claudeMd = join(env.repos.api, 'CLAUDE.md');
  const agentsBefore = fileText(agentsMd);
  const claudeBefore = fileText(claudeMd);

  await openRules();
  await ruleRow(page, before).click();
  const pane = sidePane(page);
  const words = pane.getByRole('textbox', { name: 'The rule’s words' });
  await expect(words).toHaveValue(before);
  await expect(pane.getByRole('button', { name: 'Save changes' })).toHaveCount(0);

  // Typing shows Save changes; Cancel puts the words back and hides it.
  await words.fill(after);
  await expect(pane.getByRole('button', { name: 'Save changes' })).toBeVisible();
  await pane.getByRole('button', { name: 'Cancel' }).click();
  await expect(words).toHaveValue(before);
  await expect(pane.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  expect(fileText(agentsMd)).toBe(agentsBefore);

  // Save asks first (a native sheet); Cancel there writes nothing and no error shows.
  await takeSheets(running);
  await answerSheets(running, 'Cancel');
  await words.fill(after);
  await pane.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await takeSheets(running)).length).toBe(1);
  expect(fileText(agentsMd)).toBe(agentsBefore);
  expect(fileText(claudeMd)).toBe(claudeBefore);
  await expect(page.getByText('That was not saved')).toHaveCount(0);

  // Save again, Apply: the new words in both places.
  await expect(pane.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  await pane.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => fileText(agentsMd)).toContain(after);
  await expect.poll(() => fileText(claudeMd)).toContain(after);
  expect(fileText(agentsMd)).not.toContain(before);
  expect(fileText(claudeMd)).not.toContain(before);
  // Nothing else in the files moved.
  expect(fileText(claudeMd).replace(after, before)).toBe(claudeBefore);
  expect(await cliPlacesOf(after)).toEqual([agentsMd, claudeMd].sort());
  expect(await cliPlacesOf(before)).toEqual([]);

  // Changes lists it as one change with one Undo, which puts both files
  // back exactly.
  await openChanges(page, since, 2);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(agentsMd)).toBe(agentsBefore);
  await expect.poll(() => fileText(claudeMd)).toBe(claudeBefore);
  expect(await cliPlacesOf(before)).toEqual([agentsMd, claudeMd].sort());
});

// One Save that writes a rule to two files is one change: one row in
// Changes, and its one Undo puts back both files (a bug until 2026-12-08).
test('one Undo puts back an edit saved to two files', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const before = 'Use vitest, never jest.';
  await openRules();
  await ruleRow(page, before).click();
  const pane = sidePane(page);
  await pane.getByRole('textbox', { name: 'The rule’s words' }).fill('Use vitest only.');
  await pane.getByRole('button', { name: 'Save changes' }).click();
  // Both files take the new words before Changes is opened: leaving the page
  // mid-save would drop the save, not test its Undo.
  await expect.poll(() => cliPlacesOf('Use vitest only.')).toHaveLength(2);
  await openChanges(page, since);
  await expect(page.getByText(/^Edited 2 copies of a rule/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).first().click();
  await expect.poll(() => cliPlacesOf(before)).toHaveLength(2);
  expect(await cliPlacesOf('Use vitest only.')).toEqual([]);
});

// The same save asks "Apply?" once, in one sheet that shows every file, so
// Cancel can never leave the rule changed in one file only (a bug until
// 2026-12-08).
test('one Save to two files asks once, showing both files', async () => {
  const { page } = running;
  const after = 'Prefer named exports.';
  await openRules();
  await ruleRow(page, 'Prefer named exports over default exports.').click();
  await takeSheets(running);
  await sidePane(page).getByRole('textbox', { name: 'The rule’s words' }).fill(after);
  await sidePane(page).getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => cliPlacesOf(after)).toHaveLength(2);
  const sheets = await takeSheets(running);
  expect(sheets).toHaveLength(1);
  expect(sheets[0]?.detail).toContain('CLAUDE.md');
  expect(sheets[0]?.detail).toContain('style.mdc');
});

test('add a rule to one rules file: written at the end of that file only, and Undo takes it out', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const words = 'Keep every API handler under 50 lines.';
  const claudeMd = join(env.repos.web, 'CLAUDE.md');
  const before = fileText(claudeMd);

  await openRules();
  await page.getByRole('button', { name: 'New rule', exact: true }).click();
  const pane = sidePane(page);
  await expect(pane.getByRole('button', { name: 'Add rule' })).toBeDisabled();
  await pane.getByRole('textbox', { name: 'What should your agents know?' }).fill(words);
  await pane.getByRole('radio', { name: /One rules file/ }).click();
  await pane.getByRole('combobox', { name: 'The file' }).click();
  await page.getByRole('option', { name: /shop-web/ }).first().click();
  await pane.getByRole('button', { name: 'Add rule' }).click();

  await expect.poll(() => fileText(claudeMd)).toContain(words);
  expect(fileText(claudeMd).startsWith(before.trimEnd())).toBe(true);
  expect(await cliPlacesOf(words)).toEqual([claudeMd]);
  await expect(ruleRow(page, words)).toBeVisible();

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(claudeMd)).toBe(before);
  expect(await cliPlacesOf(words)).toEqual([]);
});

test('a learning for every agent is kept in Harbor: listed at the top, marked Harbor, and no file changes', async () => {
  const { page, env } = running;
  const words = `Log every payment error with its order id ${Date.now()}.`;
  const repoFiles = [join(env.repos.api, 'CLAUDE.md'), join(env.repos.api, 'AGENTS.md'), join(env.repos.web, 'CLAUDE.md')];
  const before = repoFiles.map(fileText);

  await openLearnings();
  // The toolbar's New rule; an empty list offers a second one.
  await page.getByRole('button', { name: 'New rule', exact: true }).first().click();
  const pane = sidePane(page);
  await pane.getByRole('textbox', { name: 'What should your agents know?' }).fill(words);
  // From Learnings, New rule starts kept in Harbor, for every agent.
  await expect(pane.getByRole('radio', { name: /Every agent/ })).toBeChecked();
  await pane.getByRole('button', { name: 'Add rule' }).click();

  const row = ruleRow(page, words);
  await expect(row).toBeVisible();
  expect(repoFiles.map(fileText)).toEqual(before);
  // The new rule opens in the pane, as a learning.
  await expect(sidePane(page).getByText('Learning', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sidePane(page)).toHaveCount(0);
  // Where says Harbor.
  const item = knowledgeList(page).getByRole('listitem').filter({ hasText: words });
  await expect(item).toContainText('Harbor');
  // Sorted newest first, it is the first rule in the list.
  await page.getByRole('button', { name: /^Added/ }).click();
  await expect(page.getByRole('button', { name: /Added/ })).toBeVisible();
  // The first rule of the list: not a column head (each is a sort button), nor
  // a group's own heading row (`data-group`).
  const firstRule = knowledgeList(page).locator('li:not([data-group])').first();
  await expect(firstRule).toContainText(words);

  // Clean up: Remove from the pane, asked first.
  await row.click();
  await sidePane(page).getByRole('button', { name: /^Remove/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /remove|delete/i }).last().click();
  await expect(ruleRow(page, words)).toHaveCount(0);
});

// Decided 2026-12-08: Give writes the rule into a file each agent reads, never a
// copy kept in Harbor.
test('Give to every agent keeps the rule in CLAUDE.md, adds it to the AGENTS.md the others read, and Undo takes that line out', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const words = 'Run npm test before every push.';
  const claudeMd = join(env.repos.api, 'CLAUDE.md');
  const agentsMd = join(env.repos.api, 'AGENTS.md');
  const before = fileText(claudeMd);
  const agentsBefore = fileText(agentsMd);
  await openRules();
  const row = knowledgeList(page).getByRole('listitem').filter({ hasText: words });
  await expect(row.getByRole('img', { name: 'Read by Claude Code, Cursor' })).toBeVisible();
  await page.getByRole('button', { name: `Manage: ${words}` }).click();
  await page.getByRole('menuitem', { name: 'Give to every agent' }).click();
  await expect(page.getByText(/^Added to .*AGENTS\.md/)).toBeVisible();
  await expect(page.getByText('Nothing was changed')).toHaveCount(0);
  // The line stays in CLAUDE.md, byte for byte, and is added at the end of
  // AGENTS.md, which the other agents read.
  expect(fileText(claudeMd)).toBe(before);
  await expect.poll(() => fileText(agentsMd)).toBe(`${agentsBefore}- ${words}\n`);
  await row.click();
  const who = sidePane(page).getByRole('region', { name: 'Who gets it' });
  for (const agent of ['Claude Code', 'Codex', 'Cursor']) {
    await expect(who).toContainText(`${agent}Gets it`);
  }
  // Nothing is kept in Harbor: Learnings does not list it.
  await openLearnings();
  await expect(knowledgeList(page).getByRole('listitem').filter({ hasText: words })).toHaveCount(0);
  // The terminal reads the same: written in CLAUDE.md and AGENTS.md now.
  const listed = await harbor(['instructions', 'search', 'npm', 'test', 'before', 'every', 'push']);
  expect(listed).toMatch(/CLAUDE\.md:\d+ and \d+ more place/);

  // Undo takes the added line out of AGENTS.md; CLAUDE.md never changed.
  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(agentsMd)).toBe(agentsBefore);
  expect(fileText(claudeMd)).toBe(before);
});

test('Give to every agent in a project with only CLAUDE.md makes AGENTS.md, and one Undo takes the made file away', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const words = 'Never commit .env files.';
  const claudeMd = join(env.repos.web, 'CLAUDE.md');
  const agentsMd = join(env.repos.web, 'AGENTS.md');
  const geminiMd = join(env.repos.web, 'GEMINI.md');
  const before = fileText(claudeMd);
  expect(existsSync(agentsMd)).toBe(false);
  const geminiBefore = existsSync(geminiMd);
  await openRules();
  await page.getByRole('button', { name: `Manage: ${words}` }).click();
  await page.getByRole('menuitem', { name: 'Give to every agent' }).click();
  await expect(page.getByText(/^Added to .*AGENTS\.md/)).toBeVisible();
  // A new file holding only the rule; no Harbor copy, whatever Space the project is in.
  await expect.poll(() => existsSync(agentsMd) && fileText(agentsMd)).toBe(`- ${words}\n`);
  expect(fileText(claudeMd)).toBe(before);
  await expect(page.getByText('Nothing was changed')).toHaveCount(0);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(agentsMd)).toBe(false);
  expect(existsSync(geminiMd)).toBe(geminiBefore);
  expect(fileText(claudeMd)).toBe(before);
});

test('Delete from the row menu asks first, takes the line out of the file only, and Undo puts it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const words = 'Never commit .env files.';
  const claudeMd = join(env.repos.web, 'CLAUDE.md');
  const before = fileText(claudeMd);
  await openRules();
  await page.getByRole('button', { name: `Manage: ${words}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  // It asks before anything is written.
  const ask = page.getByRole('alertdialog');
  await expect(ask).toBeVisible();
  expect(fileText(claudeMd)).toBe(before);
  // Keeping it changes nothing.
  await ask.getByRole('button', { name: /cancel|keep/i }).first().click();
  expect(fileText(claudeMd)).toBe(before);

  await page.getByRole('button', { name: `Manage: ${words}` }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /delete|remove/i }).last().click();
  await expect.poll(() => fileText(claudeMd)).not.toContain(words);
  expect(fileText(claudeMd)).toContain('Use Tailwind classes, not inline styles.');
  expect(await cliPlacesOf(words)).toEqual([]);
  await expect(ruleRow(page, words)).toHaveCount(0);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(claudeMd)).toBe(before);
});

/** Sends a fresh scan of the scratch account and waits until it has arrived. */
async function rescan(): Promise<void> {
  const since = scanCount();
  await harbor(['knowledge', '--send', '--json']);
  await waitForScanAfter(since);
}

/** Types new words into the open rule's pane and presses Save changes. */
async function saveWords(words: string): Promise<void> {
  const pane = sidePane(running.page);
  await pane.getByRole('textbox', { name: 'The rule’s words' }).fill(words);
  await pane.getByRole('button', { name: 'Save changes' }).click();
}

test.describe('edge cases', () => {
  test('a rule in Hebrew (right to left) is edited in place, the rest of the file untouched', async () => {
    const { page, env } = running;
    const before = 'שמור על שמות משתנים באנגלית בלבד.';
    const after = 'שמור על שמות משתנים ופונקציות באנגלית בלבד.';
    const claudeMd = join(env.repos.api, 'CLAUDE.md');
    const original = fileText(claudeMd);
    await openRules();
    await ruleRow(page, before).click();
    await expect(sidePane(page).getByRole('textbox', { name: 'The rule’s words' })).toHaveValue(before);
    await saveWords(after);
    await expect.poll(() => fileText(claudeMd)).toBe(original.replace(before, after));
    expect(await cliPlacesOf(after)).toEqual([claudeMd]);
  });

  test('a very long rule is saved whole, on its one line, and reads back the same', async () => {
    const { page, env } = running;
    const before = 'Run npm test before every push.';
    const after = `Run npm test before every push, ${'and check the coverage report for every changed file '.repeat(12).trim()}.`;
    const claudeMd = join(env.repos.api, 'CLAUDE.md');
    const original = fileText(claudeMd);
    await openRules();
    await ruleRow(page, before).click();
    await saveWords(after);
    await expect.poll(() => fileText(claudeMd)).toBe(original.replace(before, after));
    expect(await cliPlacesOf(after)).toEqual([claudeMd]);
  });

  test('Save pressed twice quickly writes once and lists one change', async () => {
    const { page, env } = running;
    const since = appliedCount();
    const before = 'Keep migrations in prisma/migrations.';
    const after = 'Keep every migration in prisma/migrations.';
    const agentsMd = join(env.repos.api, 'AGENTS.md');
    const original = fileText(agentsMd);
    await openRules();
    await ruleRow(page, before).click();
    await sidePane(page).getByRole('textbox', { name: 'The rule’s words' }).fill(after);
    // The Changes list keeps earlier runs' rows: count the ones before this save.
    await page.goto(`${env.webOrigin}/changes`);
    // The row text is cut short on screen, so it is matched by its start.
    const rows = page.getByText('Edited AGENTS.md: "Keep migrations in prisma/migrations."');
    await expect(page.getByText(/changes? this week|No changes/).first()).toBeVisible();
    const rowsBefore = await rows.count();
    await openRules();
    await ruleRow(page, before).click();
    await takeSheets(running);
    await sidePane(page).getByRole('textbox', { name: 'The rule’s words' }).fill(after);
    await sidePane(page).getByRole('button', { name: 'Save changes' }).dblclick();
    await expect.poll(() => fileText(agentsMd)).toBe(original.replace(before, after));
    // Asked once, written once.
    expect(await takeSheets(running)).toHaveLength(1);
    await openChanges(page, since);
    await expect(rows).toHaveCount(rowsBefore + 1);
  });

  test('a rules file below the top that git does not track is never edited, and the message says why', async () => {
    const { page, env } = running;
    const words = 'Untracked nested rule for the e2e test.';
    await mkdir(join(env.repos.api, 'lib'), { recursive: true });
    const nested = join(env.repos.api, 'lib', 'AGENTS.md');
    await writeFile(nested, `- ${words}\n`);
    await run('git', ['add', 'lib/AGENTS.md'], { cwd: env.repos.api });
    await rescan();
    await openRules();
    await ruleRow(page, words).click();
    // The file stays on disk, but git stops tracking it (the reset puts it back).
    await run('git', ['rm', '-q', '--cached', 'lib/AGENTS.md'], { cwd: env.repos.api });
    await takeSheets(running);
    await saveWords('Changed words.');
    await expect(page.getByText(/is not tracked by git, so Harbor will not change it/)).toBeVisible();
    expect(fileText(nested)).toBe(`- ${words}\n`);
    // Refused before asking: no Apply sheet was shown.
    expect(await takeSheets(running)).toHaveLength(0);
  });

  // Give makes an agent's file at a repo's top (decided 2026-12-08), which git does
  // not track yet: Harbor edits that one, with its own copy as the way back.
  test("an untracked AGENTS.md at the repo's top is edited, after the Apply sheet", async () => {
    const { page, env } = running;
    const words = 'Keep migrations in prisma/migrations.';
    const changed = 'Keep each migration in prisma/migrations.';
    const agentsMd = join(env.repos.api, 'AGENTS.md');
    const original = fileText(agentsMd);
    await openRules();
    await ruleRow(page, words).click();
    await run('git', ['rm', '-q', '--cached', 'AGENTS.md'], { cwd: env.repos.api });
    await takeSheets(running);
    await saveWords(changed);
    await expect.poll(() => fileText(agentsMd)).toBe(original.replace(words, changed));
    expect(await takeSheets(running)).toHaveLength(1);
  });

  // Until 2026-12-08 the app refused here ("was not in Harbor's last scan of this Mac,
  // scan again"): its own list lagged a scan the terminal had sent. It now reads this
  // Mac again before calling a path unscanned; a path no scan finds is still refused
  // (cli/src/__tests__ guard tests).
  test('a rules file only the terminal has scanned: the app reads this Mac again, then edits it', async () => {
    const { page, env } = running;
    const words = 'Unscanned rule for the e2e test.';
    await mkdir(join(env.repos.api, 'docs'), { recursive: true });
    const fresh = join(env.repos.api, 'docs', 'AGENTS.md');
    await writeFile(fresh, `- ${words}\n`);
    await run('git', ['add', 'docs/AGENTS.md'], { cwd: env.repos.api });
    // Only the CLI scans: the app's own list of files has not seen it.
    await rescan();
    await openRules();
    await ruleRow(page, words).click();
    await takeSheets(running);
    await saveWords('Changed words.');
    await expect.poll(() => fileText(fresh)).toBe('- Changed words.\n');
    expect(await takeSheets(running)).toHaveLength(1);
    await expect(page.getByText(/was not in Harbor's last scan of this (Mac|computer)/)).toHaveCount(0);
  });

  test('a read-only rules file is not changed, and the message says what went wrong', async () => {
    const { page, env } = running;
    const before = 'Use Tailwind classes, not inline styles.';
    const claudeMd = join(env.repos.web, 'CLAUDE.md');
    const original = fileText(claudeMd);
    await chmod(claudeMd, 0o444);
    try {
      await openRules();
      await ruleRow(page, before).click();
      await saveWords('Use Tailwind classes only.');
      await expect(page.getByText(/is read-only, so Harbor will not change it/)).toBeVisible();
      await expect(sidePane(page).getByRole('button', { name: 'Save changes' })).toBeVisible();
      expect(fileText(claudeMd)).toBe(original);
    } finally {
      await chmod(claudeMd, 0o644);
    }
  });

  test('a rules file edited outside the app shows the new words on its own', async () => {
    const { page, env } = running;
    const before = 'Use Tailwind classes, not inline styles.';
    const outside = 'Use Tailwind classes, never inline styles.';
    const claudeMd = join(env.repos.web, 'CLAUDE.md');
    await openRules();
    await ruleRow(page, before).click();
    await expect(sidePane(page).getByRole('textbox', { name: 'The rule’s words' })).toHaveValue(before);
    // Someone edits the file in their editor; the app's file watcher rescans.
    await writeFile(claudeMd, fileText(claudeMd).replace(before, outside));
    await expect(ruleRow(page, outside)).toBeVisible({ timeout: 30_000 });
    await expect(ruleRow(page, before)).toHaveCount(0);
  });

  test('two quick Undos on Changes each put back their own change', async () => {
    const { page, env } = running;
    const since = appliedCount();
    const claudeMd = join(env.repos.api, 'CLAUDE.md');
    const original = fileText(claudeMd);
    await openRules();
    await ruleRow(page, 'Run npm test before every push.').click();
    await saveWords('Run the tests before every push.');
    await expect.poll(() => fileText(claudeMd)).toContain('Run the tests before every push.');
    await page.keyboard.press('Escape');
    await ruleRow(page, 'Prefer named exports over default exports.').click();
    await expect(sidePane(page).getByRole('textbox', { name: 'The rule’s words' })).toHaveValue(
      'Prefer named exports over default exports.',
    );
    // The rule is in two files (CLAUDE.md and a Cursor rule): two writes.
    await saveWords('Prefer named exports.');
    await expect.poll(() => fileText(claudeMd)).toContain('Prefer named exports.');
    await openChanges(page, since, 2);
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await expect.poll(() => undo.count()).toBeGreaterThanOrEqual(3);
    // Three Undos pressed without waiting between them.
    await undo.nth(0).click();
    await undo.nth(0).click();
    await undo.nth(0).click();
    await expect.poll(() => fileText(claudeMd)).toBe(original);
  });
});
