// Per-session markers (`hooks/_markers.mjs`): the file every hook reads to know a session was
// seen, what recall served it and whether it was reported. Each write is a fresh object, so
// these tests pin which fields survive a rewrite.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  captureBarHeld,
  codexHeadless,
  listMarkers,
  markReported,
  markerPathFor,
  readMarker,
  touchMarker,
  transcriptHostVersion,
  updateMarkerEmptyAsk,
  updateMarkerRecall,
  updateMarkerReportKey,
  updateMarkerSignature,
  versionAtLeast,
  writeMarker,
} from '../hooks/_markers.mjs';

const SESSIONS = join(homedir(), '.harbor', 'cli-sessions');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-markers-'));
});

afterEach(() => {
  rmSync(SESSIONS, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe('markerPathFor', () => {
  it('keeps the file name safe for any session id', () => {
    expect(markerPathFor('abc-1.2_3')).toBe(join(SESSIONS, 'abc-1.2_3.json'));
    expect(markerPathFor('../../etc/passwd')).toBe(join(SESSIONS, '.._.._etc_passwd.json'));
  });
});

describe('writeMarker', () => {
  it('creates the marker with its signature and transcript', () => {
    writeMarker('s1', false, ['a', 'b'], '/t.jsonl');
    const marker = readMarker(markerPathFor('s1'));
    expect(marker).toMatchObject({ sessionId: 's1', reported: false, signature: ['a', 'b'], transcriptPath: '/t.jsonl' });
    expect(Number.isFinite(Date.parse(marker?.createdAt ?? ''))).toBe(true);
  });

  it('keeps createdAt and every carried field across a rewrite', () => {
    const path = markerPathFor('s2');
    mkdirSync(SESSIONS, { recursive: true });
    const carried = {
      sessionId: 's2',
      createdAt: '2026-01-01T00:00:00.000Z',
      signature: ['x'],
      transcriptPath: '/old.jsonl',
      deliveredAt: 'd',
      scanOffset: 42,
      contextReset: true,
      barAt: 'b',
      emptyAsk: ['q'],
      redeliveryAttempts: 2,
      failureNoticedAt: 'f',
      repairedAt: 'r',
      reportKey: 'k',
      toolServedKeys: ['t1'],
    };
    writeFileSync(path, JSON.stringify({ ...carried, dropped: 'not carried' }));
    writeMarker('s2', true);
    const marker = readMarker(path);
    expect(typeof marker?.lastSeenAt).toBe('string');
    expect({ ...marker, lastSeenAt: undefined }).toStrictEqual({ ...carried, reported: true, lastSeenAt: undefined });
  });

  it('replaces the signature and transcript when new ones are passed', () => {
    writeMarker('s3', false, ['old'], '/old.jsonl');
    writeMarker('s3', false, ['new'], '/new.jsonl');
    expect(readMarker(markerPathFor('s3'))).toMatchObject({ signature: ['new'], transcriptPath: '/new.jsonl' });
  });
});

describe('updates to an existing marker', () => {
  it('do nothing when the session has no marker', () => {
    updateMarkerSignature('none', ['a']);
    updateMarkerEmptyAsk('none', ['a']);
    updateMarkerRecall('none', { scanOffset: 1 });
    touchMarker('none');
    updateMarkerReportKey('none', 'k');
    markReported('none');
    expect(existsSync(markerPathFor('none'))).toBe(false);
  });

  it('set the signature and the empty-ask set, blanking a non-array', () => {
    writeMarker('u1', false);
    updateMarkerSignature('u1', ['s']);
    updateMarkerEmptyAsk('u1', ['e']);
    expect(readMarker(markerPathFor('u1'))).toMatchObject({ signature: ['s'], emptyAsk: ['e'] });
    updateMarkerSignature('u1', 'bad');
    updateMarkerEmptyAsk('u1', null);
    expect(readMarker(markerPathFor('u1'))).toMatchObject({ signature: [], emptyAsk: [] });
  });

  it('flip reported, at the explicit path when given', () => {
    writeMarker('u2', false);
    markReported('u2');
    expect(readMarker(markerPathFor('u2'))?.reported).toBe(true);
    const legacy = join(dir, 'legacy.json');
    writeFileSync(legacy, JSON.stringify({ sessionId: 'u3', reported: false }));
    markReported('u3', legacy);
    expect(readMarker(legacy)?.reported).toBe(true);
  });

  it('stamp liveness and the report key', () => {
    const path = markerPathFor('u4');
    mkdirSync(SESSIONS, { recursive: true });
    writeFileSync(path, JSON.stringify({ sessionId: 'u4', lastSeenAt: '2000-01-01T00:00:00.000Z' }));
    touchMarker('u4');
    expect(readMarker(path)?.lastSeenAt).not.toBe('2000-01-01T00:00:00.000Z');
    updateMarkerReportKey('u4', 'key-1');
    expect(readMarker(path)?.reportKey).toBe('key-1');
  });
});

describe('updateMarkerRecall', () => {
  it('writes only well-formed fields', () => {
    writeMarker('r1', false);
    updateMarkerRecall('r1', {
      scanOffset: 10,
      deliveredAt: 'now',
      redeliveryAttempts: 0,
      failureNoticedAt: 'f',
      repairedAt: 'r',
      barAt: 'b',
      toolServedKeys: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      contextReset: true,
    });
    expect(readMarker(markerPathFor('r1'))).toMatchObject({
      scanOffset: 10,
      deliveredAt: 'now',
      redeliveryAttempts: 0,
      failureNoticedAt: 'f',
      repairedAt: 'r',
      barAt: 'b',
      toolServedKeys: ['3', '4', '5', '6', '7', '8', '9', '10'],
      contextReset: true,
    });
  });

  it('ignores a bad offset or attempt count, and clears the latch and bar on request', () => {
    writeMarker('r2', false);
    updateMarkerRecall('r2', { scanOffset: 5, redeliveryAttempts: 1, contextReset: true, barAt: 'b' });
    updateMarkerRecall('r2', { scanOffset: Number.NaN, redeliveryAttempts: -1, contextReset: false, barAt: null });
    const marker = readMarker(markerPathFor('r2'));
    expect(marker).toMatchObject({ scanOffset: 5, redeliveryAttempts: 1 });
    expect(marker).not.toHaveProperty('contextReset');
    expect(marker).not.toHaveProperty('barAt');
    updateMarkerRecall('r2', { redeliveryAttempts: 1.5 });
    expect(readMarker(markerPathFor('r2'))?.redeliveryAttempts).toBe(1);
  });
});

describe('captureBarHeld', () => {
  it('holds only with a bar stamp and no compaction latched', () => {
    expect(captureBarHeld('b1')).toBe(false);
    writeMarker('b1', false);
    expect(captureBarHeld('b1')).toBe(false);
    updateMarkerRecall('b1', { barAt: 'now' });
    expect(captureBarHeld('b1')).toBe(true);
    updateMarkerRecall('b1', { contextReset: true });
    expect(captureBarHeld('b1')).toBe(false);
  });
});

describe('transcriptHostVersion and versionAtLeast', () => {
  it('reads the last version the transcript stamps', () => {
    const path = join(dir, 't.jsonl');
    writeFileSync(path, '{"version":"2.1.3"}\n{"version":"2.1.318","x":1}\n');
    expect(transcriptHostVersion(path)).toEqual([2, 1, 318]);
  });

  it('answers null for no stamp, a missing file or no path', () => {
    const path = join(dir, 'plain.jsonl');
    writeFileSync(path, '{"type":"user"}\n');
    expect(transcriptHostVersion(path)).toBeNull();
    expect(transcriptHostVersion(join(dir, 'missing'))).toBeNull();
    expect(transcriptHostVersion('')).toBeNull();
    expect(transcriptHostVersion(5)).toBeNull();
  });

  it('compares part by part', () => {
    expect(versionAtLeast([2, 1, 318], [2, 1, 300])).toBe(true);
    expect(versionAtLeast([2, 1, 300], [2, 1, 300])).toBe(true);
    expect(versionAtLeast([2, 0, 999], [2, 1, 0])).toBe(false);
    expect(versionAtLeast([3, 0, 0], [2, 9, 9])).toBe(true);
    expect(versionAtLeast(null, [1])).toBe(false);
  });
});

describe('codexHeadless', () => {
  it('is true only for a rollout whose session_meta says exec', () => {
    const exec = join(dir, 'rollout-1.jsonl');
    writeFileSync(exec, '{"type":"session_meta","payload":{"source":"exec"}}\n');
    expect(codexHeadless(exec)).toBe(true);
    const app = join(dir, 'rollout-2.jsonl');
    writeFileSync(app, '{"type":"session_meta","source":"vscode"}\n');
    expect(codexHeadless(app)).toBe(false);
  });

  it('is false for a file not named like a rollout, or one that is missing', () => {
    const other = join(dir, 'other.jsonl');
    writeFileSync(other, '{"type":"session_meta","source":"exec"}\n');
    expect(codexHeadless(other)).toBe(false);
    expect(codexHeadless(join(dir, 'rollout-missing.jsonl'))).toBe(false);
    expect(codexHeadless(undefined)).toBe(false);
  });
});

describe('listMarkers', () => {
  it('is empty with no folder', () => {
    expect(listMarkers()).toEqual([]);
  });

  it('lists live markers and garbage-collects stale ones with their sidecars', () => {
    mkdirSync(SESSIONS, { recursive: true });
    const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(join(SESSIONS, 'stale.json'), JSON.stringify({ sessionId: 'stale', createdAt: old }));
    for (const ext of ['bundle', 'subagents.jsonl', 'served']) writeFileSync(join(SESSIONS, `stale.${ext}`), 'x');
    const created = '2026-12-10T00:00:00.000Z';
    const fresh = new Date(Date.now() - 1000).toISOString();
    writeFileSync(
      join(SESSIONS, 'live.json'),
      JSON.stringify({ sessionId: 'live', createdAt: fresh, lastSeenAt: fresh, reported: 1, transcriptPath: '/t' }),
    );
    writeFileSync(join(SESSIONS, 'nolast.json'), JSON.stringify({ sessionId: 'nolast', createdAt: fresh }));
    writeFileSync(join(SESSIONS, 'bad.json'), JSON.stringify({ createdAt: created }));
    writeFileSync(join(SESSIONS, 'notes.txt'), 'x');

    const listed = listMarkers().sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    expect(listed).toEqual([
      {
        sessionId: 'live',
        path: join(SESSIONS, 'live.json'),
        reported: true,
        createdAt: Date.parse(fresh),
        lastSeenAt: Date.parse(fresh),
        transcriptPath: '/t',
      },
      {
        sessionId: 'nolast',
        path: join(SESSIONS, 'nolast.json'),
        reported: false,
        createdAt: Date.parse(fresh),
        lastSeenAt: Date.parse(fresh),
        transcriptPath: '',
      },
    ]);
    expect(readdirSync(SESSIONS).filter((name) => name.startsWith('stale'))).toEqual([]);
  });
});
