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
import { execFileSync } from 'node:child_process';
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
    minutesAgo: 1,
    ask: 'Now write a test that hits the limit',
    steps: [
      { name: 'Read', input: { file_path: 'src/routes/checkout.ts' }, result: '27 lines' },
      { name: 'Write', input: { file_path: 'src/routes/checkout.limit.test.ts', content: '' }, result: 'Created src/routes/checkout.limit.test.ts' },
      { name: 'Bash', input: { command: 'npm test -- checkout', description: 'Run the checkout tests' }, result: 'Tests: 20 passed, 20 total' },
    ],
    reply: [
      'Added `checkout.limit.test.ts`. The 11th checkout in a minute now gets `429`, and guests are limited by IP.',
      '',
      '| Check | Result |',
      '| --- | --- |',
      '| Tests | 20 passed, 2 new |',
      '| Typecheck | Clean |',
      '| Lint | Clean |',
      '',
      'Used vitest, as your rule for shop-api asks. Want me to open a pull request?',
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
  { id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a08', vendor: 'codex', repo: 'api', minutesAgo: 1620, ask: 'Find why the webhook retries twice', reply: 'The handler answers after the 10s timeout, so Stripe retries. It now answers first.' },
  { id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a09', vendor: 'cursor', repo: 'web', minutesAgo: 1700, ask: 'Add dark mode to the account page', reply: 'The account page follows the system theme, with the tokens from the design system.' },
  { id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a10', vendor: 'gemini', repo: 'api', minutesAgo: 2900, ask: 'Write the migration for order notes', reply: 'Added the migration and the column, nullable, with a backfill of empty notes.' },
  { id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a11', vendor: 'copilot', repo: 'web', minutesAgo: 3100, ask: 'Speed up the product page load', reply: 'Images load lazily and the reviews come after the first paint: 1.9s to 0.8s.' },
  { id: '3f6e2a10-8c4d-4b7e-9a21-5d0c7e4b1a12', vendor: 'opencode', repo: 'api', minutesAgo: 4400, ask: 'Explain the refund flow end to end', reply: 'A refund goes from the admin page to Stripe, then the webhook marks the order refunded.' },
];

/**
 * The open chat started on Codex, which added the rate limit, and moved to
 * Claude Code (OPEN_ID), which wrote the test.
 */
const SWITCHED_ID = '9b1c7d2e-4f5a-4c6b-8d7e-1f2a3b4c5d6e';
const SWITCHED_ASK = 'Add rate limiting to the checkout endpoint, 10 requests a minute per user';
const SWITCHED_REPLY =
  'Done. Checkout allows **10 requests a minute per user**, and guests are limited by IP. 18 tests passed.';

/** A Codex session file as Codex writes it: the ask, a shell command and its output, the reply. */
function writeCodexSession(home: string, cwd: string, asked: Date): string {
  const at = (seconds: number): string => new Date(asked.getTime() + seconds * 1000).toISOString();
  const [year = '2026', month = '01', day = '01'] = asked.toISOString().slice(0, 10).split('-');
  const dir = join(home, '.codex', 'sessions', year, month, day);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-${at(0).slice(0, 19).replace(/:/g, '-')}-${SWITCHED_ID}.jsonl`);
  const line = (seconds: number, type: string, payload: Record<string, unknown>): string =>
    JSON.stringify({ timestamp: at(seconds), type, payload });
  writeFileSync(
    track(file),
    [
      line(0, 'session_meta', { id: SWITCHED_ID, cwd, timestamp: at(0) }),
      line(0, 'turn_context', { model: 'gpt-5-codex', cwd }),
      line(0, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: SWITCHED_ASK }] }),
      line(6, 'response_item', {
        type: 'function_call',
        name: 'shell',
        call_id: 'call_1',
        arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test -- checkout'], workdir: cwd }),
      }),
      line(14, 'response_item', { type: 'function_call_output', call_id: 'call_1', output: 'Tests: 18 passed, 18 total' }),
      line(18, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: SWITCHED_REPLY }] }),
    ].join('\n') + '\n',
  );
  return file;
}

/** The checkout route, committed, then changed as the chat changed it: a real diff for the Changes panel. */
function writeCheckoutChange(cwd: string): void {
  const file = join(cwd, 'src', 'routes', 'checkout.ts');
  mkdirSync(join(cwd, 'src', 'routes'), { recursive: true });
  const before = [
    "import { Router } from 'express';",
    '',
    "import { placeOrder } from '../orders';",
    '',
    'export const router = Router();',
    '',
    "router.post('/checkout', async (req, res) => {",
    '  const order = await placeOrder(req.user, req.body.cart);',
    '  res.status(201).json(order);',
    '});',
    '',
  ].join('\n');
  writeFileSync(file, before);
  execFileSync('git', ['add', 'src/routes/checkout.ts'], { cwd });
  execFileSync('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.com', 'commit', '-qm', 'Add the checkout route'], { cwd });
  writeFileSync(
    file,
    before
      .replace("import { Router } from 'express';", "import { Router } from 'express';\nimport { rateLimit, ipKeyGenerator } from 'express-rate-limit';")
      .replace(
        'export const router = Router();',
        [
          'export const router = Router();',
          '',
          '/** 10 checkouts a minute per user; guests by IP. */',
          'const checkoutLimit = rateLimit({',
          '  windowMs: 60_000,',
          '  limit: 10,',
          "  keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip ?? ''),",
          '});',
        ].join('\n'),
      )
      .replace("router.post('/checkout', async", "router.post('/checkout', checkoutLimit, async"),
  );
}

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
  // The open chat's first stretch, on Codex, before it moved to Claude Code.
  const switchedAt = new Date(Date.now() - 6 * 60_000);
  const codexFile = writeCodexSession(env.home, env.repos.api, switchedAt);
  writeFileSync(
    track(join(handoff, `snap-codex-${SWITCHED_ID}.json`)),
    JSON.stringify({
      v: 1,
      vendor: 'codex',
      sessionId: SWITCHED_ID,
      originUrl: 'https://github.com/example/shop-api.git',
      cwd: env.repos.api,
      branch: 'main',
      transcriptPath: codexFile,
      title: SWITCHED_ASK,
      prompts: [{ at: switchedAt.toISOString(), text: SWITCHED_ASK }],
      lastReply: SWITCHED_REPLY,
      at: new Date(switchedAt.getTime() + 20_000).toISOString(),
    }),
  );
  writeCheckoutChange(env.repos.api);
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
  // The rig leaves Codex unwired; the open chat was on Codex, so connect it, in the scratch account
  // only. After the guardrails: init also writes this machine's copy of them, which the hooks and
  // "Would this be stopped?" read.
  try {
    // --server names the rig's own app: --local alone means port 4100, the person's real Harbor.
    const server = `http://localhost:${rig().port}`;
    await harbor(['init', '--local', '--server', server, '--codex', '--no-cursor', '--no-copilot', '--no-gemini', '--no-opencode']);
  } catch (failure) {
    const { stdout = '', stderr = '' } = failure as { stdout?: string; stderr?: string };
    throw new Error(`harbor init: ${stdout.slice(-600)} ${stderr.slice(-600)}`);
  }
  running = await launchApp();
  // One size for every picture, in the dark look.
  await running.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window?.setSize(1440, 900);
    window?.center();
  });
  // The dark look, and the open chat as one chat that moved from Codex to Claude Code (switches.ts).
  const group = {
    id: SWITCHED_ID,
    segments: [
      { sessionId: SWITCHED_ID, vendor: 'codex', at: '' },
      { sessionId: OPEN_ID, vendor: 'claude', at: new Date(Date.now() - 90_000).toISOString() },
    ],
  };
  await running.page.evaluate((switches) => {
    localStorage.setItem('vite-ui-theme', 'dark');
    localStorage.setItem('harbor.threads.switches', switches);
  }, JSON.stringify([group]));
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

  await open(page, `/threads?thread=${SWITCHED_ID}`);
  await expect(page.getByText('20 passed').first()).toBeVisible();
  // Up a little, as a person would, so the Codex stretch and the switch show above Claude Code's.
  await page.waitForTimeout(1500);
  // The hero: the app's sidebar folded away so the chat reads large, from the switch down.
  await page.keyboard.press('Meta+b');
  await page.waitForTimeout(600);
  // Dictation follows this Mac's languages; the README shows English.
  if (await page.getByText('עב', { exact: true }).isVisible()) {
    await page.getByText('עב', { exact: true }).click();
    await expect(page.getByText('EN', { exact: true }).first()).toBeVisible();
  }
  // The right side shows the rules Claude Code got here, the one memory; guardrails have their own card.
  await page.getByText(/^Claude Code's (other )?rules here/).first().evaluate((heading) => heading.scrollIntoView({ block: 'start' }));
  await page.mouse.move(5, 890);
  await page.waitForTimeout(800);
  await shot(page, 'code-hero');
  // Its overlap card: the Hand off menu, every agent the chat can carry on in.
  await page.getByRole('button', { name: /^Hand off/ }).first().click();
  const menu = page.getByRole('menu').first();
  await expect(menu).toBeVisible();
  await page.waitForTimeout(500);
  await menu.screenshot({ path: join(OUT, 'code-hero-handoff.png') });
  await page.keyboard.press('Escape');
  // Back to the top of the side panel, its guardrails, for the full-window picture.
  await page.getByPlaceholder("Search Harbor's memory").evaluate((box) => box.scrollIntoView({ block: 'end' }));
  await page.keyboard.press('Meta+b');
  await page.waitForTimeout(600);
  await page.mouse.move(680, 450);
  await page.mouse.wheel(0, -200);
  await page.mouse.move(120, 820);
  await page.waitForTimeout(800);
  await shot(page, 'code-chat');

  await page.getByRole('tab', { name: /^Changes/ }).click();
  await shot(page, 'code-changes');
  await page.getByRole('tab', { name: 'Memory', exact: true }).click();

  await page.getByRole('button', { name: /^Hand off/ }).first().click();
  await shot(page, 'code-handoff');
  await page.keyboard.press('Escape');

  await open(page, '/threads');
  await page.getByRole('group', { name: 'New chat' }).getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(page.locator('textarea[data-reply-box]')).toBeVisible();
  await page.locator('textarea[data-reply-box]').fill('Add a coupon field to checkout and test it end to end');
  await shot(page, 'code-new-chat');
  await page.getByRole('button', { name: /Default model/ }).first().click();
  await expect(page.getByRole('tablist', { name: 'Agents' })).toBeVisible();
  await shot(page, 'code-agents');
  await page.keyboard.press('Escape');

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
