import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SharedModule = {
  postJson: (url: string, authHeader: string, body: unknown) => Promise<{ status: number; body: unknown } | null>;
  lockPathFor: (targetPath: string) => string;
};

const API_URL = 'http://localhost:8100/v1';
const MCP_URL = 'http://localhost:8101/mcp';
const RECALL_URL = `${API_URL}/workspaces/ws_123/context/bundle`;

let home: string;
/** Runs while the refresh request is "on the network", before its answer. */
let duringRefresh: () => Promise<void>;

const harborDir = (): string => join(home, '.harbor');
const authFile = (): string => join(harborDir(), 'auth.json');

async function signIn(runnerToken: string, extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(harborDir(), { recursive: true });
  await writeFile(authFile(), `${JSON.stringify({ runnerToken, workspaceId: 'ws_123', apiUrl: API_URL, ...extra })}\n`);
}

async function stored(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(authFile(), 'utf8')) as Record<string, unknown>;
}

async function loadHook(): Promise<SharedModule> {
  vi.resetModules();
  // @ts-expect-error a plain `.mjs` with no types.
  return (await import('../../hooks/_shared.mjs')) as SharedModule;
}

/** One hook process whose recall bearer was refused, so it heals. */
async function oneHook(shared?: SharedModule): Promise<void> {
  const hook = shared ?? (await loadHook());
  await hook.postJson(RECALL_URL, 'Bearer revoked-mcp', {});
}

/** Another process holding `auth.json`'s lock for `ms`, then letting go. Resolves once it holds it. */
function holdAuthLockFor(lockPath: string, ms: number): Promise<void> {
  const script = `
    const fs = await import('node:fs');
    fs.mkdirSync(${JSON.stringify(join(harborDir(), 'locks'))}, { recursive: true });
    fs.writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'other' }), { flag: 'wx' });
    process.stdout.write('held\\n');
    setTimeout(() => { fs.rmSync(${JSON.stringify(lockPath)}, { force: true }); }, ${ms});
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { PATH: process.env.PATH ?? '', HOME: home },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    child.stdout.on('data', () => resolve());
    child.on('exit', (code) => (code === 0 ? undefined : reject(new Error(`holder exited ${code}`))));
  });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-rotation-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir());
  vi.stubEnv('CODEX_HOME', '');
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { harbor: { type: 'http', url: MCP_URL, headers: { Authorization: 'Bearer revoked-mcp' } } } })
  );
  await signIn('runner-1', { email: 'dev@acme.test' });
  duringRefresh = async () => {};
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/auth/runner-token/refresh')) {
      await duringRefresh();
      return new Response(JSON.stringify({ token: 'runner-2' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'refused' }), { status: 401, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

describe('a runner token the heal rotated', () => {
  it('is stored, beside every other field of the sign-in', async () => {
    await oneHook();
    expect(await stored()).toEqual({ runnerToken: 'runner-2', workspaceId: 'ws_123', apiUrl: API_URL, email: 'dev@acme.test' });
  });

  it('never writes over a sign-in that changed while the refresh was on the network', async () => {
    duringRefresh = async () => {
      await signIn('runner-from-login', { workspaceId: 'ws_other' });
    };
    await oneHook();
    expect(await stored()).toMatchObject({ runnerToken: 'runner-from-login', workspaceId: 'ws_other' });
  });

  it('keeps fields another writer added during the refresh', async () => {
    duringRefresh = async () => {
      await signIn('runner-1', { email: 'dev@acme.test', mcpUrl: MCP_URL });
    };
    await oneHook();
    expect(await stored()).toMatchObject({ runnerToken: 'runner-2', mcpUrl: MCP_URL });
  });

  it('waits for a writer briefly holding auth.json, instead of dropping the rotation', async () => {
    const shared = await loadHook();
    const lock = shared.lockPathFor(authFile());
    duringRefresh = () => holdAuthLockFor(lock, 150);
    await oneHook(shared);
    expect((await stored()).runnerToken).toBe('runner-2');
  });

  it('gives up quietly when the lock stays held, and leaves the file alone', async () => {
    const shared = await loadHook();
    const lock = shared.lockPathFor(authFile());
    duringRefresh = () => holdAuthLockFor(lock, 3_000);
    await expect(oneHook(shared)).resolves.toBeUndefined();
    expect((await stored()).runnerToken).toBe('runner-1');
  });
});
