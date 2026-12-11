// The fire queue's engine (`hooks/_fire-drain.mjs`), imported in process from the source file:
// each ledger row projected onto the wire with no path on it, and the queue carried to the
// server and deleted only when every row was answered. `post` and `withLock` are the
// caller's, so here they are stand-ins; the queue files live in a temp folder.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type DrainResult,
  type OutgoingFire,
  type PostAnswer,
  REFUSED_HOLD_MS,
  answerForStatus,
  drainFireQueue,
  groupByOrigin,
  toOutgoingFire,
  wireServerName,
  wireVia,
} from '../hooks/_fire-drain.mjs';

const AT = '2026-12-01T10:00:00.000Z';
const row = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  candidate: 'git-push-force',
  program: 'git',
  via: 'direct',
  sessionId: 's1',
  at: AT,
  mode: 'block',
  ...extra,
});

describe('toOutgoingFire', () => {
  it('projects a full row and keeps only the safe optional fields', () => {
    expect(
      toOutgoingFire(
        row({
          program: '/usr/local/bin/git',
          fireId: 'f-1',
          targetClass: 'source',
          operandCount: 2.7,
          localMode: 'observe',
          exceptionReason: `  ${'r'.repeat(250)}  `,
          agent: 'codex',
          machineKey: 'abc-123',
          argv: ['/Users/me/secret'],
        }),
      ),
    ).toEqual({
      candidateKey: 'git-push-force',
      program: 'git',
      via: 'direct',
      sessionId: 's1',
      fireId: 'f-1',
      firedAt: AT,
      targetClass: 'source',
      operandCount: 2,
      mode: 'BLOCK',
      localMode: 'OBSERVE',
      exceptionReason: 'r'.repeat(200),
      agent: 'codex',
      machineKey: 'abc-123',
    });
  });

  it('fills the defaults for a bare row', () => {
    expect(toOutgoingFire(row({ sessionId: undefined, mode: 'weird', operandCount: Infinity, targetClass: 'nowhere', fireId: 'x'.repeat(65) }))).toEqual({
      candidateKey: 'git-push-force',
      program: 'git',
      via: 'direct',
      sessionId: null,
      firedAt: AT,
      targetClass: null,
      operandCount: 0,
      mode: 'OBSERVE',
    });
    expect(toOutgoingFire(row({ operandCount: 5000 }))?.operandCount).toBe(1000);
    expect(toOutgoingFire(row({ operandCount: -3 }))?.operandCount).toBe(0);
  });

  it('drops agents and machine keys outside their shapes', () => {
    const out = toOutgoingFire(row({ agent: 'gemini', machineKey: '/Users/me', exceptionReason: '  ', localMode: 'off' }));
    expect(out).not.toHaveProperty('agent');
    expect(out).not.toHaveProperty('machineKey');
    expect(out).not.toHaveProperty('exceptionReason');
    expect(out).not.toHaveProperty('localMode');
  });

  it.each([
    ['no candidate', row({ candidate: '' })],
    ['a long candidate', row({ candidate: 'c'.repeat(121) })],
    ['no program', row({ program: 5 })],
    ['a long program', row({ program: 'p'.repeat(81) })],
    ['no via', row({ via: '' })],
    ['a long session', row({ sessionId: 's'.repeat(121) })],
    ['no stamp', row({ at: '' })],
    ['a bad stamp', row({ at: 'yesterday' })],
  ])('refuses a row with %s', (_label, input) => {
    expect(toOutgoingFire(input)).toBeNull();
  });

  it('refuses something that is not a row', () => {
    expect(toOutgoingFire(null)).toBeNull();
    expect(toOutgoingFire('x')).toBeNull();
  });

  it('names an MCP server with every path cut', () => {
    expect(toOutgoingFire(row({ via: 'mcp', program: 'node /Users/me/srv.js' }))?.program).toBe('node …/srv.js');
  });
});

describe('wireServerName', () => {
  it('keeps hosts, scoped packages and plain words, and cuts paths', () => {
    expect(wireServerName('mcp.linear.app')).toBe('mcp.linear.app');
    expect(wireServerName('npx @modelcontextprotocol/server-postgres')).toBe('npx @modelcontextprotocol/server-postgres');
    expect(wireServerName('mcp.example.com:8443/private/path')).toBe('mcp.example.com:8443/…');
    expect(wireServerName('node C:\\Users\\me\\srv.js')).toBe('node …/srv.js');
  });
});

describe('wireVia', () => {
  it.each([
    ['direct', 'direct'],
    ['file', 'file'],
    ['cycle', 'cycle'],
    ['mcp', 'mcp'],
    ['depth', 'depth'],
    ['unresolved-script', 'unresolved-script'],
    ['leak', 'leak'],
    ['npm run dev:reset (/Users/me/repo/package.json)', 'script'],
    ['bash -c', 'shell'],
    ['/Users/me/something-new', 'other'],
  ])('%s travels as %s', (via, wire) => {
    expect(wireVia(via)).toBe(wire);
  });
});

describe('groupByOrigin', () => {
  it('groups by repo, with no repo as the empty key, and counts the rows it skipped', () => {
    const { batches, skipped } = groupByOrigin([
      JSON.stringify(row({ originUrl: 'https://github.com/a/b' })),
      '',
      '{"half',
      JSON.stringify(row({ candidate: '' })),
      JSON.stringify(row({ originUrl: 'https://github.com/a/b', candidate: 'second' })),
      JSON.stringify(row()),
    ]);
    expect(skipped).toBe(2);
    expect(batches.get('https://github.com/a/b')?.map((f) => f.candidateKey)).toEqual(['git-push-force', 'second']);
    expect(batches.get('')).toHaveLength(1);
  });
});

describe('answerForStatus', () => {
  it.each<[number, PostAnswer]>([
    [200, 'sent'],
    [204, 'sent'],
    [404, { kind: 'unsupported', message: 'HTTP 404' }],
    [401, { kind: 'error', message: 'HTTP 401', refused: true }],
    [402, { kind: 'error', message: 'HTTP 402', refused: true }],
    [403, { kind: 'error', message: 'HTTP 403', refused: true }],
    [429, { kind: 'error', message: 'HTTP 429' }],
    [503, { kind: 'error', message: 'HTTP 503' }],
    [400, 'rejected'],
    [422, 'rejected'],
  ])('reads HTTP %i', (status, answer) => {
    expect(answerForStatus(status)).toEqual(answer);
  });
});

describe('drainFireQueue', () => {
  let dir: string;
  let firesPath: string;
  let sendingPath: string;
  let posted: Array<{ origin: string; count: number }>;
  const lockedPaths: string[] = [];

  const withLock = async (path: string, critical: () => Promise<DrainResult>): Promise<DrainResult> => {
    lockedPaths.push(path);
    return critical();
  };
  const ledger = (rows: Array<Record<string, unknown>>): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const answering = (answers: PostAnswer[]): ((origin: string, fires: OutgoingFire[]) => Promise<PostAnswer>) => {
    return async (origin, fires) => {
      posted.push({ origin, count: fires.length });
      return answers.shift() ?? 'sent';
    };
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'harbor-drain-unit-'));
    firesPath = join(dir, 'guardrail-fires.jsonl');
    sendingPath = join(dir, 'guardrail-fires.sending.jsonl');
    posted = [];
    lockedPaths.length = 0;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is idle with nothing to send', async () => {
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).toEqual({ kind: 'idle' });
    expect(lockedPaths).toEqual([sendingPath]);
  });

  it('rotates the live ledger, sends it per repo, and deletes it once all is answered', async () => {
    writeFileSync(firesPath, ledger([row({ originUrl: 'o1' }), row({ originUrl: 'o2' }), row({ originUrl: 'o1', candidate: '' })]));
    const result = await drainFireQueue({ firesPath, sendingPath, post: answering(['sent', 'rejected']), withLock });
    expect(result).toEqual({ kind: 'drained', sent: 1, skipped: 1, rejected: 1 });
    expect(posted).toEqual([
      { origin: 'o1', count: 1 },
      { origin: 'o2', count: 1 },
    ]);
    expect(existsSync(firesPath)).toBe(false);
    expect(existsSync(sendingPath)).toBe(false);
  });

  it('sends a leftover queue first, then the live ledger, and adds the two up', async () => {
    writeFileSync(sendingPath, ledger([row()]));
    writeFileSync(firesPath, ledger([row(), row()]));
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).toEqual({
      kind: 'drained',
      sent: 3,
      skipped: 0,
      rejected: 0,
    });
  });

  it('removes a queue that is empty or holds only bad rows', async () => {
    writeFileSync(sendingPath, '\n');
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).toEqual({ kind: 'idle' });
    writeFileSync(firesPath, '{"broken\n');
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).toEqual({
      kind: 'drained',
      sent: 0,
      skipped: 1,
      rejected: 0,
    });
    expect(existsSync(sendingPath)).toBe(false);
  });

  it('keeps only the unanswered rows when the server fails part-way, and does not rotate onto them', async () => {
    writeFileSync(firesPath, ledger([row({ originUrl: 'o1' }), row({ originUrl: 'o2', candidate: 'kept' })]));
    const result = await drainFireQueue({ firesPath, sendingPath, post: answering(['sent', { kind: 'error', message: 'HTTP 503' }]), withLock });
    expect(result).toEqual({ kind: 'error', message: 'HTTP 503', queued: 1 });
    const left = readFileSync(sendingPath, 'utf8').trim().split('\n');
    expect(left.map((line) => (JSON.parse(line) as { candidate: string }).candidate)).toEqual(['kept']);

    writeFileSync(firesPath, ledger([row({ candidate: 'newer' })]));
    const again = await drainFireQueue({ firesPath, sendingPath, post: answering([{ kind: 'unsupported', message: 'HTTP 404' }]), withLock });
    expect(again).toEqual({ kind: 'unsupported', queued: 1 });
    expect(existsSync(firesPath)).toBe(true);
  });

  it('holds a refused queue back for a while instead of resending it', async () => {
    writeFileSync(firesPath, ledger([row()]));
    const refused = await drainFireQueue({
      firesPath,
      sendingPath,
      post: answering([{ kind: 'error', message: 'HTTP 401', refused: true }]),
      withLock,
    });
    expect(refused).toEqual({ kind: 'error', message: 'HTTP 401', queued: 1 });
    expect(existsSync(`${sendingPath}.held`)).toBe(true);
    const held = await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock });
    expect(held).toEqual({ kind: 'error', message: 'held after HTTP 401', queued: 0 });
    expect(posted).toHaveLength(1);

    // An old note, or one from the future, holds nothing.
    writeFileSync(`${sendingPath}.held`, JSON.stringify({ at: new Date(Date.now() - REFUSED_HOLD_MS - 1).toISOString(), message: 'HTTP 401' }));
    expect((await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).kind).toBe('drained');
    expect(existsSync(`${sendingPath}.held`)).toBe(false);
  });

  it('reads a held note with no message as refused, and one from the future as nothing', async () => {
    writeFileSync(sendingPath, ledger([row()]));
    writeFileSync(`${sendingPath}.held`, JSON.stringify({ at: new Date().toISOString() }));
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).toEqual({
      kind: 'error',
      message: 'held after refused',
      queued: 0,
    });
    writeFileSync(`${sendingPath}.held`, JSON.stringify({ at: new Date(Date.now() + 60_000).toISOString() }));
    expect((await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).kind).toBe('drained');
  });

  it('sends a big queue in batches of 500', async () => {
    writeFileSync(firesPath, ledger(Array.from({ length: 1201 }, () => row())));
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock })).toMatchObject({ kind: 'drained', sent: 1201 });
    expect(posted.map((p) => p.count)).toEqual([500, 500, 201]);
  });

  it('never throws: a failing lock or post comes back as an error', async () => {
    const failingLock = async (): Promise<DrainResult> => {
      throw new Error('lock wedged');
    };
    expect(await drainFireQueue({ firesPath, sendingPath, post: answering([]), withLock: failingLock })).toEqual({
      kind: 'error',
      message: 'lock wedged',
      queued: 0,
    });
    writeFileSync(firesPath, ledger([row()]));
    const throwing = async (): Promise<PostAnswer> => {
      throw 'offline';
    };
    expect(await drainFireQueue({ firesPath, sendingPath, post: throwing, withLock })).toEqual({ kind: 'error', message: 'offline', queued: 0 });
  });
});
