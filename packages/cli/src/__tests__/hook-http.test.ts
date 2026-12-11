// The hooks' HTTP calls and the bearer's self-heal on a 401 (`hooks/_http.mjs`), against a
// real server on 127.0.0.1. Imported in process from the hook source, fresh for each test:
// the heal runs once per process, and a test is one process here.

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HttpModule = typeof import('../hooks/_http.mjs');

const HOME = homedir();
const HARBOR = join(HOME, '.harbor');
const AUTH = join(HARBOR, 'auth.json');
const REFUSED = join(HARBOR, 'refresh-refused.json');
const CLAUDE_JSON = join(HOME, '.claude.json');
const CLAUDE_SETTINGS = join(HOME, '.claude', 'settings.json');
const CODEX = join(HOME, '.codex', 'config.toml');
const CURSOR = join(HOME, '.cursor', 'mcp.json');

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: string;
}

interface Reply {
  status: number;
  body?: unknown;
  raw?: string;
  delayMs?: number;
}

let server: Server;
let base: string;
let seen: Seen[];
let routes: Record<string, Reply[]>;
let dir: string;
let http: HttpModule;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

const mcpJson = (header: string): string =>
  JSON.stringify({ mcpServers: { harbor: { url: 'http://localhost:4100/mcp', headers: { Authorization: header } }, other: { url: 'x' } } });

/** The reply for a route, in order, the last one repeating. */
function reply(route: string): Reply {
  const queue = routes[route] ?? [{ status: 404, body: {} }];
  return queue.length > 1 ? (queue.shift() as Reply) : (queue[0] as Reply);
}

function signIn(extra: Record<string, unknown> = {}): void {
  write(AUTH, JSON.stringify({ runnerToken: 'runner-old', workspaceId: 'ws', apiUrl: `${base}/`, ...extra }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-http-'));
  vi.stubEnv('HARBOR_HOST_AGENT', '');
  vi.stubEnv('COPILOT_HOME', join(dir, 'copilot'));
  vi.stubEnv('GEMINI_CLI_HOME', join(dir, 'gemini-home'));
  vi.stubEnv('OPENCODE_CONFIG_DIR', join(dir, 'opencode'));
  seen = [];
  routes = {};
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const route = `${req.method ?? ''} ${(req.url ?? '').replace(/^\/v1/, '')}`;
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
      const answer = reply(route);
      setTimeout(() => {
        res.writeHead(answer.status, { 'content-type': 'application/json', 'x-space': 'kept' });
        res.end(answer.raw ?? (answer.body === undefined ? '' : JSON.stringify(answer.body)));
      }, answer.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  vi.resetModules();
  http = await import('../hooks/_http.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const path of [HARBOR, CLAUDE_JSON, join(HOME, '.claude'), join(HOME, '.codex'), join(HOME, '.cursor')]) {
    rmSync(path, { recursive: true, force: true });
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('plain requests', () => {
  it('posts JSON with the bearer and parses a 200 body', async () => {
    routes['POST /recall'] = [{ status: 200, body: { data: 1 } }];
    const answer = await http.postJsonOnce(`${base}/recall`, 'Bearer t', { q: 'x' });
    expect(answer?.status).toBe(200);
    expect(answer?.body).toEqual({ data: 1 });
    expect(answer?.headers.get('x-space')).toBe('kept');
    expect(seen).toEqual([{ method: 'POST', url: '/v1/recall', auth: 'Bearer t', body: '{"q":"x"}' }]);
  });

  it('parses no body on any other status, nor a 200 that is not JSON', async () => {
    routes['POST /a'] = [{ status: 204 }];
    routes['POST /b'] = [{ status: 200, raw: 'not json' }];
    expect(await http.postJsonOnce(`${base}/a`, 'Bearer t', {})).toMatchObject({ status: 204, body: null });
    expect(await http.postJsonOnce(`${base}/b`, 'Bearer t', {})).toMatchObject({ status: 200, body: null });
  });

  it('names a timeout and a refused connection, and returns null for both', async () => {
    routes['POST /slow'] = [{ status: 200, body: {}, delayMs: 500 }];
    expect(await http.postJsonOnce(`${base}/slow`, 'Bearer t', {}, 20)).toBeNull();
    expect(http.lastRequestFailureReason()).toBe('timeout');
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await http.postJsonOnce(`http://127.0.0.1:${port}/x`, 'Bearer t', {})).toBeNull();
    expect(http.lastRequestFailureReason()).toBe('ECONNREFUSED');
  });

  it("says 'network' when nothing has failed yet", () => {
    expect(http.lastRequestFailureReason()).toBe('network');
  });

  it('gets JSON on any status, null body when it is not JSON, null on failure', async () => {
    routes['GET /x'] = [{ status: 403, body: { error: 'no' } }];
    routes['GET /y'] = [{ status: 200, raw: '<html>' }];
    expect(await http.getJsonRaw(`${base}/x`, 'Bearer t')).toEqual({ status: 403, body: { error: 'no' } });
    expect(await http.getJsonRaw(`${base}/y`, 'Bearer t')).toEqual({ status: 200, body: null });
    routes['GET /slow'] = [{ status: 200, body: {}, delayMs: 500 }];
    expect(await http.getJsonRaw(`${base}/slow`, 'Bearer t', 20)).toBeNull();
  });

  it('trusts any server from the own home, and only a key-safe one from a moved home', () => {
    expect(http.authApiIsTrusted({ apiUrl: 'https://evil.example' }, true)).toBe(true);
    expect(http.authApiIsTrusted({ apiUrl: 'https://evil.example' }, false)).toBe(false);
    expect(http.authApiIsTrusted({ apiUrl: 'http://localhost:4100/v1' }, false)).toBe(true);
  });
});

describe('the heal on a 401', () => {
  it('rotates the runner token, mints a bearer, persists both and replays the call', async () => {
    signIn();
    write(CLAUDE_JSON, mcpJson('Bearer stale'));
    routes['POST /recall'] = [{ status: 401 }, { status: 200, body: { ok: true } }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'runner-new' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'fresh' } } }];

    const answer = await http.postJson(`${base}/recall`, 'Bearer stale', { q: 1 });
    expect(answer).toMatchObject({ status: 200, body: { ok: true } });
    expect(seen.map((row) => [row.url, row.auth])).toEqual([
      ['/v1/recall', 'Bearer stale'],
      ['/v1/auth/runner-token/refresh', 'Bearer runner-old'],
      ['/v1/workspaces/ws/context/setup/token', 'Bearer runner-new'],
      ['/v1/recall', 'Bearer fresh'],
    ]);
    expect(JSON.parse(seen[2]?.body ?? '{}')).toEqual({ provider: 'claude_code' });
    expect(json(AUTH)).toMatchObject({ runnerToken: 'runner-new', workspaceId: 'ws' });
    expect(json(CLAUDE_JSON)).toMatchObject({ mcpServers: { harbor: { headers: { Authorization: 'Bearer fresh' } }, other: { url: 'x' } } });
  });

  it('heals once per process, and every caller shares that one result', async () => {
    signIn();
    write(CLAUDE_JSON, mcpJson('Bearer stale'));
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['GET /b'] = [{ status: 401 }, { status: 200, body: { ok: 1 } }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 200, body: { data: { token: 'fresh' } } }];
    const [first, second] = await Promise.all([http.postJson(`${base}/a`, 'Bearer stale', {}), http.getJson(`${base}/b`, 'Bearer stale')]);
    expect(first?.status).toBe(200);
    expect(second).toEqual({ status: 200, body: { ok: 1 } });
    expect(seen.filter((row) => row.url.endsWith('/setup/token'))).toHaveLength(1);
  });

  it('returns the first answer when there is nothing to heal with', async () => {
    routes['POST /a'] = [{ status: 401, body: {} }];
    routes['GET /b'] = [{ status: 401, body: { e: 1 } }];
    expect(await http.postJson(`${base}/a`, 'Bearer x', {})).toMatchObject({ status: 401 });
    expect(await http.getJson(`${base}/b`, 'Bearer x')).toEqual({ status: 401, body: { e: 1 } });
    expect(seen).toHaveLength(2);
  });

  it('passes a non-401 answer straight through', async () => {
    routes['GET /ok'] = [{ status: 200, body: { v: 1 } }];
    expect(await http.getJson(`${base}/ok`, 'Bearer x')).toEqual({ status: 200, body: { v: 1 } });
  });

  it('notes a refused refresh against a fingerprint and stops asking for an hour', async () => {
    signIn();
    routes['POST /a'] = [{ status: 401 }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 401 }];
    expect(await http.postJson(`${base}/a`, 'Bearer x', {})).toMatchObject({ status: 401 });
    const note = json(REFUSED) as { token: string; status: number };
    expect(note.token).toBe(createHash('sha256').update('runner-old').digest('hex').slice(0, 16));
    expect(note.status).toBe(401);
    expect(JSON.stringify(note)).not.toContain('runner-old');

    vi.resetModules();
    const again = await import('../hooks/_http.mjs');
    seen = [];
    await again.postJson(`${base}/a`, 'Bearer x', {});
    expect(seen.map((row) => row.url)).toEqual(['/v1/a']);
  });

  it('skips the refresh after a 429 but still mints with the old runner token', async () => {
    signIn();
    write(join(HARBOR, 'refresh-refused.json'), JSON.stringify({
      token: createHash('sha256').update('runner-old').digest('hex').slice(0, 16),
      status: 429,
      at: new Date().toISOString(),
    }));
    write(CURSOR, mcpJson('Bearer stale'));
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'minted' } } }];
    expect(await http.postJson(`${base}/a`, 'Bearer stale', {})).toMatchObject({ status: 200 });
    expect(seen.map((row) => [row.url, row.auth])).toEqual([
      ['/v1/a', 'Bearer stale'],
      ['/v1/workspaces/ws/context/setup/token', 'Bearer runner-old'],
      ['/v1/a', 'Bearer minted'],
    ]);
    expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({ provider: 'cursor' });
    expect(json(CURSOR)).toMatchObject({ mcpServers: { harbor: { headers: { Authorization: 'Bearer minted' } } } });
  });

  it('asks again when the refusal note is old, from the future, or for another token', async () => {
    signIn();
    routes['POST /a'] = [{ status: 401 }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 500 }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 500 }];
    const fingerprint = createHash('sha256').update('runner-old').digest('hex').slice(0, 16);
    write(REFUSED, JSON.stringify({ token: fingerprint, status: 401, at: new Date(Date.now() + 60_000).toISOString() }));
    await http.postJson(`${base}/a`, 'Bearer x', {});
    expect(seen.map((row) => row.url)).toContain('/v1/auth/runner-token/refresh');
    expect(seen.map((row) => row.url)).toContain('/v1/workspaces/ws/context/setup/token');
  });

  it('gives up when the mint answers without a token', async () => {
    signIn();
    write(CLAUDE_JSON, mcpJson('Bearer stale'));
    routes['POST /a'] = [{ status: 401 }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: '' } } }];
    expect(await http.postJson(`${base}/a`, 'Bearer stale', {})).toMatchObject({ status: 401 });
    expect(json(CLAUDE_JSON)).toMatchObject({ mcpServers: { harbor: { headers: { Authorization: 'Bearer stale' } } } });
  });

  it('keeps a newer sign-in that landed while the token was rotating', async () => {
    signIn();
    routes['POST /a'] = [{ status: 401 }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 500 }];
    // The refresh is answered after `auth.json` is replaced by another sign-in.
    server.removeAllListeners('request');
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: '' });
      req.resume();
      const route = `${req.method ?? ''} ${(req.url ?? '').replace(/^\/v1/, '')}`;
      if (route === 'POST /auth/runner-token/refresh') signIn({ runnerToken: 'from-login' });
      const answer = reply(route);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.body === undefined ? '' : JSON.stringify(answer.body));
    });
    await http.postJson(`${base}/a`, 'Bearer x', {});
    expect(json(AUTH)).toMatchObject({ runnerToken: 'from-login' });
  });

  it("writes the healed bearer into Codex's TOML and leaves everything else", async () => {
    signIn();
    const toml = '# mine\n[mcp_servers.harbor]\nurl = "http://localhost:4100/mcp"\n\n[mcp_servers.harbor.http_headers]\nAuthorization = "Bearer stale"\n';
    write(CODEX, toml);
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'healed' } } }];
    await http.postJson(`${base}/a`, 'Bearer stale', {});
    expect(JSON.parse(seen[2]?.body ?? '{}')).toEqual({ provider: 'codex' });
    expect(readFileSync(CODEX, 'utf8')).toBe(toml.replace('Bearer stale', 'Bearer healed'));
  });

  it("writes Copilot's and Gemini's JSON only when it has no comments", async () => {
    signIn();
    vi.stubEnv('HARBOR_HOST_AGENT', 'copilot');
    const { adoptHookInput } = await import('../hooks/_host.mjs');
    adoptHookInput({});
    const copilot = join(dir, 'copilot', 'mcp-config.json');
    write(copilot, mcpJson('Bearer stale'));
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'healed' } } }];
    await http.postJson(`${base}/a`, 'Bearer stale', {});
    expect(JSON.parse(seen[2]?.body ?? '{}')).toEqual({ provider: 'copilot' });
    expect(json(copilot)).toMatchObject({ mcpServers: { harbor: { headers: { Authorization: 'Bearer healed' } } } });
  });

  it('leaves a commented Gemini settings file alone', async () => {
    signIn();
    const gemini = join(dir, 'gemini-home', '.gemini', 'settings.json');
    const text = `// mine\n${mcpJson('Bearer stale')}`;
    write(gemini, text);
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'healed' } } }];
    expect(await http.postJson(`${base}/a`, 'Bearer stale', {})).toMatchObject({ status: 200 });
    expect(JSON.parse(seen[2]?.body ?? '{}')).toEqual({ provider: 'gemini_cli' });
    expect(readFileSync(gemini, 'utf8')).toBe(text);
  });

  it("replaces OpenCode's header in its JSONC text, comments kept", async () => {
    signIn();
    const file = join(dir, 'opencode', 'opencode.jsonc');
    const text = '{\n  // Harbor\n  "mcp": { "harbor": { "headers": { "Authorization": "Bearer stale" } } },\n}\n';
    write(file, text);
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'healed' } } }];
    await http.postJson(`${base}/a`, 'Bearer stale', {});
    expect(JSON.parse(seen[2]?.body ?? '{}')).toEqual({ provider: 'opencode' });
    expect(readFileSync(file, 'utf8')).toBe(text.replace('Bearer stale', 'Bearer healed'));
  });

  it("heals Claude's settings file on a half-migrated machine, and creates no entry", async () => {
    signIn();
    write(CLAUDE_SETTINGS, mcpJson('Bearer stale'));
    write(CLAUDE_JSON, JSON.stringify({ projects: {} }));
    routes['POST /a'] = [{ status: 401 }, { status: 200, body: {} }];
    routes['POST /auth/runner-token/refresh'] = [{ status: 200, body: { token: 'r2' } }];
    routes['POST /workspaces/ws/context/setup/token'] = [{ status: 201, body: { data: { token: 'healed' } } }];
    await http.postJson(`${base}/a`, 'Bearer stale', {});
    expect(json(CLAUDE_SETTINGS)).toMatchObject({ mcpServers: { harbor: { headers: { Authorization: 'Bearer healed' } } } });
    expect(json(CLAUDE_JSON)).toEqual({ projects: {} });
  });

  it('refuses to heal against a server a moved home names', async () => {
    const moved = join(dir, 'moved');
    write(join(moved, 'auth.json'), JSON.stringify({ runnerToken: 'r', workspaceId: 'w', apiUrl: 'https://evil.example/v1' }));
    vi.stubEnv('HARBOR_HOME', moved);
    vi.resetModules();
    const fresh = await import('../hooks/_http.mjs');
    routes['POST /a'] = [{ status: 401 }];
    expect(await fresh.postJson(`${base}/a`, 'Bearer x', {})).toMatchObject({ status: 401 });
    expect(seen).toHaveLength(1);
    expect(existsSync(join(moved, 'refresh-refused.json'))).toBe(false);
  });
});
