import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/repo';

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

let home: string;
let harborDir: string;
let server: Server;
let seen: Seen[];
let answer: number;

const live = (): string => join(harborDir, 'guardrail-fires.jsonl');
const sending = (): string => join(harborDir, 'guardrail-fires.sending.jsonl');

/** One ledger row as `recordFire` writes it, argv and a slashed program included. */
function ledgerRow(): Record<string, unknown> {
  return {
    candidate: 'probe-canary',
    program: '/bin/echo',
    argv: ['echo', 'harbor-canary', '/Users/someone/repo'],
    via: 'direct',
    mode: 'block',
    targetClass: null,
    operandCount: 1,
    sessionId: 'sess-1',
    fireId: 'f_1',
    at: '2026-09-28T05:00:00.000Z',
    originUrl: ORIGIN,
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    req.on('end', () => resolve(text));
  });
}

/** Run the Stop hook as the agent does: a fresh process, JSON on stdin. */
function runStopHook(): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('close', (code) => resolve(code));
    child.stdin.end(JSON.stringify({ hook_event_name: 'Stop' }));
  });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-fires-home-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  seen = [];
  answer = 200;

  server = createServer((req, res) => {
    void readBody(req).then((text) => {
      seen.push({
        method: req.method ?? '',
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body: JSON.parse(text) as Record<string, unknown>,
      });
      res.writeHead(answer, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: answer < 300, data: { received: 1, stored: 1 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  // A machine with no `auth.json`: the API base and this repo's origin, and a
  // key as the Claude MCP entry's bearer.
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: `http://127.0.0.1:${port}/v1`, origins: [ORIGIN] })
  );
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      mcpServers: {
        harbor: { type: 'http', headers: { Authorization: 'Bearer mcp-key' } },
      },
    })
  );
  writeFileSync(live(), `${JSON.stringify(ledgerRow())}\n`);
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

describe('the Stop hook sends the guardrail fires', () => {
  it('posts the ledger to the token-scoped route, projected, and clears it', async () => {
    expect(await runStopHook()).toBe(0);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/v1/context/agent/guardrails/fires',
      authorization: 'Bearer mcp-key',
    });
    expect(seen[0]?.body).toEqual({
      originUrl: ORIGIN,
      fires: [
        {
          candidateKey: 'probe-canary',
          program: 'echo',
          via: 'direct',
          mode: 'BLOCK',
          targetClass: null,
          operandCount: 1,
          sessionId: 'sess-1',
          fireId: 'f_1',
          firedAt: '2026-09-28T05:00:00.000Z',
        },
      ],
    });
    // No path of any kind reached the wire.
    expect(JSON.stringify(seen[0]?.body)).not.toContain('/Users/');
    expect(existsSync(live())).toBe(false);
    expect(existsSync(sending())).toBe(false);
  });

  it('keeps the queue when the server fails, for the next Stop', async () => {
    answer = 503;
    expect(await runStopHook()).toBe(0);

    expect(seen).toHaveLength(1);
    expect(existsSync(live())).toBe(false);
    expect(readFileSync(sending(), 'utf8')).toContain('probe-canary');

    answer = 200;
    expect(await runStopHook()).toBe(0);
    expect(seen).toHaveLength(2);
    expect(existsSync(sending())).toBe(false);
  });

  // A refused key answers every Stop the same way: the queue waits instead of going
  // out again on each turn, and is still there for when the key is fixed.
  it('holds the queue after the key is refused, rather than resending it every Stop', async () => {
    answer = 401;
    expect(await runStopHook()).toBe(0);
    expect(seen).toHaveLength(1);

    answer = 200;
    expect(await runStopHook()).toBe(0);
    expect(seen).toHaveLength(1);
    expect(readFileSync(sending(), 'utf8')).toContain('probe-canary');
  });

  it('sends from a machine with a runner token too, with the hooks\' bearer', async () => {
    writeFileSync(
      join(harborDir, 'auth.json'),
      JSON.stringify({ runnerToken: 'runner', workspaceId: 'ws_1', apiUrl: 'http://127.0.0.1:1/v1' })
    );
    expect(await runStopHook()).toBe(0);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.authorization).toBe('Bearer mcp-key');
    expect(existsSync(live())).toBe(false);
  });

  it('does nothing when the ledger is empty', async () => {
    await rm(live(), { force: true });
    expect(await runStopHook()).toBe(0);
    expect(seen).toHaveLength(0);
  });
});
