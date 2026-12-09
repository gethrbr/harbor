/**
 * Skills, with real clicks: on/off, new, edit, move and remove, each checked
 * on disk (the skill's folder and SKILL.md, Claude Code's settings) and in
 * what the CLI reads back.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import {
  answerSheets,
  appliedCount,
  cliItems,
  fileText,
  harbor,
  launchApp,
  openChanges,
  resetFixtures,
  scanCount,
  sidePane,
  takeSheets,
  undoNewest,
  waitForScanAfter,
  type RunningApp,
  type Sheet,
} from '../harness/app';

let running: RunningApp;

const RELEASE = 'Release notes Write release notes from the merged pull requests since the last tag.';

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

async function openSkills(): Promise<void> {
  await running.page.goto(`${running.env.webOrigin}/knowledge?type=skills`);
  await expect(running.page.getByRole('button', { name: 'New skill' })).toBeVisible();
}

function releaseFile(): string {
  return join(running.env.repos.api, '.claude', 'skills', 'release-notes', 'SKILL.md');
}

/** What Claude Code's settings files say, in both places a skill switch can land. */
function claudeSettings(): string {
  const files = [
    join(running.env.home, '.claude', 'settings.json'),
    join(running.env.repos.api, '.claude', 'settings.json'),
    join(running.env.repos.api, '.claude', 'settings.local.json'),
  ];
  return files.map((file) => (existsSync(file) ? fileText(file) : '')).join('\n');
}

/** Sends a fresh scan of the scratch account and waits until it has arrived. */
async function rescan(): Promise<void> {
  const since = scanCount();
  await harbor(['knowledge', '--send', '--json']);
  await waitForScanAfter(since);
}

/**
 * Remove in the skill's pane, then its confirm, until the native sheet shows;
 * the sheets shown. Waits on what happened, never on a clock: a sheet, or
 * the app refusing ("... was not removed", nothing written), which is tried
 * again once the next scan has arrived.
 */
async function confirmRemoveUntilSheet(app: RunningApp): Promise<Sheet[]> {
  const { page } = app;
  // The app's refusal: "Release notes was not removed", with the reason under it.
  const refused = page.getByText(/ was not removed$/);
  const shown: Sheet[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const refusalsBefore = await refused.count();
    const since = scanCount();
    // A scan landing redraws the list and can close the pane: open it again.
    await expect(async () => {
      if (!(await sidePane(page).getByRole('button', { name: 'Remove' }).isVisible())) {
        await page.getByRole('button', { name: RELEASE }).click();
      }
      // The click is inside the retry too: a pane closing under it is opened again.
      await sidePane(page).getByRole('button', { name: 'Remove' }).click({ timeout: 2000 });
      await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    const ask = page.getByRole('alertdialog');
    await ask.getByRole('button', { name: /remove|delete/i }).last().click();
    await expect
      .poll(
        async () => {
          shown.push(...(await takeSheets(app)));
          return shown.length > 0 || (await refused.count()) > refusalsBefore;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    if (shown.length > 0) return shown;
    await waitForScanAfter(since);
  }
  return shown;
}

async function skillNames(): Promise<string[]> {
  return (await cliItems()).filter((item) => item.source.kind === 'skill').map((item) => item.text.split(':')[0] ?? '');
}

test('turn a skill off and on: the switch writes Claude Code settings, the skill file is untouched', async () => {
  const { page } = running;
  const skill = fileText(releaseFile());
  const settingsBefore = claudeSettings();
  await openSkills();
  const toggle = page.getByRole('switch', { name: 'Release notes: on' });
  await toggle.click();
  await expect(page.getByRole('switch', { name: 'Release notes: off' })).toBeVisible();
  await expect.poll(claudeSettings).not.toBe(settingsBefore);
  expect(claudeSettings()).toContain('release-notes');
  expect(fileText(releaseFile())).toBe(skill);

  await page.getByRole('switch', { name: 'Release notes: off' }).click();
  await expect(page.getByRole('switch', { name: 'Release notes: on' })).toBeVisible();
  expect(fileText(releaseFile())).toBe(skill);
});

test('new skill: the draft guard asks before throwing typed words away; Add skill writes its folder; Undo removes it', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const folder = join(env.home, '.claude', 'skills', 'check-links');
  await openSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  const pane = sidePane(page);
  await pane.getByRole('textbox', { name: 'Name' }).fill('check-links');

  // Close with words typed: asked first. Keep editing keeps them.
  await pane.getByRole('button', { name: 'Close' }).click();
  const ask = page.getByRole('alertdialog', { name: 'Discard this draft?' });
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: 'Keep editing' }).click();
  await expect(pane.getByRole('textbox', { name: 'Name' })).toHaveValue('check-links');

  // Esc asks too.
  await page.keyboard.press('Escape');
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: 'Keep editing' }).click();

  await pane.getByRole('textbox', { name: 'When to use it' }).fill('Check every link in the changed Markdown files');
  await pane.getByRole('textbox', { name: 'Steps' }).fill('Open each changed Markdown file and check that every link resolves.');
  await pane.getByRole('button', { name: 'Add skill' }).click();
  await expect.poll(() => existsSync(join(folder, 'SKILL.md'))).toBe(true);
  const text = fileText(join(folder, 'SKILL.md'));
  expect(text).toContain('name: check-links');
  expect(text).toContain('Check every link in the changed Markdown files');
  expect(text).toContain('Open each changed Markdown file');
  await expect.poll(skillNames).toContain('check-links');

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(folder)).toBe(false);
});

test('new skill: Discard throws the draft away and writes nothing', async () => {
  const { page, env } = running;
  await openSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  await sidePane(page).getByRole('textbox', { name: 'Name' }).fill('throwaway');
  await sidePane(page).getByRole('button', { name: 'Close' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
  await expect(sidePane(page)).toHaveCount(0);
  expect(existsSync(join(env.home, '.claude', 'skills', 'throwaway'))).toBe(false);
});

test('a bad skill name is refused before anything is written', async () => {
  const { page, env } = running;
  await openSkills();
  await page.getByRole('button', { name: 'New skill' }).click();
  const pane = sidePane(page);
  await pane.getByRole('textbox', { name: 'Name' }).fill('../Escape Me');
  await pane.getByRole('textbox', { name: 'When to use it' }).fill('Never');
  await pane.getByRole('textbox', { name: 'Steps' }).fill('Nothing.');
  await takeSheets(running);
  const add = pane.getByRole('button', { name: 'Add skill' });
  if (await add.isEnabled()) await add.click();
  await page.waitForTimeout(1500);
  expect(await takeSheets(running)).toHaveLength(0);
  expect(existsSync(join(env.home, '.claude', 'Escape Me'))).toBe(false);
  expect(existsSync(join(env.home, '.claude', 'skills', '..', 'Escape Me'))).toBe(false);
  expect(await skillNames()).not.toContain('../Escape Me');
});

test('edit a skill: Save appears only after a change, writes SKILL.md, and Undo puts it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const before = fileText(releaseFile());
  const after = before.replace('write one line each.', 'write one short line each.');
  await openSkills();
  await page.getByRole('button', { name: RELEASE }).click();
  const pane = sidePane(page);
  await pane.getByRole('button', { name: 'Edit', exact: true }).click();
  const box = pane.getByRole('textbox', { name: 'Release notes: SKILL.md' });
  await expect(pane.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await box.fill(after);
  await expect(pane.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await pane.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fileText(releaseFile())).toBe(after);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => fileText(releaseFile())).toBe(before);
});

test('move a skill to All projects: the folder moves to the personal skills, and Undo moves it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const from = join(env.repos.api, '.claude', 'skills', 'release-notes');
  const to = join(env.home, '.claude', 'skills', 'release-notes');
  const before = fileText(releaseFile());
  await openSkills();
  await page.getByRole('button', { name: RELEASE }).click();
  await sidePane(page).getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'shop-api' })).toBeDisabled();
  await page.getByRole('menuitem', { name: 'All projects' }).click();
  await expect.poll(() => existsSync(join(to, 'SKILL.md'))).toBe(true);
  expect(existsSync(from)).toBe(false);
  expect(fileText(join(to, 'SKILL.md'))).toBe(before);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(join(from, 'SKILL.md'))).toBe(true);
  expect(existsSync(to)).toBe(false);
  expect(fileText(join(from, 'SKILL.md'))).toBe(before);
});

// Until 2026-12-08 the pane never held still here on a fresh rig: each scan
// re-rendered the page with a new onClose, the pane gave the column back and
// took it again, and the column replayed its opening motion without end.
test('remove a skill asks first; Cancel on the sheet keeps it; Apply removes the folder; Undo brings it back', async () => {
  const { page, env } = running;
  const since = appliedCount();
  const folder = join(env.repos.api, '.claude', 'skills', 'release-notes');
  const before = fileText(releaseFile());
  await openSkills();
  // The list redraws when the reset's scan lands: open the skill until its pane shows.
  await expect(async () => {
    await page.getByRole('button', { name: RELEASE }).click();
    await expect(sidePane(page).getByRole('button', { name: 'Remove' })).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  await takeSheets(running);
  await answerSheets(running, 'Cancel');
  const sheets = await confirmRemoveUntilSheet(running);
  expect(sheets).toHaveLength(1);
  expect(existsSync(folder)).toBe(true);

  await sidePane(page).getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /remove|delete/i }).last().click();
  await expect.poll(() => existsSync(folder)).toBe(false);
  await expect.poll(skillNames).not.toContain('release-notes');

  await openChanges(page, since, 2);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(join(folder, 'SKILL.md'))).toBe(true);
  expect(fileText(join(folder, 'SKILL.md'))).toBe(before);
});

test('a plugin turned off with harbor plugins leaves the list with its skill; on again brings it back', async () => {
  const { page, env } = running;
  const settings = join(env.home, '.claude', 'settings.json');
  const plugins = page.getByRole('region', { name: 'Plugins' });
  await openSkills();
  await expect(plugins.getByRole('button', { name: /^lint-helper from e2e-market .* On$/ })).toBeVisible();
  // The app has no plugin switch of its own: the CLI's is the way, with its own yes.
  await harbor(['plugins', 'off', 'lint-helper@e2e-market', '--yes']);
  expect(JSON.parse(fileText(settings)).enabledPlugins['lint-helper@e2e-market']).toBe(false);
  await rescan();
  await openSkills();
  await expect(plugins.getByRole('button', { name: /^lint-helper from e2e-market 1 skill/ })).toHaveCount(0);
  expect(await skillNames()).not.toContain('lint-fix');
  await harbor(['plugins', 'on', 'lint-helper@e2e-market', '--yes']);
  expect(JSON.parse(fileText(settings)).enabledPlugins['lint-helper@e2e-market']).toBe(true);
  await rescan();
  await openSkills();
  await expect(plugins.getByRole('button', { name: /^lint-helper from e2e-market .* On$/ })).toBeVisible();
});

test("a plugin's skill cannot be switched off or edited in the app, and the pane says why", async () => {
  const { page } = running;
  await openSkills();
  await page.getByRole('region', { name: 'Plugins' }).getByRole('button', { name: /^lint-helper from e2e-market/ }).click();
  await expect(page.getByRole('switch', { name: 'Lint fix: on' })).toBeDisabled();
  await page.getByRole('button', { name: 'Lint fix Fix the lint errors in the files that changed.' }).click();
  const pane = sidePane(page);
  await expect(pane.getByText('This skill comes with a plugin, which puts it back on every update.')).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await expect(pane.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0);
});
