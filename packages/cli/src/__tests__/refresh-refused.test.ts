import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SharedModule = {
  postJson: (url: string, authHeader: string, body: unknown) => Promise<{ status: number; body: unknown } | null>;
};

const API_URL = 'http://localhost:8100/v1';
const MCP_URL = 'http://localhost:8101/mcp';
const RECALL_URL = `${API_URL}/workspaces/ws_123/context/bundle`;

let home: string;
let refreshStatus: number;
let calls: string[];

const harborDir = (): string => join(home, '.harbor');
const noteFile = (): string => join(harborDir(), 'refresh-refused.json');

async function signIn(runnerToken: string): Promise<void> {
  await mkdir(harborDir(), { recursive: true });
  await writeFile(
    join(harborDir(), 'auth.json'),
    `${JSON.stringify({ runnerToken, workspaceId: 'ws_123', apiUrl: API_URL })}\n`
  );
}

/** One hook process: a fresh module, one request with a refused bearer. */
async function oneHook(): Promise<void> {
  vi.resetModules();
  // @ts-expect-error a plain `.mjs` with no types.
  const shared = (await import('../../hooks/_shared.mjs')) as SharedModule;
  await shared.postJson(RECALL_URL, 'Bearer revoked-mcp', {});
}

const refreshes = (): number => calls.filter((url) => url.endsWith('/auth/runner-token/refresh')).length;
const mints = (): number => calls.filter((url) => url.endsWith('/context/setup/token')).length;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-refresh-refused-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir());
  vi.stubEnv('CODEX_HOME', '');
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { harbor: { type: 'http', url: MCP_URL, headers: { Authorization: 'Bearer revoked-mcp' } } } })
  );
  await signIn('runner-1');
  refreshStatus = 401;
  calls = [];
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url);
    const status = url.endsWith('/auth/runner-token/refresh') ? refreshStatus : 401;
    return new Response(JSON.stringify({ error: 'refused' }), { status, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe('a refresh the server refused', () => {
  it('is asked for once, not by every hook after it', async () => {
    await oneHook();
    await oneHook();
    await oneHook();

    expect(refreshes()).toBe(1);
    // The note names the token by a fingerprint, never the token itself.
    const note = await readFile(noteFile(), 'utf8');
    expect(note).not.toContain('runner-1');
    expect(JSON.parse(note)).toMatchObject({ status: 401 });
  });

  it('is asked for again at once after a new sign-in', async () => {
    await oneHook();
    await signIn('runner-2');
    await oneHook();

    expect(refreshes()).toBe(2);
  });

  it('is asked for again once the hour has passed', async () => {
    await oneHook();
    const note = JSON.parse(await readFile(noteFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(noteFile(), JSON.stringify({ ...note, at: new Date(Date.now() - 61 * 60_000).toISOString() }));
    await oneHook();

    expect(refreshes()).toBe(2);
  });

  it('ignores a note from the future, as a clock set back would leave', async () => {
    await oneHook();
    const note = JSON.parse(await readFile(noteFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(noteFile(), JSON.stringify({ ...note, at: new Date(Date.now() + 60 * 60_000).toISOString() }));
    await oneHook();

    expect(refreshes()).toBe(2);
  });

  it('after a 429, skips only the refresh: the re-mint is still tried', async () => {
    refreshStatus = 429;
    await oneHook();
    await oneHook();

    expect(refreshes()).toBe(1);
    expect(mints()).toBe(2);
  });

  it('is not noted for a server error, which is not a refusal: each hook still asks', async () => {
    refreshStatus = 500;
    await oneHook();
    await oneHook();

    expect(refreshes()).toBe(2);
    await expect(readFile(noteFile(), 'utf8')).rejects.toThrow();
  });
});
