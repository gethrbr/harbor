import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { syncGuardrails, type SyncedGuardrail } from '../guardrail-sync.js';

const TOOL_HOOK = fileURLToPath(new URL('../../hooks/session-toolcontext.mjs', import.meta.url));

const ORIGIN = 'https://github.com/acme/widgets';
const WORKSPACE = 'ws_refresh';
const RUNNER_TOKEN = 'runner-token-refresh';
const MCP_KEY = 'Bearer hbr_mcp_refresh';
const COMMAND = 'journey-deploy prod';

const ARMED: SyncedGuardrail = {
  id: 'cguard_deploy',
  title: 'Deploying to prod from a laptop skips the release checks.',
  mode: 'BLOCK',
  matcher: { id: 'journey-deploy-prod', program: 'journey-deploy', argv: ['prod'] },
  remedy: { run: 'npm run deploy:staging', does: 'Ships to staging, where the checks run.' },
  spaceId: null,
  evidence: { fires: 3 },
};

interface Backend {
  readonly server: Server;
  readonly apiUrl: string;
  readonly requests: string[];
  /** The body of every POST, in order: the tamper alarm's report is the one under test. */
  readonly posted: unknown[];
  /** What the next sync answers. */
  answer: { status: number; rows: readonly SyncedGuardrail[]; delayMs: number };
}

let home: string;
let repo: string;
let backend: Backend;

async function startBackend(): Promise<Backend> {
  const requests: string[] = [];
  const posted: unknown[] = [];
  const state: Backend = {
    server: createServer(),
    apiUrl: '',
    requests,
    posted,
    answer: { status: 200, rows: [], delayMs: 0 },
  };
  state.server.on('request', (req: IncomingMessage, res) => {
    if (req.url?.includes('/guardrails')) {
      requests.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
    }
    if (req.method === 'POST' && req.url?.includes('/guardrails')) {
      let text = '';
      req.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      req.on('end', () => posted.push(JSON.parse(text)));
    }
    const { status, rows, delayMs } = state.answer;
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      // An SSH spelling, so both writers' origin normalisers are on the path the parity test reads.
      const repoSpaces = [{ originUrl: 'git@github.com:acme/widgets.git', spaceId: 'space_1' }];
      res.end(JSON.stringify(status === 200 ? { success: true, data: rows, repoSpaces } : { error: 'no' }));
    }, delayMs);
  });
  await new Promise<void>((resolve) => state.server.listen(0, '127.0.0.1', resolve));
  const { port } = state.server.address() as AddressInfo;
  return Object.assign(state, { apiUrl: `http://127.0.0.1:${port}/v1` });
}

const harborDir = (): string => join(home, '.harbor');
const syncedFile = (): string => join(harborDir(), 'guardrails.synced.json');
const stamp = (): string => join(harborDir(), 'guardrails-refreshed-at');
const syncPath = `/v1/workspaces/${WORKSPACE}/context/guardrails/sync?spaces=1`;

/** Age the stamp past the interval, as 31 seconds of wall clock would. */
function ageStamp(): void {
  const past = new Date(Date.now() - 31_000);
  utimesSync(stamp(), past, past);
}

/**
 * The hook as a host runs it, timed to the moment its pipes close. That moment, not the
 * process exit, is when Claude Code reads the answer and lets the tool call go.
 */
function runHook(command: string): Promise<{ stdout: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [TOOL_HOOK], {
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir() },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', () => resolve({ stdout, ms: performance.now() - started }));
    child.stdin.end(
      JSON.stringify({
        session_id: 'refresh',
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      })
    );
  });
}

function decision(stdout: string): string | null {
  if (stdout.trim() === '') return null;
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: string } };
  return parsed.hookSpecificOutput?.permissionDecision ?? null;
}

async function until(check: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function readSynced(): { rules?: Array<{ id: string; mode: string }>; workspaceId?: string; syncedAt?: string } {
  return JSON.parse(readFileSync(syncedFile(), 'utf8')) as {
    rules?: Array<{ id: string; mode: string }>;
    workspaceId?: string;
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-refresh-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-refresh-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', `${ORIGIN}.git`], { cwd: repo });
  backend = await startBackend();
  mkdirSync(harborDir(), { recursive: true });
  writeFileSync(
    join(harborDir(), 'synced-origins.json'),
    JSON.stringify({ apiBase: backend.apiUrl, origins: [ORIGIN], toolGuard: true })
  );
});

afterEach(async () => {
  await new Promise((resolve) => backend.server.close(resolve));
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

describe('a laptop with a runner token', () => {
  beforeEach(() => {
    writeFileSync(
      join(harborDir(), 'auth.json'),
      JSON.stringify({ runnerToken: RUNNER_TOKEN, workspaceId: WORKSPACE, apiUrl: backend.apiUrl })
    );
  });

  it('is refused by a guardrail armed after its last sync, with no `harbor sync`', async () => {
    // The first guarded call finds nothing armed and starts the first refresh.
    expect(decision((await runHook(COMMAND)).stdout)).toBeNull();
    await until(() => existsSync(syncedFile()), 'the first refresh');
    expect(backend.requests).toEqual([`GET ${syncPath} Bearer ${RUNNER_TOKEN}`]);

    // A lead arms the rule. Thirty seconds pass.
    backend.answer = { status: 200, rows: [ARMED], delayMs: 0 };
    ageStamp();

    expect(decision((await runHook(COMMAND)).stdout)).toBeNull();
    await until(() => readSynced().rules?.length === 1, 'the armed rule to land');
    // The next one is refused, with what to run instead.
    const refused = await runHook(COMMAND);
    expect(decision(refused.stdout)).toBe('deny');
    expect(refused.stdout).toContain('npm run deploy:staging');
  });

  it('never makes the tool call wait for the backend', async () => {
    backend.answer = { status: 200, rows: [ARMED], delayMs: 3_000 };
    const { ms } = await runHook(COMMAND);
    // The fetch alone takes 3 s; the hook answers without it. Generous for a loaded runner.
    expect(ms).toBeLessThan(2_500);
    await until(() => backend.requests.length === 1, 'the background fetch to arrive');
    await until(() => existsSync(syncedFile()), 'the slow answer to land');
    expect(readSynced().rules?.map((r) => r.id)).toEqual(['journey-deploy-prod']);
  });

  it('asks at most once per interval, however many calls an agent makes', async () => {
    await runHook(COMMAND);
    await until(() => existsSync(syncedFile()), 'the first refresh');
    await runHook(COMMAND);
    await runHook('git status');
    // Room for a stray child to reach the server, had one been started.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(backend.requests).toHaveLength(1);
  });

  it.each([500, 401, 404])('keeps the armed set when the server answers %i', async (status) => {
    backend.answer = { status: 200, rows: [ARMED], delayMs: 0 };
    await runHook(COMMAND);
    await until(() => existsSync(syncedFile()), 'the first refresh');

    backend.answer = { status, rows: [], delayMs: 0 };
    ageStamp();
    await runHook('git status');
    await until(() => backend.requests.length === 2, 'the second fetch');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(readSynced().rules?.map((r) => r.id)).toEqual(['journey-deploy-prod']);
    expect(decision((await runHook(COMMAND)).stdout)).toBe('deny');
  });

  it('writes the file `harbor sync` writes', async () => {
    const space: SyncedGuardrail = { ...ARMED, id: 'cguard_space', spaceId: 'space_1', mode: 'OBSERVE' };
    backend.answer = { status: 200, rows: [ARMED, space], delayMs: 0 };
    await runHook(COMMAND);
    await until(() => existsSync(syncedFile()), 'the refresh');

    const cliDir = join(home, 'cli');
    await syncGuardrails({
      apiBase: backend.apiUrl,
      workspaceId: WORKSPACE,
      bearerToken: RUNNER_TOKEN,
      dir: cliDir,
    });
    const fromHook = readSynced();
    const fromCli = JSON.parse(readFileSync(join(cliDir, 'guardrails.synced.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect({ ...fromHook, syncedAt: 'x' }).toEqual({ ...fromCli, syncedAt: 'x' });
    expect(fromCli.repoSpaces).toEqual({ [ORIGIN]: 'space_1' });
  });

  it('puts an edited rules file back and reports which machine it was on', async () => {
    writeFileSync(join(harborDir(), 'machine.json'), JSON.stringify({ id: 'mk-1' }));
    backend.answer = { status: 200, rows: [ARMED], delayMs: 0 };
    await runHook(COMMAND);
    await until(() => existsSync(syncedFile()), 'the first refresh');

    // The agent's edit: the rule gone, the rest of the file as Harbor wrote it.
    const edited = { ...readSynced(), rules: [] };
    writeFileSync(syncedFile(), JSON.stringify(edited, null, 2));
    expect(decision((await runHook(COMMAND)).stdout)).toBeNull();

    ageStamp();
    await runHook('git status');
    await until(() => readSynced().rules?.length === 1, 'the rules put back');
    expect(readSynced().rules?.map((r) => r.id)).toEqual(['journey-deploy-prod']);
    expect(decision((await runHook(COMMAND)).stdout)).toBe('deny');
  });

  it('reports nothing when only the server changed the rules', async () => {
    backend.answer = { status: 200, rows: [ARMED], delayMs: 0 };
    await runHook(COMMAND);
    await until(() => existsSync(syncedFile()), 'the first refresh');
    // A lead turns the rule off, and the file is rewritten twice untouched.
    backend.answer = { status: 200, rows: [], delayMs: 0 };
    ageStamp();
    await runHook('git status');
    await until(() => readSynced().rules?.length === 0, 'the demotion to land');
    ageStamp();
    await runHook('git status');
    await until(() => backend.requests.length === 3, 'the third fetch');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(backend.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
  });

  it('refreshes past a stamp from the future, so a clock set back cannot stop it', async () => {
    mkdirSync(harborDir(), { recursive: true });
    writeFileSync(stamp(), '');
    const ahead = new Date(Date.now() + 10 * 60_000);
    utimesSync(stamp(), ahead, ahead);
    await runHook(COMMAND);
    await until(() => backend.requests.length === 1, 'the refresh');
    await until(() => existsSync(syncedFile()), 'the answer to land');
  });

  it('starts nothing while capture is paused and the guard is off, because nothing is checked', async () => {
    writeFileSync(
      join(harborDir(), 'synced-origins.json'),
      JSON.stringify({
        apiBase: backend.apiUrl,
        origins: [ORIGIN],
        pause: { global: 'capture' },
        // An absent key reads as on (`readSyncedConfig`), so off has to be written.
        toolGuard: false,
      })
    );
    await runHook(COMMAND);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(backend.requests).toEqual([]);
    expect(existsSync(stamp())).toBe(false);
  });
});

describe('a machine with no runner token', () => {
  it("reads the token-scoped route with the MCP entry's key", async () => {
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { harbor: { headers: { Authorization: MCP_KEY } } } })
    );
    writeFileSync(syncedFile(), JSON.stringify({ version: 1, workspaceId: WORKSPACE, rules: [] }));
    backend.answer = { status: 200, rows: [ARMED], delayMs: 0 };

    await runHook(COMMAND);
    await until(() => readSynced().rules?.length === 1, 'the refresh');
    expect(backend.requests).toEqual([`GET /v1/context/guardrails?spaces=1 ${MCP_KEY}`]);
    expect(readSynced().workspaceId).toBe(WORKSPACE);
    expect(decision((await runHook(COMMAND)).stdout)).toBe('deny');
  });

  it('starts nothing when it holds no credential at all', async () => {
    await runHook(COMMAND);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(backend.requests).toEqual([]);
    expect(existsSync(stamp())).toBe(false);
  });
});
