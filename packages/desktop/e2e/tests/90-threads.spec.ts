/**
 * The Threads page, with real clicks: a Claude Code chat already on disk is
 * listed and opens with its messages; a new chat's first message gets an
 * answer and the chat then opens in place, with no jump to another chat; and
 * while an answer runs, one timer shows it.
 *
 * Claude Code is the rig's fake (rig/fake-claude.mjs): it answers a `claude -p`
 * chat run after about two seconds, and writes the transcript and the hooks'
 * snapshot as the real one with Harbor's hooks would. The chat on disk is
 * written here, and every file this spec adds is removed after it.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { fileText, harbor, launchApp, resetFixtures, rig, type RunningApp } from '../harness/app';

let running: RunningApp;

/** The Claude Code chat already on this Mac, in shop-api. */
const ON_DISK_ID = '7d2c1f4e-5b6a-4c3d-9e8f-0a1b2c3d4e5f';
const ON_DISK_ASK = 'Why does the cart total round down?';
const ON_DISK_ANSWER = 'The total goes through Math.floor in cart.ts. Math.round would keep the cents.';
/** The fake's reply always starts with these words (rig/fake-claude.mjs `replyTo`). */
const FAKE_REPLY = /Fake Claude Code read your message/;

/** Files in a folder now, so the ones this spec adds can be told apart. */
function namesIn(dir: string): Set<string> {
  return existsSync(dir) ? new Set(readdirSync(dir)) : new Set();
}

let handoffDir = '';
let projectDir = '';
let handoffBefore = new Set<string>();
let projectBefore = new Set<string>();

/** Claude Code's folder for a working folder: every character but a letter or digit becomes -. */
function claudeProjectDir(home: string, cwd: string): string {
  return join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

/**
 * A Claude Code chat as the real one leaves it with Harbor's hooks: its
 * transcript in ~/.claude/projects, and the hooks' snapshot, which is what
 * `harbor threads` lists.
 */
function writeChatOnDisk(cwd: string): void {
  const asked = new Date(Date.now() - 60_000);
  const answered = new Date(asked.getTime() + 5_000);
  const base = { sessionId: ON_DISK_ID, cwd, gitBranch: 'master', version: 'e2e', userType: 'external', isSidechain: false };
  const transcript = join(projectDir, `${ON_DISK_ID}.jsonl`);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    transcript,
    [
      { ...base, type: 'user', parentUuid: null, uuid: 'e2e-u1', timestamp: asked.toISOString(), message: { role: 'user', content: ON_DISK_ASK } },
      {
        ...base,
        type: 'assistant',
        parentUuid: 'e2e-u1',
        uuid: 'e2e-a1',
        timestamp: answered.toISOString(),
        message: { id: 'msg_e2e_on_disk', type: 'message', role: 'assistant', model: 'claude-e2e', content: [{ type: 'text', text: ON_DISK_ANSWER }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );
  mkdirSync(handoffDir, { recursive: true });
  writeFileSync(
    join(handoffDir, `snap-claude-${ON_DISK_ID}.json`),
    JSON.stringify({
      v: 1,
      vendor: 'claude',
      sessionId: ON_DISK_ID,
      originUrl: 'https://github.com/example/shop-api.git',
      cwd,
      branch: 'master',
      transcriptPath: transcript,
      title: ON_DISK_ASK,
      prompts: [{ at: asked.toISOString(), text: ON_DISK_ASK }],
      lastReply: ON_DISK_ANSWER,
      at: answered.toISOString(),
    }),
  );
}

test.beforeAll(async () => {
  await resetFixtures();
  const env = rig();
  handoffDir = join(env.harborHome, 'handoff');
  projectDir = claudeProjectDir(env.home, env.repos.api);
  handoffBefore = namesIn(handoffDir);
  projectBefore = namesIn(projectDir);
  writeChatOnDisk(env.repos.api);
  running = await launchApp();
});

test.afterAll(async () => {
  await running?.close();
  // The chats this spec added, on disk and in the hooks' snapshots: no later test lists them.
  for (const name of namesIn(handoffDir)) {
    if (!handoffBefore.has(name)) rmSync(join(handoffDir, name), { force: true });
  }
  for (const name of namesIn(projectDir)) {
    if (!projectBefore.has(name)) rmSync(join(projectDir, name), { recursive: true, force: true });
  }
  await resetFixtures();
});

/** The open chat's id from the address, or null on New chat. */
function openId(page: Page): string | null {
  return new URL(page.url()).searchParams.get('thread');
}

function row(page: Page, id: string): Locator {
  return page.locator(`button[data-thread-id="${id}"]`);
}

/** The header's New chat (not the one on the empty page). */
function newChatButton(page: Page): Locator {
  return page.getByRole('group', { name: 'New chat' }).getByRole('button', { name: 'New chat', exact: true });
}

function replyBox(page: Page): Locator {
  return page.locator('textarea[data-reply-box]');
}

function chatLines(page: Page): Locator {
  return page.locator('[data-chat-lines]');
}

async function openThreads(page: Page): Promise<void> {
  await page.goto(`${running.env.webOrigin}/threads`);
  await expect(page.getByRole('region', { name: 'Threads' })).toBeVisible();
}

test('a Claude Code chat on disk is listed, and opening it shows its messages', async () => {
  const { page } = running;
  await openThreads(page);
  await expect(row(page, ON_DISK_ID)).toBeVisible({ timeout: 30_000 });
  // Named by its ask (hooks/_title.mjs may tidy the words, so only the gist is checked).
  await expect(row(page, ON_DISK_ID)).toContainText(/cart total round/i);

  await row(page, ON_DISK_ID).click();
  await expect.poll(() => openId(page)).toBe(ON_DISK_ID);
  await expect(row(page, ON_DISK_ID)).toHaveAttribute('aria-current', 'true');
  await expect(chatLines(page).getByText(ON_DISK_ASK)).toBeVisible();
  await expect(chatLines(page).getByText(ON_DISK_ANSWER)).toBeVisible();
});

test('a first message to a new Claude Code chat is answered, and the chat opens in place', async () => {
  const { page, env } = running;
  const message = 'Add a unit test for the coupon code discount.';
  await openThreads(page);
  await expect(row(page, ON_DISK_ID)).toBeVisible({ timeout: 30_000 });

  await newChatButton(page).click();
  await expect.poll(() => new URL(page.url()).searchParams.has('new')).toBe(true);
  // A fresh draft nobody sent: New chat would only open the same empty page.
  await expect(newChatButton(page)).toBeDisabled();

  // Every chat the address opens from the send on: only the new chat, ever.
  const opened: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const id = new URL(frame.url()).searchParams.get('thread');
    if (id !== null) opened.push(id);
  });

  await replyBox(page).fill(message);
  await replyBox(page).press('Enter');
  await expect(page.getByText(message).first()).toBeVisible();
  await expect(page.getByText(FAKE_REPLY).first()).toBeVisible({ timeout: 30_000 });

  // Once listed, the new chat opens where you are: its id in the address, its row the open one.
  await expect.poll(() => openId(page), { timeout: 30_000 }).not.toBeNull();
  const newId = openId(page) ?? '';
  expect(newId).not.toBe(ON_DISK_ID);
  await expect(row(page, newId)).toHaveAttribute('aria-current', 'true');
  await expect(row(page, ON_DISK_ID)).not.toHaveAttribute('aria-current', 'true');
  await expect(chatLines(page).getByText(message)).toBeVisible();
  await expect(chatLines(page).getByText(FAKE_REPLY)).toBeVisible();
  await expect(newChatButton(page)).toBeEnabled();
  // A beat later it is still there: nothing moved it to another chat.
  await page.waitForTimeout(1_500);
  expect(openId(page)).toBe(newId);
  expect(opened.filter((id) => id !== newId)).toEqual([]);

  // On disk, and as the CLI lists it: the chat in shop-api, with the message.
  expect(fileText(join(projectDir, `${newId}.jsonl`))).toContain(message);
  const listed = JSON.parse(await harbor(['threads', '--json'])) as {
    threads: { id: string; cwd: string | null; prompts: { text: string }[] }[];
  };
  const chat = listed.threads.find((thread) => thread.id === newId);
  expect(chat?.cwd).toBe(env.repos.api);
  expect(chat?.prompts.map((prompt) => prompt.text)).toEqual([message]);
});

test('while an answer runs, one timer shows it, and the strip above the box does not say it is answering', async () => {
  const { page } = running;
  const message = 'And the tax line, does it round the same way?';
  await openThreads(page);
  await row(page, ON_DISK_ID).click();
  await expect.poll(() => openId(page)).toBe(ON_DISK_ID);
  await expect(chatLines(page).getByText(ON_DISK_ANSWER)).toBeVisible();

  await replyBox(page).fill(message);
  await replyBox(page).press('Enter');
  // The fake takes about two seconds to answer: this is while it runs.
  const working = page.getByRole('status', { name: /is working/ });
  await expect(working).toHaveCount(1);
  await expect(page.getByText(/^\d+:\d{2}$/).filter({ visible: true })).toHaveCount(1);
  await expect(working.getByText(/^\d+:\d{2}$/)).toBeVisible();
  await expect(page.locator('[data-running-strip]').filter({ hasText: /is answering/ })).toHaveCount(0);
  await expect(page.getByText(/ is answering\b/)).toHaveCount(0);

  await expect(chatLines(page).getByText(FAKE_REPLY).first()).toBeVisible({ timeout: 30_000 });
  await expect(working).toHaveCount(0);
  expect(openId(page)).toBe(ON_DISK_ID);
  // The follow-up went on in the same chat on disk.
  expect(fileText(join(projectDir, `${ON_DISK_ID}.jsonl`))).toContain(message);
});
