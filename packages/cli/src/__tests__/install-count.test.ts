import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import {
  buildInstallPayload,
  describeInstallSend,
  INSTALL_EVENT,
  installCaptureBody,
  installCountedAt,
  installCountFile,
  isAutomatedRun,
  sendInstallOnce,
  type InstallFacts,
} from '../install-count.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const TARGET = { url: 'https://ingest.test/i/v0/e/', key: 'phc_test' };

/** Facts that never read this Mac. */
const FACTS: InstallFacts = {
  version: async () => '0.8.14',
  agents: async () => ['codex', 'claude', 'codex'],
  platform: 'darwin',
  arch: 'arm64',
};

/** An env with no opt-out and no CI, whatever the machine running the tests has set. */
const PERSON_ENV: NodeJS.ProcessEnv = {};

let home: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-install-count-'));
  harborDir = join(home, '.harbor');
  await mkdir(harborDir, { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function okFetch(): Mock<typeof fetch> {
  return vi.fn<typeof fetch>(async () => new Response('{"status":1}', { status: 200 }));
}

function sentBody(fetchImpl: Mock<typeof fetch>): Record<string, unknown> {
  const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe('the payload', () => {
  it('has exactly the five fields, agents sorted and once each', () => {
    const payload = buildInstallPayload({ version: '0.8.14', platform: 'linux', arch: 'x64', via: 'init', agents: ['codex', 'claude', 'codex'] });
    expect(payload).toEqual({ version: '0.8.14', os: 'linux', arch: 'x64', via: 'init', agents: ['claude', 'codex'] });
  });

  it('carries no id that stays: every event gets a new random distinct_id, no person, no location', () => {
    const payload = buildInstallPayload({ version: '0.8.14', platform: 'darwin', arch: 'arm64', via: 'daily', agents: [] });
    const first = installCaptureBody(payload, 'phc_test');
    const second = installCaptureBody(payload, 'phc_test');
    expect(first['event']).toBe(INSTALL_EVENT);
    expect(first['distinct_id']).not.toBe(second['distinct_id']);
    expect(Object.keys(first['properties'] as object).sort()).toEqual(
      ['$geoip_disable', '$process_person_profile', 'agents', 'arch', 'os', 'version', 'via'].sort()
    );
    expect((first['properties'] as Record<string, unknown>)['$process_person_profile']).toBe(false);
    expect((first['properties'] as Record<string, unknown>)['$geoip_disable']).toBe(true);
  });

  it('sends no hostname, user name or home path', async () => {
    const fetchImpl = okFetch();
    await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl, now: NOW });
    const text = JSON.stringify(sentBody(fetchImpl));
    expect(text).not.toContain(home);
    expect(text).not.toContain(process.env['USER'] ?? '\u0000');
  });
});

describe('once per machine', () => {
  it('sends on the first run and stamps the machine', async () => {
    const fetchImpl = okFetch();
    const result = await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl, now: NOW });

    expect(result).toEqual({ kind: 'sent' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(TARGET.url);
    expect((sentBody(fetchImpl)['properties'] as Record<string, unknown>)['via']).toBe('init');
    expect(await installCountedAt()).toBe(NOW.toISOString());
  });

  it('never sends again, from init or daily', async () => {
    const fetchImpl = okFetch();
    await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl, now: NOW });
    const again = await sendInstallOnce({ via: 'daily', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl, now: NOW });

    expect(again).toEqual({ kind: 'skipped', why: 'already-sent' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a machine set up before this version is counted by daily, as daily', async () => {
    await writeFile(join(harborDir, 'telemetry.json'), JSON.stringify({ enabled: false, askedAt: '2026-12-01T00:00:00.000Z' }));
    const fetchImpl = okFetch();
    const result = await sendInstallOnce({ via: 'daily', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl, now: NOW });

    expect(result).toEqual({ kind: 'sent' });
    expect((sentBody(fetchImpl)['properties'] as Record<string, unknown>)['via']).toBe('daily');
  });

  it('a refused or failed send is not stamped, so the next run tries again; it never throws', async () => {
    const refused = vi.fn<typeof fetch>(async () => new Response('', { status: 503 }));
    expect((await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl: refused })).kind).toBe('failed');
    const offline = vi.fn<typeof fetch>(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });
    const failed = await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl: offline });
    expect(failed).toEqual({ kind: 'failed', message: 'getaddrinfo ENOTFOUND' });
    expect(await installCountedAt()).toBeNull();

    const fetchImpl = okFetch();
    expect(await sendInstallOnce({ via: 'daily', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl })).toEqual({ kind: 'sent' });
  });

  it('keeps its stamp apart from the weekly count, whose writes would drop an unknown field', async () => {
    await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl: okFetch(), now: NOW });
    expect(installCountFile()).toBe(join(harborDir, 'install-count.json'));
    expect(JSON.parse(await readFile(installCountFile(), 'utf8'))).toEqual({ sentAt: NOW.toISOString(), via: 'init' });
  });
});

describe('what stops it', () => {
  it('HARBOR_TELEMETRY=0 and DO_NOT_TRACK=1', async () => {
    for (const env of [{ HARBOR_TELEMETRY: '0' }, { HARBOR_TELEMETRY: 'off' }, { DO_NOT_TRACK: '1' }]) {
      const fetchImpl = okFetch();
      expect(await sendInstallOnce({ via: 'init', facts: FACTS, env, target: TARGET, fetchImpl })).toEqual({ kind: 'skipped', why: 'env' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('CI and test runs, so our own pipelines are never counted', async () => {
    expect(isAutomatedRun({ CI: 'true' })).toBe(true);
    expect(isAutomatedRun({ VITEST: 'true' })).toBe(true);
    expect(isAutomatedRun({ NODE_ENV: 'test' })).toBe(true);
    expect(isAutomatedRun({ CI: '0' })).toBe(false);
    expect(isAutomatedRun({})).toBe(false);
    const fetchImpl = okFetch();
    expect(await sendInstallOnce({ via: 'init', facts: FACTS, env: { CI: '1' }, target: TARGET, fetchImpl })).toEqual({ kind: 'skipped', why: 'ci' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('this test run itself, by its own env', async () => {
    const fetchImpl = okFetch();
    expect(await sendInstallOnce({ via: 'init', facts: FACTS, target: TARGET, fetchImpl })).toEqual({ kind: 'skipped', why: 'ci' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a build with no key', async () => {
    const fetchImpl = okFetch();
    expect(await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: null, fetchImpl })).toEqual({ kind: 'skipped', why: 'no-key' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is not stopped by a No to the weekly question, which is a different count', async () => {
    await writeFile(join(harborDir, 'telemetry.json'), JSON.stringify({ enabled: false, askedAt: NOW.toISOString() }));
    expect(await sendInstallOnce({ via: 'init', facts: FACTS, env: PERSON_ENV, target: TARGET, fetchImpl: okFetch() })).toEqual({ kind: 'sent' });
  });
});

describe('what daily prints', () => {
  it('says each outcome in words', () => {
    expect(describeInstallSend({ kind: 'sent' })).toBe('Sent the one-time anonymous install count.');
    expect(describeInstallSend({ kind: 'skipped', why: 'already-sent' })).toBe('Already counted.');
    expect(describeInstallSend({ kind: 'failed', message: 'offline.' })).toContain('tries again on the next run');
  });
});
