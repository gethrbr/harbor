import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, expect, it, vi } from 'vitest';

type Answer = { status: number; body: unknown } | null;
type SharedModule = {
  postJson: (url: string, authHeader: string, body: unknown) => Promise<Answer>;
  getJson: (url: string, authHeader: string) => Promise<Answer>;
};

const API_URL = 'http://localhost:8100/v1';
const MCP_URL = 'http://localhost:8101/mcp';
const RECALL_URL = `${API_URL}/workspaces/ws_123/context/bundle`;
const HANDOFFS_URL = `${API_URL}/context/handoffs?originUrl=x`;

let home: string;
let mints: number;
let refreshes: number;

async function loadHook(): Promise<SharedModule> {
  vi.resetModules();
  // @ts-expect-error a plain `.mjs` with no types.
  return (await import('../../hooks/_shared.mjs')) as SharedModule;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-heal-shared-'));
  const harborDir = join(home, '.harbor');
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
  vi.stubEnv('CODEX_HOME', '');
  await mkdir(harborDir, { recursive: true });
  await writeFile(
    join(harborDir, 'auth.json'),
    `${JSON.stringify({ runnerToken: 'runner-1', workspaceId: 'ws_123', apiUrl: API_URL })}\n`
  );
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { harbor: { type: 'http', url: MCP_URL, headers: { Authorization: 'Bearer revoked-mcp' } } } })
  );
  mints = 0;
  refreshes = 0;
  vi.stubGlobal('fetch', async (url: string, init: { headers?: Record<string, string> }) => {
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/auth/runner-token/refresh')) {
      refreshes += 1;
      return json(200, { token: 'runner-2' });
    }
    if (url.endsWith('/context/setup/token')) {
      mints += 1;
      // A real network hop, so the two callers are both waiting on the heal at once.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return json(201, { data: { token: 'mcp-new' } });
    }
    const auth = init.headers?.['Authorization'] ?? init.headers?.['authorization'];
    return auth === 'Bearer mcp-new' ? json(200, { ok: true, handoffs: [] }) : json(401, { error: 'refused' });
  });
});

it('a refused recall and handoff check, fired together, both get through on ONE re-mint', async () => {
  const hook = await loadHook();
  const [recall, handoffs] = await Promise.all([
    hook.postJson(RECALL_URL, 'Bearer revoked-mcp', {}),
    hook.getJson(HANDOFFS_URL, 'Bearer revoked-mcp'),
  ]);
  expect(recall?.status).toBe(200);
  expect(handoffs?.status).toBe(200);
  expect(mints).toBe(1);
  expect(refreshes).toBe(1);
});

it('a caller that 401s after the heal finished reuses it instead of minting again', async () => {
  const hook = await loadHook();
  expect((await hook.postJson(RECALL_URL, 'Bearer revoked-mcp', {}))?.status).toBe(200);
  expect((await hook.getJson(HANDOFFS_URL, 'Bearer revoked-mcp'))?.status).toBe(200);
  expect(mints).toBe(1);
});

it('a GET that is not refused is sent once and never heals', async () => {
  const hook = await loadHook();
  const answer = await hook.getJson(HANDOFFS_URL, 'Bearer mcp-new');
  expect(answer?.status).toBe(200);
  expect(mints).toBe(0);
  expect(refreshes).toBe(0);
});
