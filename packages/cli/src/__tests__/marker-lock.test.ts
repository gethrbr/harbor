import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SharedModule = {
  markerPathFor(sessionId: string): string;
  lockPathFor(targetPath: string): string;
  writeMarker(sessionId: string, reported: boolean, signature?: unknown, transcriptPath?: string): void;
  updateMarkerRecall(sessionId: string, patch: Record<string, unknown>): void;
  updateMarkerSignature(sessionId: string, signature: unknown): void;
};

const SESSION = 'sess-marker-1';

let home: string;
let shared: SharedModule;

const marker = (): Record<string, unknown> =>
  JSON.parse(readFileSync(shared.markerPathFor(SESSION), 'utf8')) as Record<string, unknown>;

/** Another hook mid-write on this session's marker. Returns the lockfile to remove. */
function holdMarkerLock(): string {
  const lock = shared.lockPathFor(shared.markerPathFor(SESSION));
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
  return lock;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-marker-lock-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', join(home, '.harbor'));
  vi.stubEnv('CODEX_HOME', '');
  vi.resetModules();
  // @ts-expect-error a plain `.mjs` with no types.
  shared = (await import('../../hooks/_shared.mjs')) as SharedModule;
  shared.writeMarker(SESSION, false, ['a'], '/tmp/t.jsonl');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('the session marker', () => {
  it('folds a patch into the marker as it is on disk, and leaves no temp file', () => {
    shared.updateMarkerRecall(SESSION, { contextReset: true });
    shared.updateMarkerRecall(SESSION, { scanOffset: 42 });
    expect(marker()).toMatchObject({ sessionId: SESSION, signature: ['a'], contextReset: true, scanOffset: 42 });
    expect(readdirSync(dirname(shared.markerPathFor(SESSION))).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('skips an ordinary write while another hook holds the marker, rather than writing a stale copy', () => {
    const lock = holdMarkerLock();
    shared.updateMarkerRecall(SESSION, { scanOffset: 7 });
    shared.updateMarkerSignature(SESSION, ['b']);
    rmSync(lock, { force: true });
    expect(marker().scanOffset).toBeUndefined();
    expect(marker().signature).toEqual(['a']);
  });

  it('still lands the compact hook latch while the marker is held', () => {
    holdMarkerLock();
    shared.updateMarkerRecall(SESSION, { contextReset: true, barAt: null });
    expect(marker().contextReset).toBe(true);
  });

  it('still creates a marker while the lock is held: a session without one never reports', () => {
    holdMarkerLock();
    shared.writeMarker('sess-new', false);
    expect(existsSync(shared.markerPathFor('sess-new'))).toBe(true);
  });

  it('breaks a lock left by a hook that died, and writes', () => {
    const lock = holdMarkerLock();
    const old = new Date(Date.now() - 60_000);
    // A dead holder's lockfile is judged by its age.
    writeFileSync(lock, JSON.stringify({ pid: 1, at: old.toISOString(), token: 'dead' }));
    utimesSync(lock, old, old);
    shared.updateMarkerRecall(SESSION, { scanOffset: 9 });
    expect(marker().scanOffset).toBe(9);
  });
});
