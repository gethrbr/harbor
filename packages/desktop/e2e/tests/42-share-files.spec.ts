/**
 * "Only some agents get it" writes real files (Roei, 2026-12-09): shop-web's
 * two rules live only in its CLAUDE.md, so Send makes the AGENTS.md the other
 * agents read there, with both rules in it, and one Undo takes it away again
 * while CLAUDE.md is never touched.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { appliedCount, fileText, harbor, launchApp, openChanges, resetFixtures, undoNewest, type RunningApp } from '../harness/app';

let running: RunningApp;

const TAILWIND = 'Use Tailwind classes, not inline styles.';
const ENV = 'Never commit .env files.';

test.beforeAll(async () => {
  await resetFixtures();
  running = await launchApp();
});

test.afterAll(async () => {
  await running?.close();
});

/**
 * The shop-web card's id. To fix shows one "Only some agents get it" card at a
 * time, shop-api's first, so the test opens shop-web's by its link.
 */
async function shopWebCard(): Promise<string> {
  const out = JSON.parse(await harbor(['needs', '--json'])) as { findings: { id: string; question: string }[] };
  const card = out.findings.find((f) => /^2 shop-web rules reach only Claude Code, Cursor and OpenCode\./.test(f.question));
  if (!card) throw new Error(`no shop-web card in harbor needs: ${out.findings.map((f) => f.question).join(' | ')}`);
  return card.id;
}

test("Send writes shop-web's rules into the AGENTS.md the other agents read, and Undo takes it away", async () => {
  const { page, env } = running;
  const since = appliedCount();
  const claudeMd = join(env.repos.web, 'CLAUDE.md');
  const agentsMd = join(env.repos.web, 'AGENTS.md');
  const geminiMd = join(env.repos.web, 'GEMINI.md');
  const claudeBefore = fileText(claudeMd);
  expect(existsSync(agentsMd)).toBe(false);
  expect(existsSync(geminiMd)).toBe(false);

  await page.goto(`${env.webOrigin}/fix?finding=${await shopWebCard()}`);
  const pane = page.locator('aside').filter({ hasText: /shop-web rules reach only Claude Code, Cursor and OpenCode\. Send/ }).first();
  await expect(pane).toBeVisible();
  // The card says which files it writes before anything is written.
  await expect(pane).toContainText('Adds them to AGENTS.md');
  await pane.getByRole('button', { name: /^Send them to/ }).click();

  await expect.poll(() => (existsSync(agentsMd) ? fileText(agentsMd) : ''), { timeout: 30_000 }).toContain(`- ${TAILWIND}`);
  expect(fileText(agentsMd)).toContain(`- ${ENV}`);
  // Gemini CLI reads GEMINI.md, not AGENTS.md: the card writes that one too.
  expect(fileText(geminiMd)).toContain(`- ${TAILWIND}`);
  expect(fileText(claudeMd)).toBe(claudeBefore);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(agentsMd), { timeout: 30_000 }).toBe(false);
  expect(existsSync(geminiMd)).toBe(false);
  expect(fileText(claudeMd)).toBe(claudeBefore);
});
