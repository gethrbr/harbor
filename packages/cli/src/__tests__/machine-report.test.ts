import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readMachineIdentity } from '../machine.js';
import { buildSyncReport, postSyncReport, syncReportUrl } from '../sync-report.js';
import { machineFile } from '../paths.js';

let harborHome: string;

beforeEach(async () => {
  harborHome = await mkdtemp(join(tmpdir(), 'harbor-machine-'));
  vi.stubEnv('HARBOR_HOME', harborHome);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(harborHome, { recursive: true, force: true });
});

describe('readMachineIdentity', () => {
  it('mints once and returns the same id forever after', async () => {
    const first = await readMachineIdentity();
    const second = await readMachineIdentity();

    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
  });

  it('concurrent callers agree: one id, not two cards on the map', async () => {
    // Concurrent callers on one machine share one file. A
    // check-then-write outside the lock mints twice on a cold machine, and the
    // second laptop it invents can never be merged away.
    const ids = await Promise.all([
      readMachineIdentity(),
      readMachineIdentity(),
      readMachineIdentity(),
    ]);

    expect(new Set(ids.map((i) => i.id)).size).toBe(1);
    const onDisk = JSON.parse(await readFile(machineFile(), 'utf8')) as { id: string };
    expect(onDisk.id).toBe(ids[0]!.id);
  });

  it('replaces a corrupt file rather than refusing to run', async () => {
    await mkdir(harborHome, { recursive: true });
    await writeFile(machineFile(), '{not json', 'utf8');

    const identity = await readMachineIdentity();

    expect(identity.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('buildSyncReport', () => {
  it('carries this machine, its harborloop version, and no files', async () => {
    const report = await buildSyncReport();

    expect(report.machineId).toBe((await readMachineIdentity()).id);
    expect(report.hostname).not.toBe('');
    expect(report.cliVersion).not.toBe('');
    // The server requires the key; nothing is written onto a machine.
    expect(report.files).toEqual([]);
    expect(report).not.toHaveProperty('budget');
    expect(report).not.toHaveProperty('bundleHash');
  });
});

describe('postSyncReport', () => {
  const INPUT = {
    apiBase: 'https://api.example.com/v1',
    workspaceId: 'ws_1',
    bearerToken: 'runner-jwt',
    report: {
      machineId: 'm1',
      hostname: 'laptop',
      os: 'darwin',
      osVersion: '25.5.0',
      cliVersion: '0.1.0',
      files: [],
    },
  } as const;

  it('posts to the workspace-scoped endpoint with the bearer', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = ((url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return Promise.resolve(
        new Response(JSON.stringify({ success: true, data: { machines: 1 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
    }) as unknown as typeof fetch;

    const result = await postSyncReport({ ...INPUT, fetchImpl });

    expect(result).toEqual({ kind: 'ok', machines: 1 });
    expect(calls[0]!.url).toBe(syncReportUrl(INPUT.apiBase, 'ws_1'));
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: 'Bearer runner-jwt' });
  });

  it('a 404 is `unsupported`, not an error: an older backend is not a fault', async () => {
    const fetchImpl = (() =>
      Promise.resolve(new Response('', { status: 404 }))) as unknown as typeof fetch;

    expect(await postSyncReport({ ...INPUT, fetchImpl })).toEqual({ kind: 'unsupported' });
  });

  it('returns a network failure rather than throwing it at the caller', async () => {
    const fetchImpl = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;

    const result = await postSyncReport({ ...INPUT, fetchImpl });

    expect(result).toMatchObject({ kind: 'error', status: 'network' });
  });
});
