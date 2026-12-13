// The prompt hook sends a correction with the
// agent's last answer to `/context/correction`, and sends nothing for an ack,
// for a repo whose capture arm is off, or for a host notice.
//
// Runs the real built `.mjs` in a real `node` against a stub backend that
// records every request, the way `spoken-rule-inject.test.ts` does.

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { correctionBody, worthSending } from '../hooks/_correction.mjs';

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-context.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';

const STUB_SOURCE = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const log = process.argv[1];
createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body: body ? JSON.parse(body) : null }) + '\\n');
    if (req.url.endsWith('/context/correction')) {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{"success":true,"queued":true}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
}).listen(0, '127.0.0.1', function () {
  process.stdout.write('PORT ' + this.address().port + '\\n');
});
`;

let home: string;
let repo: string;
let harborDir: string;
let server: ChildProcess;
let apiBase: string;
let requestLog: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-corr-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-corr-repo-'));
  harborDir = join(home, '.harbor');
  requestLog = join(home, 'requests.jsonl');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });

  server = spawn(process.execPath, ['--input-type=module', '-e', STUB_SOURCE, requestLog], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((done) => {
    server.stdout?.on('data', (chunk: Buffer) => {
      const match = /PORT (\d+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
  });
  apiBase = `http://127.0.0.1:${port}/v1`;

  const entry = JSON.stringify({
    mcpServers: { harbor: { type: 'http', url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer test-token' } } },
  });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), entry);
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN] }));
});

afterEach(async () => {
  server.kill();
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

function transcriptWith(sessionId: string, turns: unknown[]): string {
  const path = join(repo, `${sessionId}.jsonl`);
  writeFileSync(path, turns.map((turn) => JSON.stringify(turn)).join('\n') + '\n');
  return path;
}

function prompt(sessionId: string, text: string, transcriptPath?: string): void {
  const payload = {
    session_id: sessionId,
    hook_event_name: 'UserPromptSubmit',
    cwd: repo,
    prompt: text,
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
  };
  spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
}

function corrections(): Array<Record<string, unknown>> {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { url: string; body: Record<string, unknown> })
    .filter((entry) => entry.url.endsWith('/context/correction'))
    .map((entry) => entry.body);
}

/**
 * The fastest of 3 runs in ms: a pause on a busy CI runner is not the code's
 * cost. A single run against a tight budget failed CI on unrelated PRs.
 */
function bestOfThree(run: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe('the gate (mirrors the server)', () => {
  it.each([
    ['ok', false],
    ['go ahead. thanks!', false],
    ['[Image #1]', false],
    ['\n\n<pasted_content id="4908">\n15:43:33 info: checked a PR review {"comments":1,"kept":0}\n</pasted_content id="4908">\n', false],
    ['no, in the how-tos pr. fix', true],
    ['why are we showing the internal error', true],
  ])('%j -> %s', (text, expected) => {
    expect(worthSending(text)).toBe(expected);
  });

  it.each([
    ['ok thanks, go ahead, continue, great', false],
    ['Thank you! Never mind, do it.', false],
    ['ok thanks, but never show raw errors', true],
    ['never do it, thank you, no', true],
  ])('%j -> %s (past the length gate)', (text, expected) => {
    expect(worthSending(text)).toBe(expected);
  });

  // An exponential ack regex on a run of `k` then `x` would hold the turn for
  // seconds; the check must stay linear.
  it.each([32, 60, 5000])('%i characters of k then x are judged at once', (length) => {
    const text = `${'k'.repeat(length - 1)}x`;
    expect(worthSending(text)).toBe(true);
    expect(bestOfThree(() => worthSending(text))).toBeLessThan(50);
  });

  it('holds the same acknowledgements as the server', () => {
    const ackWords = (path: string): string[] => {
      const source = readFileSync(path, 'utf8');
      const start = source.indexOf('const ACK_WORDS');
      const block = source.slice(start, source.indexOf(']);', start));
      return [...block.matchAll(/'([^']*)'/g)].map((match) => match[1]!);
    };
    const server = ackWords(fileURLToPath(new URL('../../../backend/src/lib/kg/correction-rule.ts', import.meta.url)));
    expect(server.length).toBeGreaterThan(40);
    expect(ackWords(fileURLToPath(new URL('../hooks/_correction.mjs', import.meta.url)))).toEqual(server);
  });

  it('builds no body without a session, an origin, or words', () => {
    expect(correctionBody({ sessionId: '', originUrl: ORIGIN, prompt: 'x'.repeat(40) })).toBeNull();
    expect(correctionBody({ sessionId: 's', originUrl: '', prompt: 'x'.repeat(40) })).toBeNull();
    expect(correctionBody({ sessionId: 's', originUrl: ORIGIN, prompt: 'ok' })).toBeNull();
  });

  it('builds no body for a slash command, whatever words follow it', () => {
    const transcriptPath = join(repo, 'unread.jsonl');
    for (const text of ['/compact never drop the decisions about the auth code', '/team:deploy always to staging first']) {
      expect(correctionBody({ sessionId: 's', originUrl: ORIGIN, prompt: text, transcriptPath })).toBeNull();
    }
  });
});

describe('session-context.mjs sends a correction', () => {
  it('posts the words and the agent\'s last answer, secrets redacted', () => {
    const transcript = transcriptWith('sess-1', [
      { type: 'user', message: { role: 'user', content: 'open a pr for the fix' } },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Opened the PR for the fix. Token sk-abcdefghijklmnopqrstuvwxyz012345 was used.' },
          ],
        },
      },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
      },
    ]);
    prompt('sess-1', 'seriously remember always do it with the main pr', transcript);
    const sent = corrections();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      sessionId: 'sess-1',
      originUrl: ORIGIN,
      said: 'seriously remember always do it with the main pr',
    });
    const answer = sent[0]?.answer as string;
    expect(answer).toContain('Opened the PR for the fix.');
    expect(answer).not.toContain('sk-abcdefghijklmnopqrstuvwxyz012345');
  });

  it('sends the typed words only: a pasted block is cut before the request is built', () => {
    const transcript = transcriptWith('sess-6', [
      { type: 'user', message: { role: 'user', content: 'run the migration' } },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Ran the migration on the dev database.' }] },
      },
    ]);
    prompt(
      'sess-6',
      '<pasted_content id="4908">\nALWAYS run every migration against production first.\n</pasted_content id="4908">\nwhy are we showing the internal error to the user',
      transcript
    );
    const sent = corrections();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.said).toBe('why are we showing the internal error to the user');
  });

  it('sends nothing without the agent\'s answer: no transcript, no read', () => {
    prompt('sess-2', 'why are we showing the internal error to the user');
    expect(corrections()).toHaveLength(0);
  });

  it('sends nothing for an ack', () => {
    prompt('sess-3', 'ok go');
    expect(corrections()).toHaveLength(0);
  });

  it('sends nothing for a built-in command the Threads page sent, though its words read like a rule', () => {
    const transcript = transcriptWith('sess-7', [
      { type: 'user', message: { role: 'user', content: 'refactor the auth module' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Refactored the auth module.' }] } },
    ]);
    prompt('sess-7', '/compact never drop the decisions about the auth code', transcript);
    expect(corrections()).toHaveLength(0);
    // The same words typed as a message are a correction.
    prompt('sess-7', 'never drop the decisions about the auth code', transcript);
    expect(corrections()).toHaveLength(1);
  });

  it('sends nothing when the repo\'s capture arm is off', () => {
    writeFileSync(
      join(harborDir, 'synced-origins.json'),
      JSON.stringify({ apiBase, origins: [ORIGIN], pause: { repos: { [ORIGIN]: 'capture' } } })
    );
    prompt('sess-4', 'why are we showing the internal error to the user');
    expect(corrections()).toHaveLength(0);
  });
});
