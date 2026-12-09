/**
 * "Only some agents get it" writes real files (decided 2026-12-09): shop-web's
 * two rules live only in its CLAUDE.md, so Send makes the AGENTS.md the other
 * agents read there, with both rules in it, and one Undo takes it away again
 * while CLAUDE.md is never touched. Send never makes more to fix: no rule is
 * then "Written twice" (the release sample, 2026-12-09: To fix went from 12
 * to 82 after Send), and Undo leaves the repo byte for byte as it was.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

import {
  appliedCount,
  fileText,
  harbor,
  launchApp,
  openChanges,
  resetFixtures,
  scanCount,
  undoNewest,
  waitForScanAfter,
  type RunningApp,
} from '../harness/app';

const run = promisify(execFile);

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
interface NeedsOut {
  findings: { id: string; kind: string; question: string }[];
}

async function needs(): Promise<NeedsOut['findings']> {
  return (JSON.parse(await harbor(['needs', '--json'])) as NeedsOut).findings;
}

/** Sends a fresh scan of the scratch account and waits until it has arrived. */
async function rescan(): Promise<void> {
  const since = scanCount();
  await harbor(['knowledge', '--send', '--json']);
  await waitForScanAfter(since);
}

/** Every change in the repo that git sees, untracked files too: empty when it is as committed. */
async function repoChanges(repo: string): Promise<string> {
  const { stdout } = await run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo });
  return stdout.trim();
}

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
  expect(await repoChanges(env.repos.web)).toBe('');
  const toFixBefore = await needs();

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

  // Read again, the Mac has no more to fix than before: no copy Send made is "Written twice".
  await rescan();
  const toFixAfter = await needs();
  expect(toFixAfter.length).toBeLessThan(toFixBefore.length);
  const known = new Set(toFixBefore.map((f) => f.id));
  expect(toFixAfter.filter((f) => !known.has(f.id)).map((f) => `${f.kind}: ${f.question}`)).toEqual([]);

  await openChanges(page, since);
  await undoNewest(page, 1);
  await expect.poll(() => existsSync(agentsMd), { timeout: 30_000 }).toBe(false);
  expect(existsSync(geminiMd)).toBe(false);
  expect(fileText(claudeMd)).toBe(claudeBefore);
  // Byte for byte: every file in the repo is as committed, and nothing is left behind.
  expect(await repoChanges(env.repos.web)).toBe('');
});
