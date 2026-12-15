import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DailyArm, DailyReport } from '../daily.js';
import type { RetireSyncResult } from '../retire-sync.js';
import { CLI_PACKAGE } from '../cli-package.js';

const API = 'http://127.0.0.1:1/v1';
const ENDPOINTS = { apiUrl: API, mcpUrl: 'http://127.0.0.1:1/mcp', webUrl: 'http://127.0.0.1:1' };
const ORIGIN = 'https://github.com/acme/api';
const PAUSED = 'https://github.com/acme/paused';
const OTHER = 'https://github.com/acme/not-allowed';
const NOW = new Date('2026-10-13T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
/** A 7-day token minted two hours ago: too fresh to renew. */
const MINTED_TODAY = new Date(NOW.getTime() + 7 * 24 * HOUR_MS - 2 * HOUR_MS);

const NOTHING_RETIRED: RetireSyncResult = {
  job: 'none',
  manual: [],
  removed: [],
  kept: [],
  pointerLinesRemoved: [],
};

/** A runner token shaped like the real one: only `exp` is read on this side. */
function jwt(expiresAt: Date, tag = 'old'): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part({ exp: Math.floor(expiresAt.getTime() / 1000), tag })}.sig`;
}

interface Call {
  readonly method: string;
  readonly url: string;
  readonly bearer: string | null;
}

let home: string;
let harborDir: string;
let calls: Call[];
let status: Partial<Record<'refresh' | 'facts' | 'report', number>>;
let retire: ReturnType<typeof vi.fn<() => Promise<RetireSyncResult>>>;

const RENEWED = jwt(new Date(NOW.getTime() + 7 * 24 * HOUR_MS), 'new');

const fakeFetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  calls.push({
    method: init?.method ?? 'GET',
    url,
    bearer: headers.Authorization?.replace(/^Bearer /, '') ?? null,
  });
  const json = (code: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  if (new URL(url).hostname === 'registry.npmjs.org') return json(200, { version: '9.9.9' });
  if (url.endsWith('/auth/runner-token/refresh')) {
    return json(status.refresh ?? 200, { token: RENEWED });
  }
  if (url.endsWith('/guardrails/repo-facts')) return json(status.facts ?? 200, { success: true });
  if (url.endsWith('/context/sync-report')) {
    return json(status.report ?? 200, { success: true, data: { machines: 1 } });
  }
  return json(599, { error: `unexpected ${url}` });
}) as typeof fetch;

async function signIn(runnerToken: string): Promise<void> {
  await writeFile(
    join(harborDir, 'auth.json'),
    JSON.stringify({ runnerToken, workspaceId: 'ws_1', workspaceName: 'Acme', apiUrl: API }),
    { mode: 0o600 }
  );
}

/** A committed checkout, so the repo-facts scan reads what `git` says is HEAD. */
async function checkout(name: string): Promise<string> {
  const repo = join(home, 'src', name);
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { db: 'prisma migrate dev' } }));
  execFileSync('git', ['add', 'package.json'], { cwd: repo });
  execFileSync(
    'git',
    [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '-q', '-m', 'init',
    ],
    { cwd: repo }
  );
  return repo;
}

async function registerRepos(rows: readonly { path: string; originUrl: string }[]): Promise<void> {
  await writeFile(
    join(harborDir, 'repos.json'),
    JSON.stringify({ repos: rows.map((row) => ({ ...row, addedAt: '2026-09-01T00:00:00.000Z' })) })
  );
  await writeFile(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase: API, origins: [ORIGIN, PAUSED], pause: { repos: { [PAUSED]: 'off' } } })
  );
}

async function run() {
  const { runDaily } = await import('../daily.js');
  return runDaily({ endpoints: ENDPOINTS, fetchImpl: fakeFetch, home, now: () => NOW, retire });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-daily-run-'));
  harborDir = join(home, '.harbor');
  await mkdir(harborDir, { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
  // The shell running the tests may set these; each test sets its own.
  vi.stubEnv('DO_NOT_TRACK', '');
  vi.stubEnv('HARBOR_UPDATE_CHECK', '');
  calls = [];
  status = {};
  retire = vi.fn(async () => NOTHING_RETIRED);
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('the credential', () => {
  it('is renewed with under six days left, and the rest of the run uses the new one', async () => {
    // Three days left: a Friday prompt. At the retired job's two-day bar this skipped,
    // and with nobody prompting over the weekend the token expired before Monday's.
    await signIn(jwt(new Date(NOW.getTime() + 72 * HOUR_MS)));

    const report = await run();

    expect(report.credential).toEqual({ kind: 'ok', detail: 'Credential renewed.' });
    const stored = JSON.parse(await readFile(join(harborDir, 'auth.json'), 'utf8')) as {
      runnerToken: string;
      workspaceName: string;
    };
    expect(stored.runnerToken).toBe(RENEWED);
    // Re-read before the write, so nothing else in the file is lost.
    expect(stored.workspaceName).toBe('Acme');
    const receipt = calls.find((c) => c.url.endsWith('/context/sync-report'));
    expect(receipt?.bearer).toBe(RENEWED);
  });

  it('is left alone while it is less than a day old', async () => {
    await signIn(jwt(MINTED_TODAY));

    const report = await run();

    expect(report.credential.kind).toBe('skipped');
    expect(calls.some((c) => c.url.endsWith('/auth/runner-token/refresh'))).toBe(false);
  });


  it('names `harbor login` once it has expired, and exits non-zero', async () => {
    await signIn(jwt(new Date(NOW.getTime() - HOUR_MS)));
    const { exitCodeForDaily } = await import('../daily.js');

    const report = await run();

    expect(report.credential.kind).toBe('failed');
    expect(report.credential.detail).toContain('harbor login');
    expect(exitCodeForDaily(report)).toBe(1);
  });
});

describe('the checkouts', () => {
  it('sends facts for an allowlisted checkout, and nothing for a gone, unlisted or paused one', async () => {
    await signIn(jwt(MINTED_TODAY));
    // The user-scope MCP entry `init` wrote: the project entries copy its bearer.
    const claude = await import('../providers/claude.js');
    await claude.installMcpServer({ mcpUrl: 'https://mcp.example/mcp', token: 'claude-jwt' });
    const api = await checkout('api');
    await registerRepos([
      { path: join(home, 'src', 'removed-worktree'), originUrl: ORIGIN },
      { path: api, originUrl: ORIGIN },
      { path: await checkout('other'), originUrl: OTHER },
      { path: await checkout('paused'), originUrl: PAUSED },
    ]);

    const report = await run();

    expect(report.repos.map((r) => [r.originUrl, r.outcome.detail])).toEqual([
      [ORIGIN, 'Checkout is gone.'],
      [ORIGIN, 'Repo facts sent.'],
      [OTHER, "Not in this machine's allowlist."],
      [PAUSED, 'Paused.'],
    ]);
    expect(calls.filter((c) => c.url.endsWith('/guardrails/repo-facts'))).toHaveLength(1);
    // The project MCP origin was written for the one checkout that is live.
    const claudeJson = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')) as {
      projects?: Record<string, unknown>;
    };
    expect(Object.keys(claudeJson.projects ?? {})).toEqual([api]);
  });
});

describe('every run', () => {
  it('posts the machine receipt and checks the release', async () => {
    await signIn(jwt(MINTED_TODAY));

    const report = await run();

    expect(report.report.kind).toBe('ok');
    expect(report.release).toEqual({
      kind: 'ok',
      detail: expect.stringContaining('9.9.9 available') as unknown as string,
    });
    // Exactly what the doctor line says leaves the machine, and nothing else.
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`).sort()).toEqual([
      `GET /${CLI_PACKAGE}/latest`,
      'POST /v1/workspaces/ws_1/context/sync-report',
    ]);
  });

  it('asks npm nothing when HARBOR_UPDATE_CHECK is off', async () => {
    vi.stubEnv('HARBOR_UPDATE_CHECK', 'off');

    const report = await run();

    expect(report.release).toEqual({ kind: 'skipped', detail: 'The update check is off (HARBOR_UPDATE_CHECK).' });
    expect(calls.filter((c) => new URL(c.url).hostname === 'registry.npmjs.org')).toEqual([]);
  });

  it('asks npm nothing when DO_NOT_TRACK is set, and names it', async () => {
    vi.stubEnv('DO_NOT_TRACK', '1');

    const report = await run();

    expect(report.release).toEqual({ kind: 'skipped', detail: 'The update check is off (DO_NOT_TRACK).' });
    expect(calls.filter((c) => new URL(c.url).hostname === 'registry.npmjs.org')).toEqual([]);
  });

  it('still checks for an update when only HARBOR_TELEMETRY is off', async () => {
    vi.stubEnv('HARBOR_TELEMETRY', '0');

    const report = await run();

    expect(report.release.kind).not.toBe('skipped');
    expect(calls.filter((c) => new URL(c.url).hostname === 'registry.npmjs.org')).toHaveLength(1);
  });

  it('reads DO_NOT_TRACK as the usage count does: any value but empty, 0, false, off, no', async () => {
    const { updateCheckOffBy } = await import('../cli-release.js');
    for (const value of ['1', 'true', 'yes']) expect(updateCheckOffBy({ DO_NOT_TRACK: value })).toBe('DO_NOT_TRACK');
    for (const value of ['', '0', 'false', 'off', ' no ']) expect(updateCheckOffBy({ DO_NOT_TRACK: value })).toBeNull();
    expect(updateCheckOffBy({ HARBOR_TELEMETRY: '0' })).toBeNull();
    expect(updateCheckOffBy({ HARBOR_UPDATE_CHECK: 'off', DO_NOT_TRACK: '1' })).toBe('HARBOR_UPDATE_CHECK');
  });

  it('checks for an update by default, and on any other HARBOR_UPDATE_CHECK value', async () => {
    const { updateCheckOff } = await import('../cli-release.js');
    expect(updateCheckOff({})).toBe(false);
    expect(updateCheckOff({ HARBOR_UPDATE_CHECK: 'on' })).toBe(false);
    for (const value of ['0', 'false', 'OFF', ' no ']) expect(updateCheckOff({ HARBOR_UPDATE_CHECK: value })).toBe(true);
  });

  it('keeps going when one arm fails, and says so in the exit code', async () => {
    await signIn(jwt(new Date(NOW.getTime() + 24 * HOUR_MS)));
    status.refresh = 500;
    status.report = 500;
    const { exitCodeForDaily } = await import('../daily.js');

    const report = await run();

    expect(report.credential.kind).toBe('failed');
    expect(report.report.kind).toBe('failed');
    expect(report.release.kind).toBe('ok');
    expect(exitCodeForDaily(report)).toBe(1);
  });

  it('runs the cleanup on a signed-out machine too, and only until it is stamped', async () => {
    const first = await run();
    expect(retire).toHaveBeenCalledTimes(1);
    expect(first.retired).toEqual(NOTHING_RETIRED);
    expect(first.credential).toEqual({ kind: 'skipped', detail: 'Not signed in.' });

    // What `retireSync` writes when it finishes.
    await writeFile(join(harborDir, 'sync-retired.json'), '{}\n');
    const second = await run();
    expect(retire).toHaveBeenCalledTimes(1);
    expect(second.retired).toBeNull();
  });
});

describe('what harbor daily prints', () => {
  const arm = (kind: DailyArm['kind'], detail: string): DailyArm => ({ kind, detail });
  const nothingRetired: RetireSyncResult = { job: 'none', manual: [], removed: [], kept: [], pointerLinesRemoved: [] };

  it('names a new machine plainly and says nothing about a clean-up that found nothing', async () => {
    const { renderDaily } = await import('../daily.js');
    const out = renderDaily({
      retired: nothingRetired,
      credential: arm('skipped', 'Not signed in.'),
      repos: [],
      report: arm('skipped', 'Not signed in.'),
      usage: arm('skipped', 'Off. Nothing sent.'),
      install: arm('skipped', 'Already counted.'),
      release: arm('ok', 'harborloop 0.6.38 is the latest.'),
    } satisfies DailyReport);
    expect(out).toBe(
      '· sign-in     Not set up on this machine yet: run harbor local.\n' +
        '· usage note  Not signed in.\n' +
        '· usage count Off. Nothing sent.\n' +
        '· install     Already counted.\n' +
        '✓ new version harborloop 0.6.38 is the latest.'
    );
  });

  it('says what an earlier version left behind when it removes something', async () => {
    const { renderDaily } = await import('../daily.js');
    const out = renderDaily({
      retired: { ...nothingRetired, job: 'removed', removed: ['/a', '/b'] },
      credential: arm('ok', 'Renewed.'),
      repos: [],
      report: arm('ok', 'Reported harborloop 0.6.38.'),
      usage: arm('skipped', 'Off. Nothing sent.'),
      install: arm('skipped', 'Already counted.'),
      release: arm('ok', 'harborloop 0.6.38 is the latest.'),
    } satisfies DailyReport);
    expect(out.split('\n')[0]).toBe("✓ clean-up    removed an earlier version's file sync: its daily job and 2 files it wrote");
  });
});

describe('the weekly usage count', () => {
  it('is off by default: a signed-out machine runs it, and nothing goes to any count host', async () => {
    const report = await run();

    expect(report.usage).toEqual({ kind: 'skipped', detail: 'Off. Nothing sent.' });
    expect(calls.filter((call) => call.url.includes('posthog'))).toEqual([]);
  });

  it('runs before the sign-in, and its failure never fails the run', async () => {
    const { runDaily, exitCodeForDaily } = await import('../daily.js');
    const usage = vi.fn(async () => ({ kind: 'failed' as const, message: 'offline.' }));

    const report = await runDaily({ endpoints: ENDPOINTS, fetchImpl: fakeFetch, home, now: () => NOW, retire, usage });

    expect(usage).toHaveBeenCalledTimes(1);
    expect(report.credential.kind).toBe('skipped');
    expect(report.usage.kind).toBe('failed');
    expect(report.usage.detail).toContain('tries again next week');
    expect(exitCodeForDaily(report)).toBe(0);
  });
});

describe('the one-time install count', () => {
  it('sends nothing from a test run, and nothing reaches any count host', async () => {
    const report = await run();

    expect(report.install).toEqual({ kind: 'skipped', detail: 'Not counted: this is a CI or test run.' });
    expect(calls.filter((call) => call.url.includes('posthog'))).toEqual([]);
  });

  it('runs on a signed-out machine, and its failure never fails the run', async () => {
    const { runDaily, exitCodeForDaily } = await import('../daily.js');
    const install = vi.fn(async () => ({ kind: 'failed' as const, message: 'offline.' }));

    const report = await runDaily({ endpoints: ENDPOINTS, fetchImpl: fakeFetch, home, now: () => NOW, retire, install });

    expect(install).toHaveBeenCalledTimes(1);
    expect(report.credential.kind).toBe('skipped');
    expect(report.install.kind).toBe('failed');
    expect(report.install.detail).toContain('tries again on the next run');
    expect(exitCodeForDaily(report)).toBe(0);
  });
});
