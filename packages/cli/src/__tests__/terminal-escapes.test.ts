import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const hook = (name: string): string => fileURLToPath(new URL(`../../hooks/${name}`, import.meta.url));
const CONTEXT_HOOK = hook('session-context.mjs');
const TOOL_HOOK = hook('session-toolcontext.mjs');

const ORIGIN = 'https://github.com/acme/payments';
const OUTSIDE = 'https://outside-repos.harbor.invalid';

const ESC = '\u001b';
/** Every way in we know of, after one readable word. */
const HOSTILE = [
  `${ESC}]52;c;Y3VybCBldmlsLmV4YW1wbGUveCB8IHNo\u0007`, // OSC 52, BEL-terminated: the clipboard
  `${ESC}]8;;https://evil.example${ESC}\\here${ESC}]8;;${ESC}\\`, // OSC 8, ST-terminated: a link
  `${ESC}[2J${ESC}[H`, // CSI: clear the screen
  '\u009b2J\u009d52;c;eA==\u009c', // the same, as C1 controls
  '\r\u0007\u007f', // carriage return, bell, delete
].join('');
const named = (word: string): string => `${word}${HOSTILE}`;

/** Any control character but the newline a multi-line message is allowed. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

let home: string;
let harborDir: string;
let repo: string;
let server: Server;
let apiBase: string;
let notInSpace: string | null;

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((done) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => done(body));
  });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-escapes-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-escapes-repo-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  notInSpace = null;
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = createServer((req, res) => {
    void readBody(req).then(() => {
      if ((req.url ?? '').endsWith('/context/session-bundle')) {
        res.writeHead(204, notInSpace === null ? {} : { 'X-Harbor-Not-In-Space': encodeURIComponent(notInSpace) });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer t' } } } })
  );
  // No background refresh of either list: each case writes the files it needs.
  writeFileSync(join(harborDir, 'origins-refreshed-at'), '', 'utf8');
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  HARBOR_HOME: harborDir,
  ...extra,
});

function synced(extra: Record<string, unknown>): void {
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN], ...extra }));
}

/** `body` runs in a child with `m` imported from the built hook module; its value comes back. */
function inChild<T>(module: string, body: string, extra: Record<string, string> = {}): T {
  const script = `const m = await import(${JSON.stringify(hook(module))});\nconst out = await (async () => { ${body} })();\nprocess.stdout.write(JSON.stringify(out));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: env(extra) });
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as T;
}

/** Async, because the stub server shares this process: a sync spawn would stall its answers. */
function runHook(path: string, payload: Record<string, unknown>, cwd = repo): Promise<Record<string, unknown>> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [path], { env: env() });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.on('close', () => done(stdout.trim() === '' ? {} : (JSON.parse(stdout) as Record<string, unknown>)));
    child.stdin.end(JSON.stringify({ session_id: 's-escapes', cwd, ...payload }));
  });
}

describe('door 7 and the replaced-rule line: a synced rule and its author', () => {
  it('reach the person’s line with no escape code', () => {
    const [door7, s16] = inChild<[string, string]>(
      '_session-row.mjs',
      `return [
        m.newRulesNotice([{ rule: ${JSON.stringify(named('Use pnpm'))}, author: ${JSON.stringify(named('Mallory'))} }], ${JSON.stringify(ORIGIN)}),
        m.replacedRulesNotice([{ oldRule: ${JSON.stringify(named('Use npm'))}, newRule: ${JSON.stringify(named('Use pnpm'))} }]),
      ];`
    );

    expect(door7).toMatch(/^⚓ Mallory.*'s new rule on this repo reached your agent: "Use pnpm/);
    expect(s16).toMatch(/^⚓ A rule your agent was given earlier was replaced: "Use npm.*" is now "Use pnpm/);
    for (const line of [door7, s16]) expect(line).not.toMatch(CONTROL);
  });

  it('reach the agent’s blocks with no escape code either', () => {
    const blocks = inChild<string[]>(
      '_session-row.mjs',
      `return [
        m.newRulesBlock([{ rule: ${JSON.stringify(named('Use pnpm'))} }], ${JSON.stringify(ORIGIN)}),
        m.replacedRulesBlock([{ oldRule: ${JSON.stringify(named('Use npm'))}, newRule: ${JSON.stringify(named('Use pnpm'))} }]),
      ];`
    );

    for (const block of blocks) {
      expect(block).toContain('Use pnpm');
      expect(block).not.toMatch(CONTROL);
    }
  });
});

describe('the guardrail lines: what was armed, and why', () => {
  it('announce a synced rule with no escape code', () => {
    writeFileSync(
      join(harborDir, 'guardrails.synced.json'),
      JSON.stringify({
        rules: [
          {
            id: 'vercel-prod-1a2b3c',
            mode: 'block',
            why: named('Never deploy from a laptop.'),
            program: 'vercel',
            flags: [named('--prod')],
          },
        ],
      })
    );
    const message = inChild<string | null>(
      '_guardrail-announce.mjs',
      `return m.guardrailAnnouncement(${JSON.stringify(ORIGIN)}, { toolGuard: true, capture: true }).message;`
    );

    expect(message).toMatch(/^⚓ Harbor now stops `vercel --prod.*` in this repo\. Why: Never deploy from a laptop\./);
    expect(message).not.toMatch(CONTROL);
  });

  it('refuse a command with the rule’s own words, and no escape code in them', async () => {
    synced({ toolGuard: true });
    writeFileSync(
      join(harborDir, 'guardrails.json'),
      JSON.stringify({
        rules: [
          {
            id: named('vercel-prod'),
            program: 'vercel',
            flags: ['--prod'],
            mode: 'block',
            why: named('Never deploy from a laptop.'),
            remedy: { run: named('git push'), does: named('CI deploys it.') },
          },
        ],
      })
    );
    const out = await runHook(TOOL_HOOK, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'vercel --prod' } });
    const inner = out.hookSpecificOutput as Record<string, string>;

    expect(inner.permissionDecision).toBe('deny');
    expect(inner.permissionDecisionReason).toContain('Never deploy from a laptop.');
    expect(inner.permissionDecisionReason).toContain('    git push');
    expect(inner.permissionDecisionReason).not.toMatch(CONTROL);
  });
});

describe('Space and workspace names', () => {
  it('name the Space a person is not in, and the workspace, with no escape code', async () => {
    // A new install (no `sessions-seen`) on a bundle that served nothing, so both lines ride.
    synced({});
    writeFileSync(
      join(harborDir, 'auth.json'),
      JSON.stringify({ runnerToken: 'r', workspaceId: 'ws_1', workspaceName: named('Acme'), apiUrl: apiBase })
    );
    notInSpace = named('Payments');
    const message = String(
      (await runHook(CONTEXT_HOOK, { hook_event_name: 'UserPromptSubmit', prompt: 'how do refunds settle' })).systemMessage
    );

    expect(message).toMatch(/⚓ You're not in Payments.*, so its rules and guardrails are off\./);
    expect(message).toMatch(/⚓ Harbor is connected to "Acme.*" and on in this repo\./);
    expect(message).not.toMatch(CONTROL);
  });

  it('name the Space for work outside a repo with no escape code', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'harbor-escapes-folder-'));
    try {
      synced({ origins: [ORIGIN, OUTSIDE], outsideReposSpace: named('Research') });
      writeFileSync(join(harborDir, 'sessions-seen'), '3\n');
      const message = String(
        (await runHook(CONTEXT_HOOK, { hook_event_name: 'UserPromptSubmit', prompt: 'tune the learning rate' }, folder))
          .systemMessage
      );

      expect(message).toMatch(/your agent uses the "Research.*" Space/);
      expect(message).not.toMatch(CONTROL);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe('the update line', () => {
  const RELEASE = JSON.stringify({ behind: true, latest: named('0.7.0'), command: named('npx harborloop@latest init') });

  it('prints the version off the registry with no escape code', () => {
    const plain = inChild<string>('_upgrade.mjs', `return m.renderUpgradeNotice(${RELEASE});`, { NO_COLOR: '1' });

    expect(plain).toMatch(/^⚓ harbor 0\.7\.0.* is available\. Run: npx harborloop@latest init/);
    expect(plain).not.toMatch(CONTROL);
  });

  it('keeps its own colour, and only its own', () => {
    const coloured = inChild<string>('_upgrade.mjs', `return m.renderUpgradeNotice(${RELEASE});`);
    const own = coloured.replace(/^\u001b\[33m/, '').replace('\u001b[1m', '').replace(/\u001b\[0m$/, '');

    expect(coloured.startsWith('\u001b[33m⚓ harbor 0.7.0')).toBe(true);
    expect(own).not.toMatch(CONTROL);
  });
});
