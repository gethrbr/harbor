import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENDPOINTS = {
  apiUrl: 'http://localhost:8100/v1',
  mcpUrl: 'http://localhost:8101/mcp',
  webUrl: 'http://localhost:5174',
};
const ORIGIN = 'https://github.com/acme/api';
const SYNC_URL = `${ENDPOINTS.apiUrl}/workspaces/ws_acme/context/guardrails/sync?spaces=1`;

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return {
    ...actual,
    // `login` asks the server whether the stored token is still live before reusing it.
    listWorkspaces: vi.fn(async () => []),
    mintMcpToken: vi.fn(async (_a: string, _b: string, _c: string, provider: string) => ({
      token: `mcp-${provider}`,
      expiresIn: '90d',
      connectionId: `conn_${provider}`,
    })),
    listSpaces: vi.fn(async () => []),
    listRepoBindings: vi.fn(async () => [
      {
        id: 'rb_1',
        originUrl: ORIGIN,
        displayName: 'acme/api',
        syncEnabled: true,
        spaceId: null,
        spaceName: null,
      },
    ]),
    createRepoBinding: vi.fn(),
  };
});

let home: string;
let cwd: string;

const synced = (): string => join(home, '.harbor', 'guardrails.synced.json');

/** Answers the runner-token rule route with one BLOCK rule, and nothing else. */
function guardrailRoute(): ReturnType<typeof vi.fn> {
  return vi.fn(async (url: string) => {
    if (url !== SYNC_URL) return new Response('{}', { status: 404 });
    return new Response(
      JSON.stringify({
        success: true,
        data: [
          {
            id: 'cguard_deploy',
            title: 'Deploying to prod from a laptop skips the release checks.',
            mode: 'BLOCK',
            matcher: { id: 'journey-deploy-prod', program: 'journey-deploy', argv: ['prod'] },
            remedy: { run: 'npm run deploy:staging', does: 'Ships to staging.' },
            spaceId: null,
            evidence: { fires: 3 },
          },
        ],
        repoSpaces: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-init-guardrails-'));
  cwd = await mkdtemp(join(tmpdir(), 'harbor-init-guardrails-repo-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd });

  await mkdir(join(home, '.harbor'), { recursive: true });
  await writeFile(
    join(home, '.harbor', 'auth.json'),
    JSON.stringify({
      runnerToken: 'runner-jwt',
      workspaceId: 'ws_acme',
      workspaceName: 'Acme',
      apiUrl: ENDPOINTS.apiUrl,
      signedInAt: '2026-10-13T10:00:00.000Z',
    }),
    { mode: 0o600 }
  );
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

// Claude only: the other agents' probes shell out (and may find one installed on this
// machine's PATH), and this file is about the rules.
const run = async () => {
  const { runInit } = await import('../commands/init.js');
  return runInit({
    cwd,
    endpoints: ENDPOINTS,
    codex: false,
    cursor: false,
    copilot: false,
    gemini: false,
    opencode: false,
    antigravity: false,
    importRules: false,
  });
};

describe('init pulls the guardrails', () => {
  it('writes the workspace rules to disk with the runner token, before it returns', async () => {
    const fetchImpl = guardrailRoute();
    vi.stubGlobal('fetch', fetchImpl);

    const result = await run();

    const call = fetchImpl.mock.calls.find(([url]) => url === SYNC_URL) as
      | [string, RequestInit]
      | undefined;
    expect(call).toBeDefined();
    expect((call![1].headers as Record<string, string>).Authorization).toBe('Bearer runner-jwt');
    expect(result.guardrails).toMatchObject({ kind: 'synced', armed: 1 });
    expect(JSON.parse(readFileSync(synced(), 'utf8'))).toMatchObject({
      workspaceId: 'ws_acme',
      rules: [{ id: 'journey-deploy-prod', mode: 'block' }],
    });
  });

  it('still finishes the install when the server cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );

    const result = await run();

    expect(result.guardrails.kind).toBe('error');
    expect(result.installs.map((i) => i.agent)).toEqual(['claude']);
    // Nothing on disk, so the PreToolUse refresh fetches them on the first command.
    expect(existsSync(synced())).toBe(false);
  });
});
