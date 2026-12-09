import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { runTelemetry } from '../commands/telemetry.js';
import {
  buildUsagePayload,
  captureBody,
  countSessionsHelped,
  envOptOut,
  readUsageSetting,
  renderUsageStatus,
  sendUsageIfDue,
  setUsage,
  shouldAskUsage,
  USAGE_INTERVAL_MS,
  USAGE_PING_KEY,
  usageFile,
  usageStatus,
  usageTarget,
  type UsageFacts,
} from '../telemetry.js';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const TARGET = { url: 'https://ingest.test/i/v0/e/', key: 'phc_test' };

let home: string;
let harborDir: string;

/** Facts that never read this Mac. */
const FACTS: UsageFacts = {
  version: async () => '0.7.0',
  agents: async () => ['codex', 'claude'],
  sessionsHelped: async () => 4,
  platform: 'darwin',
  arch: 'arm64',
};

/** The env with no opt-out, whatever the machine running the tests has set. */
const CLEAN_ENV: NodeJS.ProcessEnv = {};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-telemetry-'));
  harborDir = join(home, '.harbor');
  await mkdir(harborDir, { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('the payload', () => {
  it('has exactly the six fields, and nothing about the machine but OS and arch', () => {
    const payload = buildUsagePayload({
      id: '3b0f8c1e-0000-4000-8000-000000000000',
      version: '0.7.0',
      platform: 'linux',
      arch: 'x64',
      agents: ['gemini', 'claude', 'claude'],
      sessionsHelped: 3.7,
    });

    expect(payload).toEqual({
      id: '3b0f8c1e-0000-4000-8000-000000000000',
      version: '0.7.0',
      os: 'linux',
      arch: 'x64',
      agents: ['claude', 'gemini'],
      sessionsHelped: 3,
    });
    expect(Object.keys(payload).sort()).toEqual(['agents', 'arch', 'id', 'os', 'sessionsHelped', 'version']);
  });

  it('goes to PostHog as one event with no person profile and no location lookup', () => {
    const payload = buildUsagePayload({
      id: 'id-1', version: '0.7.0', platform: 'darwin', arch: 'arm64', agents: ['codex'], sessionsHelped: 2,
    });
    const body = captureBody(payload, 'phc_test');

    expect(body).toEqual({
      api_key: 'phc_test',
      event: 'harbor_weekly_usage',
      distinct_id: 'id-1',
      properties: {
        version: '0.7.0',
        os: 'darwin',
        arch: 'arm64',
        agents: ['codex'],
        sessions_helped: 2,
        $process_person_profile: false,
        $geoip_disable: true,
      },
    });
  });

  it('carries no hostname, user name or home path', async () => {
    await setUsage(true, NOW);
    const sent: string[] = [];
    await sendUsageIfDue({
      facts: FACTS, now: NOW, env: CLEAN_ENV, target: TARGET,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        sent.push(String(init?.body));
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    expect(sent).toHaveLength(1);
    const { hostname, userInfo } = await import('node:os');
    expect(sent[0]).not.toContain(hostname());
    expect(sent[0]).not.toContain(home);
    expect(sent[0]).not.toContain(`"${userInfo().username}"`);
  });
});

describe('the setting', () => {
  it('is off and never asked when there is no file, or a broken one', async () => {
    expect(await readUsageSetting()).toEqual({ enabled: false });
    await writeFile(usageFile(), '{not json');
    expect(await readUsageSetting()).toEqual({ enabled: false });
  });

  it('is never on from a hand-edited file without an id', async () => {
    await writeFile(usageFile(), JSON.stringify({ enabled: true }));
    expect((await readUsageSetting()).enabled).toBe(false);
  });

  it('on makes a random id and keeps it; off forgets it', async () => {
    const on = await setUsage(true, NOW);
    expect(on.id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await setUsage(true, NOW)).id).toBe(on.id);

    const off = await setUsage(false, NOW);
    expect(off).toEqual({ enabled: false, askedAt: NOW.toISOString() });
    expect(JSON.parse(await readFile(usageFile(), 'utf8'))).not.toHaveProperty('id');
    expect((await setUsage(true, NOW)).id).not.toBe(on.id);
  });

  it('the CLI command and the app read the same file: the app runs `telemetry status --json`', async () => {
    await runTelemetry({ action: 'on', facts: FACTS, now: NOW, env: CLEAN_ENV });
    const file = JSON.parse(await readFile(join(harborDir, 'telemetry.json'), 'utf8')) as { enabled: boolean };
    expect(file.enabled).toBe(true);

    const status = await runTelemetry({ action: 'status', facts: FACTS, now: NOW, env: CLEAN_ENV });
    expect(status.enabled).toBe(true);
    expect(status.file).toBe(join(harborDir, 'telemetry.json'));
  });
});

describe('the env overrides', () => {
  it('HARBOR_TELEMETRY=0 and DO_NOT_TRACK=1 win', () => {
    expect(envOptOut({ HARBOR_TELEMETRY: '0' })).toBe('HARBOR_TELEMETRY');
    expect(envOptOut({ HARBOR_TELEMETRY: 'off' })).toBe('HARBOR_TELEMETRY');
    expect(envOptOut({ DO_NOT_TRACK: '1' })).toBe('DO_NOT_TRACK');
    expect(envOptOut({ DO_NOT_TRACK: 'true' })).toBe('DO_NOT_TRACK');
    expect(envOptOut({ DO_NOT_TRACK: '0' })).toBeNull();
    expect(envOptOut({ DO_NOT_TRACK: '' })).toBeNull();
    expect(envOptOut({ HARBOR_TELEMETRY: '1' })).toBeNull();
  });

  it('stop a send even when the person said yes', async () => {
    await setUsage(true, NOW);
    const fetchImpl = vi.fn();
    for (const env of [{ HARBOR_TELEMETRY: '0' }, { DO_NOT_TRACK: '1' }]) {
      const result = await sendUsageIfDue({ facts: FACTS, now: NOW, env, target: TARGET, fetchImpl });
      expect(result).toEqual({ kind: 'skipped', why: 'env' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('show in status as the reason, with no payload', async () => {
    await setUsage(true, NOW);
    const status = await usageStatus({ facts: FACTS, now: NOW, env: { DO_NOT_TRACK: '1' }, target: TARGET });
    expect(status.blockedBy).toBe('env');
    expect(status.next).toBeNull();
    expect(renderUsageStatus(status)).toContain('DO_NOT_TRACK is set');
  });
});

describe('the question', () => {
  const setting = { enabled: false };

  it('is asked once, of a person at a terminal', () => {
    expect(shouldAskUsage({ setting, interactive: true, env: CLEAN_ENV })).toBe(true);
    expect(shouldAskUsage({ setting: { enabled: false, askedAt: NOW.toISOString() }, interactive: true, env: CLEAN_ENV })).toBe(false);
  });

  it('is never asked with no terminal, in CI, under a test runner or with an opt-out', () => {
    expect(shouldAskUsage({ setting, interactive: false, env: CLEAN_ENV })).toBe(false);
    expect(shouldAskUsage({ setting, interactive: true, env: { CI: 'true' } })).toBe(false);
    expect(shouldAskUsage({ setting, interactive: true, env: { VITEST: 'true' } })).toBe(false);
    expect(shouldAskUsage({ setting, interactive: true, env: { NODE_ENV: 'test' } })).toBe(false);
    expect(shouldAskUsage({ setting, interactive: true, env: { DO_NOT_TRACK: '1' } })).toBe(false);
    expect(shouldAskUsage({ setting, interactive: true, env: { HARBOR_TELEMETRY: '0' } })).toBe(false);
  });

  it('is not asked in this test run, whose own env says it is a test', () => {
    expect(shouldAskUsage({ setting, interactive: true })).toBe(false);
  });
});

describe('the weekly send', () => {
  const okFetch = (): Mock<typeof fetch> => vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));

  it('sends nothing when it is off, which is the default', async () => {
    const fetchImpl = okFetch();
    expect(await sendUsageIfDue({ facts: FACTS, now: NOW, env: CLEAN_ENV, target: TARGET, fetchImpl })).toEqual({
      kind: 'skipped', why: 'off',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('ships the public write-only key to PostHog US ingest', () => {
    expect(USAGE_PING_KEY).toMatch(/^phc_[A-Za-z0-9]+$/);
    expect(usageTarget()).toEqual({ url: 'https://us.i.posthog.com/i/v0/e/', key: USAGE_PING_KEY });
  });

  it('sends nothing from a build with no key', async () => {
    expect(usageTarget('https://us.i.posthog.com', '')).toBeNull();
    await setUsage(true, NOW);
    const fetchImpl = okFetch();
    expect(await sendUsageIfDue({ facts: FACTS, now: NOW, env: CLEAN_ENV, target: null, fetchImpl })).toEqual({
      kind: 'skipped', why: 'no-key',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends at most once a week', async () => {
    await setUsage(true, NOW);
    const fetchImpl = okFetch();
    const send = (at: Date): ReturnType<typeof sendUsageIfDue> =>
      sendUsageIfDue({ facts: FACTS, now: at, env: CLEAN_ENV, target: TARGET, fetchImpl });

    expect(await send(NOW)).toEqual({ kind: 'sent' });
    expect(await send(new Date(NOW.getTime() + DAY_MS))).toEqual({ kind: 'skipped', why: 'not-due' });
    expect(await send(new Date(NOW.getTime() + 6 * DAY_MS))).toEqual({ kind: 'skipped', why: 'not-due' });
    expect(await send(new Date(NOW.getTime() + USAGE_INTERVAL_MS))).toEqual({ kind: 'sent' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(TARGET.url);
  });

  it('a failed send is silent, never throws, and waits a week', async () => {
    await setUsage(true, NOW);
    const failing = vi.fn(async () => {
      throw new Error('network down');
    });
    const first = await sendUsageIfDue({ facts: FACTS, now: NOW, env: CLEAN_ENV, target: TARGET, fetchImpl: failing });
    expect(first.kind).toBe('failed');

    const tomorrow = await sendUsageIfDue({
      facts: FACTS, now: new Date(NOW.getTime() + DAY_MS), env: CLEAN_ENV, target: TARGET, fetchImpl: failing,
    });
    expect(tomorrow).toEqual({ kind: 'skipped', why: 'not-due' });
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('status shows the exact next payload and when', async () => {
    await setUsage(true, NOW);
    const status = await usageStatus({ facts: FACTS, now: NOW, env: CLEAN_ENV, target: TARGET });
    expect(status.next).toEqual({
      id: (await readUsageSetting()).id,
      version: '0.7.0',
      os: 'darwin',
      arch: 'arm64',
      agents: ['claude', 'codex'],
      sessionsHelped: 4,
    });
    expect(status.nextAt).toBe(NOW.toISOString());
    expect(renderUsageStatus(status)).toContain('"sessionsHelped": 4');
  });
});

describe('sessions Harbor helped', () => {
  const row = (sessionId: string, outcome: string, at: Date): string =>
    JSON.stringify({ at: at.toISOString(), sessionId, outcome });

  it('counts distinct sessions with delivered context in the last week', async () => {
    const path = join(harborDir, 'recall-outcomes.jsonl');
    const lines = [
      row('a', 'delivered', new Date(NOW.getTime() - DAY_MS)),
      row('a', 'delivered-delta', new Date(NOW.getTime() - DAY_MS)),
      row('b', 'redelivered-after-compact', new Date(NOW.getTime() - 2 * DAY_MS)),
      row('c', 'empty-bundle', new Date(NOW.getTime() - DAY_MS)),
      row('d', 'delivered', new Date(NOW.getTime() - 8 * DAY_MS)),
      row('', 'delivered', NOW),
      'not json',
    ];
    await writeFile(path, `${lines.join('\n')}\n`);

    expect(await countSessionsHelped(NOW, path)).toBe(2);
  });

  it('is zero with no log', async () => {
    expect(await countSessionsHelped(NOW, join(harborDir, 'missing.jsonl'))).toBe(0);
  });
});
