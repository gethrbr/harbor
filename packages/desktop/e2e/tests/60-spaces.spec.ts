/**
 * Spaces, with real clicks: make a Space, bind a repo with Harbor on into it,
 * move it to another Space, take it out of its Space, and delete the Space. Each step is checked from the
 * CLI's side (`harbor spaces show`), and one step is done from the CLI and
 * checked on the page: the app and the terminal are two doors to one thing.
 */
import { expect, test, type Page } from '@playwright/test';

import { harbor, launchApp, sidePane, type RunningApp } from '../harness/app';

let running: RunningApp;

const SPACE = 'Side project';

test.beforeAll(async () => {
  running = await launchApp();
});

test.afterAll(async () => {
  // Leave the account as the next run expects: shop-web in no Space, no extra Space.
  await harbor(['spaces', 'unbind', 'shop-web']).catch(() => undefined);
  await harbor(['spaces', 'rm', SPACE, '--yes']).catch(() => undefined);
  await running?.close();
});

/** The repos `harbor spaces show <space>` lists, by name. */
async function cliRepos(space: string): Promise<string[]> {
  const out = JSON.parse(await harbor(['spaces', 'show', space, '--json'])) as { repos: { name: string }[] };
  return out.repos.map((repo) => repo.name).sort();
}

/** Radix menus open on pointerdown. */
async function openMenu(page: Page, name: string | RegExp): Promise<void> {
  await sidePane(page).getByRole('button', { name }).dispatchEvent('pointerdown', { button: 0 });
}

test('make a Space, bind a repo into it, move it, take it out, and delete the Space', async () => {
  const { page } = running;
  // Spaces live under the sidebar's Projects row: each project, its Spaces, and who gets what.
  await expect(page.getByRole('navigation').getByRole('link', { name: /^Projects/ }).first()).toBeVisible();
  await page.goto(`${running.env.webOrigin}/spaces`);
  await expect(page.getByText(/A Space keeps one project's learnings apart/)).toBeVisible();
  const general = page.getByRole('button', { name: /^General/ });
  await expect(general).toContainText('shop-api');

  // New space: the pane opens on it.
  await page.getByRole('button', { name: 'New space' }).click();
  await page.getByPlaceholder('Engineering').fill(SPACE);
  await page.getByRole('button', { name: 'Create space' }).click();
  await expect(sidePane(page)).toHaveAttribute('aria-label', SPACE, { timeout: 30_000 });
  expect(await harbor(['spaces'])).toContain(SPACE);

  // Bind a repo: the menu lists projects with Harbor on (decided 2026-12-09), so
  // the terminal turns Harbor on in shop-web first, in no Space.
  await harbor(['bind', 'General'], running.env.repos.web);
  await harbor(['spaces', 'unbind', 'shop-web']);
  await page.reload();
  await page.getByRole('button', { name: new RegExp(`^${SPACE}`) }).click();
  await expect(sidePane(page)).toHaveAttribute('aria-label', SPACE);
  await openMenu(page, 'Bind a repo');
  await page.getByRole('menuitem', { name: /shop-web\s*In no Space/ }).click();
  await expect(page.getByText(`Moved shop-web to ${SPACE}.`)).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => cliRepos(SPACE), { timeout: 30_000 }).toEqual(['shop-web']);
  await expect(sidePane(page).getByText('shop-web', { exact: true })).toBeVisible();

  // Move it to General.
  await openMenu(page, 'Move shop-web');
  await page.getByRole('menuitem', { name: /General/ }).click();
  await expect(page.getByText('Moved shop-web to General.')).toBeVisible();
  await expect.poll(() => cliRepos('General')).toEqual(['shop-api', 'shop-web']);
  expect(await cliRepos(SPACE)).toEqual([]);

  // Take it out of General: Harbor stays on there, in no Space.
  await general.click();
  await expect(sidePane(page)).toHaveAttribute('aria-label', 'General');
  await openMenu(page, 'Move shop-web');
  await page.getByRole('menuitem', { name: 'Take out of this Space' }).click();
  await expect(page.getByText('Took shop-web out of General. Harbor stays on there.')).toBeVisible();
  await expect.poll(() => cliRepos('General')).toEqual(['shop-api']);
  await expect(page.getByRole('button', { name: /Repos in no Space/ })).toContainText('shop-web');

  // The terminal moves it back into the new Space; the page shows it there.
  expect(await harbor(['spaces', 'move', 'shop-web', SPACE])).toContain(`Moved shop-web to Space "${SPACE}".`);
  await page.reload();
  await expect(page.getByRole('button', { name: new RegExp(`^${SPACE}`) })).toContainText('shop-web');

  // Empty it from the terminal, then delete it on the page with one grey confirm.
  await harbor(['spaces', 'unbind', 'shop-web']);
  await page.reload();
  await page.getByRole('button', { name: new RegExp(`^${SPACE}`) }).click();
  await expect(sidePane(page)).toHaveAttribute('aria-label', SPACE);
  await sidePane(page).getByRole('button', { name: 'Delete space' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Nothing is filed in it');
  await dialog.getByRole('button', { name: 'Delete space' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await harbor(['spaces'])).includes(SPACE)).toBe(false);
});
