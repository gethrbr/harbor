/**
 * Blocked commands, with real clicks (Roei, 2026-12-09: "i dont understand
 * whats on what not ... the mcp part buried on bottom"). Commands and MCP
 * servers are two tabs; On, Suggested and All say what is on; every row says
 * its state in one place; the mode changes from that same place. Each change
 * is checked in what the CLI reads back.
 */
import { expect, test } from '@playwright/test';

import { harbor, launchApp, type RunningApp } from '../harness/app';

let running: RunningApp;

const COMMAND = 'git push --force';

interface CliGuardrail {
  shortId: string;
  title: string;
  mode: string;
}

/** What `harbor guardrails` lists now. */
async function cliGuardrails(): Promise<CliGuardrail[]> {
  const out = await harbor(['guardrails', '--json']);
  const parsed = JSON.parse(out) as { rows?: CliGuardrail[] };
  return parsed.rows ?? [];
}

/** Takes every blocked command off again, so each test starts with none on. */
async function clearGuardrails(): Promise<void> {
  for (const row of await cliGuardrails()) {
    await harbor(['guardrails', 'rm', row.shortId, '--yes']);
  }
}

test.beforeAll(async () => {
  running = await launchApp();
});

test.beforeEach(async () => {
  await clearGuardrails();
});

test.afterAll(async () => {
  await clearGuardrails().catch(() => undefined);
  await running?.close();
});

async function openBlocked(query = ''): Promise<void> {
  await running.page.goto(`${running.env.webOrigin}/blocked${query}`);
  await expect(running.page.getByRole('heading', { name: 'Blocked commands', level: 1 })).toBeVisible();
}

function segment(name: RegExp): ReturnType<RunningApp['page']['getByRole']> {
  return running.page.getByRole('group', { name: 'Show' }).getByRole('button', { name });
}

test('MCP servers is its own tab, one click from the commands, and a reload keeps it', async () => {
  const { page } = running;
  await openBlocked();
  const tabs = page.getByRole('navigation', { name: 'What Harbor stops' });
  await expect(tabs.getByRole('button', { name: /^Commands/ })).toHaveAttribute('aria-pressed', 'true');
  await tabs.getByRole('button', { name: /^MCP servers/ }).click();
  await expect(page.getByRole('heading', { name: 'MCP servers' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Details for Harbor' })).toBeVisible();
  // No command rows on this tab.
  await expect(page.getByRole('group', { name: 'Show' })).toHaveCount(0);
  expect(page.url()).toContain('tab=mcp');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'MCP servers' })).toBeVisible();
});

test('turn one on from All: it says Blocking in its row, On lists it, the menu changes its mode, the CLI agrees', async () => {
  const { page } = running;
  await openBlocked();
  // Nothing on yet, so the page opens on the suggestions.
  await expect(segment(/^Suggested/)).toHaveAttribute('aria-pressed', 'true');

  await segment(/^All/).click();
  const row = page.locator('li', { has: page.getByRole('button', { name: `Details for ${COMMAND}` }) });
  await expect(row.getByText('Off')).toBeVisible();
  await row.getByRole('button', { name: `Turn on ${COMMAND}` }).click();
  await expect(row.getByText(/^Blocking/)).toBeVisible();
  await expect.poll(async () => (await cliGuardrails()).map((g) => g.mode)).toEqual(['BLOCK']);

  await segment(/^On/).click();
  await expect(segment(/^On/)).toContainText('1');
  await expect(page.getByRole('heading', { name: 'On now' })).toBeVisible();
  const menu = page.getByRole('button', { name: `Mode for ${COMMAND}: Blocking` });
  await menu.click();
  await page.getByRole('menuitemradio', { name: /^Observe/ }).click();
  await expect(page.getByRole('button', { name: /: Observing$/ })).toBeVisible();
  await expect.poll(async () => (await cliGuardrails()).map((g) => g.mode)).toEqual(['OBSERVE']);
});

test('"Would this be stopped?" opens from the search row and does not push the list down', async () => {
  const { page } = running;
  await openBlocked('?show=all');
  const listTop = await page.getByRole('searchbox', { name: 'Search commands' }).boundingBox();
  await page.getByRole('button', { name: 'Would this be stopped?' }).click();
  const field = page.getByPlaceholder('Type a command, like git push --force');
  await expect(field).toBeVisible();
  await field.fill('git status');
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  // The answer comes back in the popover, under the field.
  await expect(page.getByRole('dialog').getByRole('status')).not.toBeEmpty();
  const after = await page.getByRole('searchbox', { name: 'Search commands' }).boundingBox();
  expect(after?.y).toBe(listTop?.y);
});
