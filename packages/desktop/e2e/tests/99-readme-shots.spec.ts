/**
 * The README's pictures, taken from the real app in the rig's scratch account,
 * so they show sample data only and never a person's own chats or rules.
 * Runs only when asked:
 *
 *   cd packages/desktop
 *   README_SHOTS=1 E2E_WORK=~/harbor-km-e2e/shots npm run e2e -- 99-readme-shots
 *
 * The pictures land in docs/images/ (README_SHOTS_DIR to put them elsewhere).
 * Every chat this spec writes is removed after it.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { DESKTOP_DIR } from '../harness/paths';
import { harbor, launchApp, resetFixtures, rig, type RunningApp } from '../harness/app';

test.skip(process.env['README_SHOTS'] !== '1', 'README pictures are taken only when README_SHOTS=1');

const OUT = process.env['README_SHOTS_DIR'] ?? resolve(DESKTOP_DIR, '..', '..', 'docs', 'images');

let running: RunningApp;
const written: string[] = [];

interface SampleChat {
  readonly id: string;
  readonly vendor: string;
  readonly repo: 'api' | 'web';
  readonly minutesAgo: number;
  readonly ask: string;
  readonly reply: string;
  /** Claude Code chats get a full transcript, with tools, so they open with every part. */
  readonly steps?: readonly { readonly name: string; readonly input: Record<string, unknown>; readonly result: string }[];
}

const OPEN_ID = '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a01';

const CHATS: readonly SampleChat[] = [
  {
    id: OPEN_ID,
    vendor: 'claude',
    repo: 'api',
    minutesAgo: 2,
    ask: 'Add rate limiting to the checkout endpoint, 10 requests a minute per user',
    steps: [
      { name: 'Grep', input: { pattern: 'router.post\\(./checkout', path: 'src' }, result: 'src/routes/checkout.ts:14' },
      { name: 'Read', input: { file_path: 'src/routes/checkout.ts' }, result: '42 lines' },
      {
        name: 'Edit',
        input: { file_path: 'src/routes/checkout.ts', old_string: "router.post('/checkout', ", new_string: "router.post('/checkout', checkoutLimit, " },
        result: 'Updated src/routes/checkout.ts',
      },
      { name: 'Bash', input: { command: 'npm test -- checkout', description: 'Run the checkout tests' }, result: 'Tests: 18 passed, 18 total' },
    ],
    reply: [
      'Done. Checkout now allows **10 requests a minute per user**, keyed by the signed-in user id, with the IP as the fallback for guests.',
      '',
      '```ts',
      'const checkoutLimit = rateLimit({',
      '  windowMs: 60_000,',
      '  limit: 10,',
      '  keyGenerator: userOrIp,',
      '});',
      '```',
      '',
      '- Over the limit, the endpoint answers `429` with a `Retry-After` header.',
      '- I used the shared logger with the request id for the "limited" line, as your rule asks.',
      '- `npm test -- checkout`: 18 passed.',
    ].join('\n'),
  },
  {
    id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a02',
    vendor: 'codex',
    repo: 'api',
    minutesAgo: 14,
    ask: 'Why does the cart total round down?',
    reply: 'The total goes through Math.floor in cart.ts. Math.round keeps the cents.',
  },
  {
    id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a03',
    vendor: 'cursor',
    repo: 'web',
    minutesAgo: 38,
    ask: 'Make the product grid two columns on phones',
    reply: 'The grid is two columns under 640px now, with the gap from the design tokens.',
  },
  {
    id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a04',
    vendor: 'copilot',
    repo: 'api',
    minutesAgo: 75,
    ask: 'Write tests for the coupon parser',
    reply: 'Added 12 tests for the coupon parser: expired codes, stacked codes and lower case.',
  },
  {
    id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a05',
    vendor: 'gemini',
    repo: 'web',
    minutesAgo: 160,
    ask: 'Explain how an order moves from paid to shipped',
    reply: 'An order goes paid, packed, shipped. The warehouse webhook moves it to packed.',
  },
  {
    id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a06',
    vendor: 'opencode',
    repo: 'api',
    minutesAgo: 300,
    ask: 'Bump the Stripe SDK and fix what breaks',
    reply: 'Stripe is on the new SDK. Two calls changed shape; both are fixed and tested.',
  },
  {
    id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a07',
    vendor: 'claude',
    repo: 'web',
    minutesAgo: 1500,
    ask: 'Move the checkout form to React Hook Form',
    reply: 'The checkout form runs on React Hook Form, with the same validation messages.',
  },
];

function claudeDir(home: string, cwd: string): string {
  return join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

function track(path: string): string {
  if (!existsSync(path)) written.push(path);
  return path;
}

/** A Claude Code transcript as the real one writes it: the ask, each tool and its result, the reply. */
function transcriptLines(chat: SampleChat, cwd: string, asked: Date): string {
  const base = { sessionId: chat.id, cwd, gitBranch: 'main', version: 'readme', userType: 'external', isSidechain: false };
  const at = (seconds: number): string => new Date(asked.getTime() + seconds * 1000).toISOString();
  const lines: Record<string, unknown>[] = [
    { ...base, type: 'user', parentUuid: null, uuid: `${chat.id}-u0`, timestamp: at(0), message: { role: 'user', content: chat.ask } },
  ];
  let parent = `${chat.id}-u0`;
  (chat.steps ?? []).forEach((step, index) => {
    const toolId = `toolu_readme_${index}`;
    const use = `${chat.id}-t${index}`;
    const result = `${chat.id}-r${index}`;
    lines.push({
      ...base,
      type: 'assistant',
      parentUuid: parent,
      uuid: use,
      timestamp: at(2 + index * 4),
      message: { id: `msg_${index}`, type: 'message', role: 'assistant', model: 'claude-opus-4', content: [{ type: 'tool_use', id: toolId, name: step.name, input: step.input }] },
    });
    lines.push({
      ...base,
      type: 'user',
      parentUuid: use,
      uuid: result,
      timestamp: at(4 + index * 4),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: step.result }] },
    });
    parent = result;
  });
  lines.push({
    ...base,
    type: 'assistant',
    parentUuid: parent,
    uuid: `${chat.id}-a`,
    timestamp: at(30),
    message: { id: 'msg_reply', type: 'message', role: 'assistant', model: 'claude-opus-4', content: [{ type: 'text', text: chat.reply }] },
  });
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function writeChats(): void {
  const env = rig();
  const handoff = join(env.harborHome, 'handoff');
  mkdirSync(handoff, { recursive: true });
  for (const chat of CHATS) {
    const cwd = chat.repo === 'api' ? env.repos.api : env.repos.web;
    const repo = chat.repo === 'api' ? 'shop-api' : 'shop-web';
    const asked = new Date(Date.now() - chat.minutesAgo * 60_000);
    const answered = new Date(asked.getTime() + 30_000);
    let transcriptPath: string | null = null;
    if (chat.vendor === 'claude') {
      const dir = claudeDir(env.home, cwd);
      mkdirSync(dir, { recursive: true });
      transcriptPath = track(join(dir, `${chat.id}.jsonl`));
      writeFileSync(transcriptPath, transcriptLines(chat, cwd, asked));
    }
    writeFileSync(
      track(join(handoff, `snap-${chat.vendor}-${chat.id}.json`)),
      JSON.stringify({
        v: 1,
        vendor: chat.vendor,
        sessionId: chat.id,
        originUrl: `https://github.com/example/${repo}.git`,
        cwd,
        branch: 'main',
        transcriptPath,
        title: chat.ask,
        prompts: [{ at: asked.toISOString(), text: chat.ask }],
        lastReply: chat.reply,
        at: answered.toISOString(),
      }),
    );
  }
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  // Let fades and the list's first read settle.
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
}

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${running.env.webOrigin}${path}`);
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/** Guardrails a person would turn on, so the pages show them working. */
const GUARDRAILS: readonly (readonly [string, 'block' | 'hold', string])[] = [
  ['git push --force', 'block', 'It overwrites the remote branch and drops what others pushed.'],
  ['git reset --hard', 'block', 'Uncommitted work is gone for good.'],
  ['prisma migrate reset', 'block', 'It wipes every row in the database.'],
  ['terraform apply', 'block', 'Infrastructure changes go through the deploy pipeline.'],
  ['npm publish', 'hold', 'Releases ship to every user; ask first.'],
  ['git branch -D', 'hold', 'An unmerged branch would be lost.'],
];

test.beforeAll(async () => {
  await resetFixtures();
  writeChats();
  for (const [command, mode, because] of GUARDRAILS) {
    await harbor(['guardrails', 'add', command, mode, '--because', because, '--yes']);
  }
  running = await launchApp();
  // One size for every picture, in the dark look.
  await running.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window?.setSize(1440, 900);
    window?.center();
  });
  await running.page.evaluate(() => localStorage.setItem('vite-ui-theme', 'dark'));
  await running.page.reload();
});

test.afterAll(async () => {
  await running?.close();
  // The scratch account started with none on: take every one off again.
  const listed = JSON.parse(await harbor(['guardrails', '--json'])) as { rows?: { shortId: string }[] };
  for (const row of listed.rows ?? []) await harbor(['guardrails', 'rm', row.shortId, '--yes']);
  for (const path of written) rmSync(path, { recursive: true, force: true });
  await resetFixtures();
});

test('the README pictures', async () => {
  test.setTimeout(240_000);
  const page = running.page;

  await open(page, `/threads?thread=${OPEN_ID}`);
  await expect(page.getByText('10 requests a minute per user').first()).toBeVisible();
  await shot(page, 'code-chat');

  await open(page, '/threads');
  await page.getByRole('group', { name: 'New chat' }).getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(page.locator('textarea[data-reply-box]')).toBeVisible();
  await page.locator('textarea[data-reply-box]').fill('Add a coupon field to checkout and test it end to end');
  await shot(page, 'code-new-chat');

  for (const [path, name] of [
    ['/home', 'app-home'],
    ['/fix', 'app-to-fix'],
    ['/knowledge?type=instructions', 'app-rule'],
    ['/knowledge?type=learnings', 'app-learnings'],
    ['/knowledge?type=skills', 'app-skills'],
    ['/blocked', 'app-blocked'],
    ['/changes', 'app-changes'],
  ] as const) {
    await open(page, path);
    await shot(page, name);
  }
  expect(readdirSync(OUT).length).toBeGreaterThan(0);
});
