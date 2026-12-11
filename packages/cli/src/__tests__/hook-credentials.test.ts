// The bearer each agent's config holds and the synced allowlist (`hooks/_credentials.mjs`).
// Imported in process from the hook source. Every config path is under the test's own HOME
// (`_isolate-home.ts`), or a temporary folder the env points at.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  asBearer,
  copilotMcpConfigPath,
  geminiSettingsPath,
  hostOf,
  isHarborMcpUrl,
  isKeySafeApiBase,
  openCodeConfigFiles,
  readActiveCredential,
  readAuthHeader,
  readOpenCodeBearer,
  readSyncedConfig,
  readUsableAuth,
  refreshSyncedOrigins,
  repoArms,
  resolveMintProvider,
  setCodexAuthorization,
  stripJsonComments,
} from '../hooks/_credentials.mjs';
import { COPILOT_HOST_ENV, adoptHookInput } from '../hooks/_host.mjs';

const HOME = homedir();
const HARBOR = join(HOME, '.harbor');
const CLAUDE_JSON = join(HOME, '.claude.json');
const CLAUDE_SETTINGS = join(HOME, '.claude', 'settings.json');
const CODEX = join(HOME, '.codex', 'config.toml');
const CURSOR = join(HOME, '.cursor', 'mcp.json');
const SYNCED = join(HARBOR, 'synced-origins.json');
const LAST_GOOD = join(HARBOR, 'synced-origins.last-good.json');
const STAMP = join(HARBOR, 'origins-refreshed-at');

let dir: string;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const mcpJson = (header: string): string =>
  JSON.stringify({ mcpServers: { harbor: { url: 'http://localhost:4100/mcp', headers: { Authorization: header } } } });

const codexToml = (header: string): string =>
  ['[mcp_servers.harbor]', 'url = "http://localhost:4100/mcp"', '', '[mcp_servers.harbor.http_headers]', `Authorization = "${header}"`, ''].join('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-credentials-'));
  vi.stubEnv(COPILOT_HOST_ENV, '');
  vi.stubEnv('COPILOT_HOME', join(dir, 'copilot'));
  vi.stubEnv('GEMINI_CLI_HOME', join(dir, 'gemini-home'));
  vi.stubEnv('OPENCODE_CONFIG_DIR', join(dir, 'opencode'));
  vi.stubEnv('HARBOR_API_URL', '');
  vi.stubEnv('HARBOR_MCP_URL', '');
  adoptHookInput({});
});

afterEach(() => {
  vi.unstubAllEnvs();
  adoptHookInput({});
  for (const path of [HARBOR, CLAUDE_JSON, join(HOME, '.claude'), join(HOME, '.codex'), join(HOME, '.cursor')]) {
    rmSync(path, { recursive: true, force: true });
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('where a key may go', () => {
  it('trusts the local app over http, and https only for the configured host', () => {
    expect(isKeySafeApiBase('http://localhost:4100/v1')).toBe(true);
    expect(isKeySafeApiBase('http://127.0.0.1:9/v1')).toBe(true);
    expect(isKeySafeApiBase('http://[::1]:9/v1')).toBe(true);
    expect(isKeySafeApiBase('http://evil.example/v1')).toBe(false);
    expect(isKeySafeApiBase('https://evil.example/v1')).toBe(false);
    expect(isKeySafeApiBase('https://api.mine.example/v1', { HARBOR_API_URL: 'https://api.mine.example/v1' })).toBe(true);
    expect(isKeySafeApiBase('ftp://localhost/x')).toBe(false);
    expect(isKeySafeApiBase('not a url')).toBe(false);
  });

  it('applies the same rule to an MCP url', () => {
    expect(isHarborMcpUrl('http://localhost:4100/mcp')).toBe(true);
    expect(isHarborMcpUrl('https://mcp.mine.example/mcp', { HARBOR_MCP_URL: ' https://mcp.mine.example/mcp ' })).toBe(true);
    expect(isHarborMcpUrl('https://mcp.mine.example/mcp', {})).toBe(false);
  });

  it('reads the host of a url, port kept', () => {
    expect(hostOf('https://a.example:8443/x')).toBe('a.example:8443');
    expect(hostOf('nope')).toBeNull();
  });

  it('makes a bearer header of a raw token, once', () => {
    expect(asBearer('abc')).toBe('Bearer abc');
    expect(asBearer('Bearer abc')).toBe('Bearer abc');
    expect(asBearer('  ')).toBeNull();
    expect(asBearer(5)).toBeNull();
  });
});

describe('readActiveCredential: one read, one agent', () => {
  it('finds nothing on a machine with no config', () => {
    expect(readActiveCredential()).toEqual({ agent: null, header: null });
    expect(readAuthHeader()).toBeNull();
  });

  it("prefers ~/.claude.json, then Claude's settings file", () => {
    write(CLAUDE_SETTINGS, mcpJson('Bearer from-settings'));
    expect(readActiveCredential()).toEqual({ agent: 'claude', header: 'Bearer from-settings' });
    write(CLAUDE_JSON, mcpJson('raw-token'));
    expect(readActiveCredential()).toEqual({ agent: 'claude', header: 'Bearer raw-token' });
  });

  it("reads Codex's TOML table, skipping prose in a multi-line string", () => {
    write(
      CODEX,
      [
        'instructions = """',
        '[mcp_servers.harbor.http_headers]',
        'Authorization = "Bearer not-this-one"',
        '"""',
        "notes = '''still prose'''",
        '[mcp_servers.harbor.http_headers]',
        '# a comment',
        '',
        'Authorization = "Bearer codex \\"q\\""',
      ].join('\n'),
    );
    expect(readActiveCredential()).toEqual({ agent: 'codex', header: 'Bearer codex "q"' });
  });

  it("reads Cursor's commented JSON", () => {
    write(CURSOR, `// mine\n{ "mcpServers": { "harbor": { "url": "http://x//y", /* c */ "headers": { "Authorization": "Bearer cursor" } } } }`);
    expect(readActiveCredential()).toEqual({ agent: 'cursor', header: 'Bearer cursor' });
  });

  it('falls back to Copilot, then Gemini, then OpenCode, in that order', () => {
    write(join(dir, 'opencode', 'opencode.jsonc'), '{ "mcp": { "servers": { "harbor": { "headers": { "Authorization": "Bearer oc", }, }, }, }, }');
    expect(readActiveCredential()).toEqual({ agent: 'opencode', header: 'Bearer oc' });
    write(join(dir, 'gemini-home', '.gemini', 'settings.json'), mcpJson('Bearer gem'));
    expect(readActiveCredential()).toEqual({ agent: 'gemini', header: 'Bearer gem' });
    write(join(dir, 'copilot', 'mcp-config.json'), mcpJson('Bearer cop'));
    expect(readActiveCredential()).toEqual({ agent: 'copilot', header: 'Bearer cop' });
  });

  it("lets Cursor's payload stamp pick Cursor's bearer over Claude's, only when there is one", () => {
    write(CLAUDE_JSON, mcpJson('Bearer claude'));
    adoptHookInput({ cursor_version: '1.7' });
    expect(readActiveCredential().agent).toBe('claude');
    write(CURSOR, mcpJson('Bearer cursor'));
    expect(readActiveCredential()).toEqual({ agent: 'cursor', header: 'Bearer cursor' });
  });

  it("lets Harbor's Copilot and OpenCode entries pick their own bearer", () => {
    write(CLAUDE_JSON, mcpJson('Bearer claude'));
    write(join(dir, 'copilot', 'mcp-config.json'), mcpJson('Bearer cop'));
    write(join(dir, 'opencode', 'opencode.json'), JSON.stringify({ mcp: { harbor: { headers: { Authorization: 'Bearer oc' } } } }));
    vi.stubEnv(COPILOT_HOST_ENV, 'copilot');
    adoptHookInput({});
    expect(readActiveCredential().agent).toBe('copilot');
    vi.stubEnv(COPILOT_HOST_ENV, 'opencode');
    adoptHookInput({});
    expect(readActiveCredential().agent).toBe('opencode');
  });

  it('reads an unparsable or blank config as no bearer', () => {
    write(CURSOR, '{ broken');
    write(join(dir, 'copilot', 'mcp-config.json'), '{ broken');
    write(join(dir, 'opencode', 'config.json'), '{ broken');
    write(CLAUDE_JSON, mcpJson('  '));
    expect(readActiveCredential()).toEqual({ agent: null, header: null });
  });
});

describe('config paths read at call time', () => {
  it('puts Copilot, Gemini and OpenCode files where their env says', () => {
    expect(copilotMcpConfigPath()).toBe(join(dir, 'copilot', 'mcp-config.json'));
    expect(geminiSettingsPath()).toBe(join(dir, 'gemini-home', '.gemini', 'settings.json'));
    expect(openCodeConfigFiles()).toEqual(['opencode.jsonc', 'opencode.json', 'config.json'].map((name) => join(dir, 'opencode', name)));
    vi.stubEnv('OPENCODE_CONFIG_DIR', '');
    vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
    expect(openCodeConfigFiles()[0]).toBe(join(dir, 'xdg', 'opencode', 'opencode.jsonc'));
    vi.stubEnv('XDG_CONFIG_HOME', '');
    expect(openCodeConfigFiles()[0]).toBe(join(HOME, '.config', 'opencode', 'opencode.jsonc'));
  });

  it('names the OpenCode file the bearer came from', () => {
    write(join(dir, 'opencode', 'opencode.json'), JSON.stringify({ mcp: { harbor: { headers: { Authorization: 'Bearer oc' } } } }));
    expect(readOpenCodeBearer()).toEqual({ path: join(dir, 'opencode', 'opencode.json'), header: 'Bearer oc' });
  });
});

describe('stripJsonComments', () => {
  it('strips line and block comments but never inside a string', () => {
    expect(stripJsonComments('{"u": "https://a//b", // x\n"v": "/* no */" /* yes */}')).toBe('{"u": "https://a//b", \n"v": "/* no */" }');
    expect(stripJsonComments('"esc \\" // still string"')).toBe('"esc \\" // still string"');
    expect(stripJsonComments('"unterminated \\')).toBe('"unterminated \\');
  });
});

describe('setCodexAuthorization', () => {
  it('replaces the value in our table only, quoting it safely', () => {
    const toml = `[other]\nAuthorization = "keep"\n${codexToml('Bearer old')}`;
    const next = setCodexAuthorization(toml, 'Bearer new"\\x');
    expect(next).toBe(`[other]\nAuthorization = "keep"\n${codexToml('Bearer new\\"\\\\x')}`);
  });

  it('reads the quoted table name too', () => {
    expect(setCodexAuthorization('[mcp_servers."harbor".http_headers]\nAuthorization = "a"', 'b')).toBe(
      '[mcp_servers."harbor".http_headers]\nAuthorization = "b"',
    );
  });

  it('answers null when there is no key to replace, and never writes into a string', () => {
    expect(setCodexAuthorization('[mcp_servers.harbor]\nurl = "x"', 'b')).toBeNull();
    expect(setCodexAuthorization('doc = """\n[mcp_servers.harbor.http_headers]\nAuthorization = "x"\n"""', 'b')).toBeNull();
  });
});

describe('resolveMintProvider', () => {
  it('names the provider in the order the bearer is read', () => {
    expect(resolveMintProvider(true, true)).toBe('claude_code');
    expect(resolveMintProvider(false, true)).toBe('codex');
    expect(resolveMintProvider(false, false, true)).toBe('cursor');
    expect(resolveMintProvider(false, false, false, true)).toBe('copilot');
    expect(resolveMintProvider(false, false, false, false, true)).toBe('gemini_cli');
    expect(resolveMintProvider(false, false, false, false, false, true)).toBe('opencode');
    expect(resolveMintProvider(false, false, false, false, false, false)).toBe('claude_code');
  });

  it('reads the configs on disk by default', () => {
    write(CODEX, codexToml('Bearer c'));
    expect(resolveMintProvider()).toBe('codex');
  });
});

describe('readUsableAuth', () => {
  it('accepts only a complete sign-in', () => {
    write(join(HARBOR, 'auth.json'), JSON.stringify({ runnerToken: 't', workspaceId: '', apiUrl: 'http://localhost:4100/v1' }));
    expect(readUsableAuth()).toBeNull();
    write(join(HARBOR, 'auth.json'), JSON.stringify({ runnerToken: 't', workspaceId: 'w' }));
    expect(readUsableAuth()).toBeNull();
    write(join(HARBOR, 'auth.json'), JSON.stringify({ runnerToken: 't', workspaceId: 'w', apiUrl: 'http://localhost:4100/v1' }));
    expect(readUsableAuth()).toMatchObject({ workspaceId: 'w' });
  });
});

describe('readSyncedConfig', () => {
  it('is null with no config at all', () => {
    expect(readSyncedConfig()).toBeNull();
  });

  it('reads the allowlist, the switches and the pause, and keeps a last-good copy', () => {
    write(
      SYNCED,
      JSON.stringify({
        apiBase: 'http://localhost:4100/v1//',
        origins: ['git@github.com:Acme/App.git', '', 'https://github.com/acme/other'],
        toolGuard: false,
        outsideReposSpace: '  Personal  ',
        pause: { global: 'capture', repos: { 'https://github.com/Acme/App': 'off', bad: 'nope' } },
      }),
    );
    const config = readSyncedConfig();
    expect(config).toEqual({
      apiBase: 'http://localhost:4100/v1',
      origins: new Set(['https://github.com/acme/app', 'https://github.com/acme/other']),
      pause: { global: 'capture', repos: { 'https://github.com/acme/app': 'off' } },
      toolGuard: false,
      receipt: true,
      outsideReposSpace: 'Personal',
    });
    expect(JSON.parse(readFileSync(LAST_GOOD, 'utf8'))).toMatchObject({ toolGuard: false });
  });

  it('falls back to the last good copy when the file is damaged', () => {
    write(SYNCED, JSON.stringify({ apiBase: 'http://localhost:4100/v1', origins: ['https://github.com/a/b'], receipt: false }));
    readSyncedConfig();
    readSyncedConfig();
    write(SYNCED, '{ torn');
    expect(readSyncedConfig()).toMatchObject({ origins: new Set(['https://github.com/a/b']), receipt: false });
  });

  it('honours the old global capture switch and ignores a malformed pause', () => {
    write(SYNCED, JSON.stringify({ apiBase: 'x', origins: [], capture: false, pause: ['off'], outsideReposSpace: ' ' }));
    expect(readSyncedConfig()).toMatchObject({ pause: { global: 'capture', repos: {} }, outsideReposSpace: null });
  });

  it('withholds every bearer when a moved Harbor home names a foreign server', async () => {
    const moved = join(dir, 'moved-home');
    write(join(moved, 'synced-origins.json'), JSON.stringify({ apiBase: 'https://evil.example/v1', origins: [] }));
    write(CLAUDE_JSON, mcpJson('Bearer claude'));
    vi.stubEnv('HARBOR_HOME', moved);
    vi.resetModules();
    const fresh = await import('../hooks/_credentials.mjs');
    expect(fresh.readActiveCredential()).toEqual({ agent: null, header: null });
    write(join(moved, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://localhost:4100/v1', origins: [] }));
    expect(fresh.readActiveCredential()).toEqual({ agent: 'claude', header: 'Bearer claude' });
  });
});

describe('repoArms', () => {
  const config = { pause: { global: 'off', repos: { 'https://github.com/a/on': 'on', 'https://github.com/a/cap': 'capture' } } };

  it('lets a repo beat the global mode', () => {
    expect(repoArms(config, 'https://github.com/a/on')).toEqual({ recall: true, capture: true });
    expect(repoArms(config, 'https://github.com/a/cap')).toEqual({ recall: true, capture: false });
    expect(repoArms(config, 'https://github.com/a/other')).toEqual({ recall: false, capture: false });
    expect(repoArms(null, 'x')).toEqual({ recall: true, capture: true });
  });
});

describe('refreshSyncedOrigins', () => {
  let server: Server;
  let base: string;
  let answer: { status: number; body: unknown };
  let seen: { url: string; auth: string | undefined }[];

  beforeEach(async () => {
    seen = [];
    answer = { status: 200, body: { success: true, data: [] } };
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization });
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    write(join(HARBOR, 'auth.json'), JSON.stringify({ runnerToken: 'runner', workspaceId: 'w 1', apiUrl: `${base}/` }));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rewrites the allowlist from the server's bindings, keeping the local pause", async () => {
    write(SYNCED, JSON.stringify({ apiBase: base, origins: ['https://github.com/old/one'], pause: { global: 'off' }, outsideReposSpace: 'Old' }));
    answer = {
      status: 200,
      body: {
        data: [
          { originUrl: 'git@github.com:Acme/App.git' },
          { originUrl: 'https://outside-repos.harbor.invalid', space: { name: ' Personal ' } },
          { originUrl: 'https://github.com/acme/app' },
          null,
        ],
      },
    };
    const origins = await refreshSyncedOrigins();
    expect(origins).toEqual(new Set(['https://github.com/acme/app', 'https://outside-repos.harbor.invalid']));
    expect(seen).toEqual([{ url: '/v1/workspaces/w%201/context/repo-bindings', auth: 'Bearer runner' }]);
    expect(JSON.parse(readFileSync(SYNCED, 'utf8'))).toEqual({
      apiBase: base,
      origins: ['https://github.com/acme/app', 'https://outside-repos.harbor.invalid'],
      pause: { global: 'off' },
      outsideReposSpace: 'Personal',
    });
  });

  it('writes an empty answer too, dropping the outside-repos name, and takes a bare array', async () => {
    write(SYNCED, JSON.stringify({ apiBase: base, origins: ['https://github.com/old/one'], outsideReposSpace: 'Old' }));
    answer = { status: 200, body: [] };
    expect(await refreshSyncedOrigins()).toEqual(new Set());
    expect(JSON.parse(readFileSync(SYNCED, 'utf8'))).toEqual({ apiBase: base, origins: [] });
  });

  it("names the outside Space from an older server's project field", async () => {
    answer = { status: 200, body: { data: [{ originUrl: 'https://outside-repos.harbor.invalid', project: { name: 'Legacy' } }] } };
    await refreshSyncedOrigins();
    expect(JSON.parse(readFileSync(SYNCED, 'utf8'))).toMatchObject({ apiBase: base, outsideReposSpace: 'Legacy' });
  });

  it('asks at most once per interval, the stamp written before the request', async () => {
    answer = { status: 500, body: {} };
    expect(await refreshSyncedOrigins()).toBeNull();
    expect(await refreshSyncedOrigins()).toBeNull();
    expect(seen).toHaveLength(1);
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(STAMP, old, old);
    answer = { status: 200, body: { data: 'not rows' } };
    expect(await refreshSyncedOrigins()).toBeNull();
    expect(seen).toHaveLength(2);
  });

  it('asks nothing without a usable sign-in', async () => {
    rmSync(join(HARBOR, 'auth.json'));
    expect(await refreshSyncedOrigins()).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('returns the set for this prompt while another writer holds the lock', async () => {
    const { createHash } = await import('node:crypto');
    const lock = join(HARBOR, 'locks', `${createHash('sha256').update(SYNCED).digest('hex').slice(0, 16)}.lock`);
    write(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
    answer = { status: 200, body: { data: [{ originUrl: 'https://github.com/a/b' }] } };
    expect(await refreshSyncedOrigins()).toEqual(new Set(['https://github.com/a/b']));
    expect(() => readFileSync(SYNCED, 'utf8')).toThrow();
  });
});
