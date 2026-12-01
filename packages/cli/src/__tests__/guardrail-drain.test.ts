import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  drainFires,
  guardrailFiresPath,
  guardrailFiresUrl,
  guardrailSendingPath,
  toOutgoingFire,
  wireVia,
  type OutgoingFire,
} from '../guardrail-drain.js';

const WORKSPACE = 'ws_1';
const API = 'https://api.test/v1';
const ORIGIN = 'https://github.com/acme/repo';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harbor-gdrain-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** One row exactly as `recordFire` writes it, paths and all. */
function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: '2026-09-06T09:00:00.000Z',
    sessionId: 'ses_1',
    candidate: 'rm-recursive',
    mode: 'observe',
    program: 'rm',
    argv: ['-rf', 'packages/backend/src'],
    via: 'direct',
    targetClass: 'source',
    operandCount: 1,
    originUrl: ORIGIN,
    ...over,
  };
}

function seed(rows: Array<Record<string, unknown>>, path = guardrailFiresPath(dir)): void {
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
}

interface Sent {
  readonly url: string;
  readonly body: { originUrl?: string; fires: OutgoingFire[] };
}

/** A `fetch` that records every request and answers `status`. */
function recording(status = 200): { calls: Sent[]; fetchImpl: typeof fetch } {
  const calls: Sent[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Sent['body'],
    });
    return new Response(status === 204 ? '' : JSON.stringify({ success: true, data: {} }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function run(fetchImpl: typeof fetch) {
  return drainFires({
    apiBase: API,
    workspaceId: WORKSPACE,
    bearerToken: 'token',
    fetchImpl,
    dir,
  });
}

const live = () => guardrailFiresPath(dir);
const sending = () => guardrailSendingPath(dir);

describe('the row a machine keeps becomes the row the wire carries', () => {
  it('projects the ledger row onto the ingest schema, field for field', () => {
    expect(toOutgoingFire(row())).toEqual({
      candidateKey: 'rm-recursive',
      mode: 'OBSERVE',
      program: 'rm',
      via: 'direct',
      targetClass: 'source',
      operandCount: 1,
      sessionId: 'ses_1',
      firedAt: '2026-09-06T09:00:00.000Z',
    });
  });

  it.each([
    ['block', 'BLOCK'],
    ['hold', 'HOLD'],
    ['observe', 'OBSERVE'],
    ['BLOCK', 'OBSERVE'],
    ['warn', 'OBSERVE'],
  ])('sends a local mode of %j as %j', (local, wire) => {
    expect(toOutgoingFire(row({ mode: local }))?.mode).toBe(wire);
  });

  /** A bucket this machine invented is no bucket. The column is an enum on the wire. */
  it('drops a target class that is not one of the six', () => {
    expect(toOutgoingFire(row({ targetClass: 'catastrophic' }))?.targetClass).toBeNull();
    expect(toOutgoingFire(row({ targetClass: null }))?.targetClass).toBeNull();
  });

  it.each([
    ['direct', 'direct'],
    ['file', 'file'],
    ['npm run dev:reset (/Users/someone/repo/package.json)', 'script'],
    ['docker compose <- npm run db:down (/Users/someone/p/package.json)', 'script'],
    ['sh -c', 'shell'],
    ['unresolved-script', 'unresolved-script'],
    ['leak', 'leak'],
    ['something-new-from-the-resolver', 'other'],
  ])('reduces a via of %j to %j', (local, wire) => {
    expect(wireVia(local)).toBe(wire);
  });

  it.each([
    ['no candidate key', { candidate: '' }],
    ['no program', { program: '' }],
    ['a session id too long to store', { sessionId: 'x'.repeat(121) }],
    ['a timestamp that is not one', { at: 'yesterday' }],
  ])('drops a row with %s', (_label, over) => {
    expect(toOutgoingFire(row(over))).toBeNull();
  });

  it('uploads a fire the host never attributed, rather than binning it', () => {
    const wire = toOutgoingFire(row({ sessionId: '' }));

    expect(wire).not.toBeNull();
    expect(wire?.sessionId).toBeNull();
    expect(JSON.stringify(wire)).not.toMatch(/unknown|anonymous|unattributed/i);
  });

  it('carries the identity the hook minted, and omits one it never got', () => {
    expect(toOutgoingFire(row({ fireId: 'f1e2d3c4' }))?.fireId).toBe('f1e2d3c4');
    // A ledger written before `recordFire` stamped identity. The server hashes the
    // retired key for these, so they keep the idempotency they were written with.
    expect(toOutgoingFire(row({}))).not.toHaveProperty('fireId');
  });

  it('carries a local disarm, and nothing on an ordinary fire', () => {
    expect(toOutgoingFire(row({ localMode: 'observe' }))?.localMode).toBe('OBSERVE');
    expect(toOutgoingFire(row({}))).not.toHaveProperty('localMode');
    expect(toOutgoingFire(row({ localMode: 'off' }))).not.toHaveProperty('localMode');
  });

  it('carries the reason a person lifted a refusal with, and nothing on an ordinary fire', () => {
    expect(toOutgoingFire(row({ exceptionReason: '  scratch commit  ' }))?.exceptionReason).toBe('scratch commit');
    expect(toOutgoingFire(row({ exceptionReason: 'x'.repeat(300) }))?.exceptionReason).toHaveLength(200);
    expect(toOutgoingFire(row({}))).not.toHaveProperty('exceptionReason');
    expect(toOutgoingFire(row({ exceptionReason: '   ' }))).not.toHaveProperty('exceptionReason');
  });
  // A made-up machine.json id: a UUID, as the CLI mints one.
  const MACHINE_ID = '0b5c2f1e-6d4a-4c1b-9e8f-1a2b3c4d5e6f';
  it('carries the agent and the machine id, and nothing that is not shaped like them', () => {
    const fire = toOutgoingFire(row({ agent: 'cursor', machineKey: MACHINE_ID }));
    expect(fire?.agent).toBe('cursor');
    expect(fire?.machineKey).toBe(MACHINE_ID);
    expect(toOutgoingFire(row({}))).not.toHaveProperty('agent');
    expect(toOutgoingFire(row({}))).not.toHaveProperty('machineKey');
    expect(toOutgoingFire(row({ agent: 'dana-laptop' }))).not.toHaveProperty('agent');
    expect(toOutgoingFire(row({ machineKey: '/Users/dana/.harbor' }))).not.toHaveProperty('machineKey');
    expect(toOutgoingFire(row({ machineKey: 'x'.repeat(65) }))).not.toHaveProperty('machineKey');
  });
});

describe('the queue survives everything except a confirmed 200', () => {
  it('does nothing at all when no machine has seen anything', async () => {
    const { calls, fetchImpl } = recording();
    expect(await run(fetchImpl)).toEqual({ kind: 'idle' });
    expect(calls).toEqual([]);
  });

  it('rotates the ledger, posts it, and leaves neither file behind', async () => {
    seed([row(), row({ candidate: 'git-reset-hard', program: 'git' })]);
    const { calls, fetchImpl } = recording();

    expect(await run(fetchImpl)).toEqual({
      kind: 'drained',
      sent: 2,
      skipped: 0,
      rejected: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${API}/workspaces/ws_1/context/guardrails/fires`);
    expect(calls[0]!.body.originUrl).toBe(ORIGIN);
    expect(calls[0]!.body.fires.map((f) => f.candidateKey)).toEqual([
      'rm-recursive',
      'git-reset-hard',
    ]);
    expect(existsSync(live())).toBe(false);
    expect(existsSync(sending())).toBe(false);
  });

  it('keeps every row when the server fails, and sends them on the next tick', async () => {
    seed([row(), row({ sessionId: 'ses_2' })]);

    const failed = await run(recording(500).fetchImpl);
    expect(failed.kind).toBe('error');
    expect(existsSync(sending())).toBe(true);
    expect(readFileSync(sending(), 'utf8').trim().split('\n')).toHaveLength(2);

    const { calls, fetchImpl } = recording();
    expect(await run(fetchImpl)).toMatchObject({ kind: 'drained', sent: 2 });
    expect(calls[0]!.body.fires).toHaveLength(2);
    expect(existsSync(sending())).toBe(false);
  });

  it('never rotates onto a queue that is still waiting', async () => {
    seed([row()]);
    await run(recording(500).fetchImpl);
    // A fire recorded after the failed attempt, while the queue is still full.
    writeFileSync(live(), `${JSON.stringify(row({ sessionId: 'ses_later' }))}\n`, 'utf8');

    const { calls, fetchImpl } = recording(500);
    await run(fetchImpl);

    expect(calls[0]!.body.fires.map((f) => f.sessionId)).toEqual(['ses_1']);
    expect(readFileSync(live(), 'utf8')).toContain('ses_later');
  });

  it('sends a leftover queue and then the new ledger, in that order', async () => {
    seed([row({ sessionId: 'ses_old' })]);
    await run(recording(500).fetchImpl);
    writeFileSync(live(), `${JSON.stringify(row({ sessionId: 'ses_new' }))}\n`, 'utf8');

    const { calls, fetchImpl } = recording();
    expect(await run(fetchImpl)).toMatchObject({ kind: 'drained', sent: 2 });
    expect(calls.map((c) => c.body.fires[0]!.sessionId)).toEqual(['ses_old', 'ses_new']);
    expect(existsSync(live())).toBe(false);
  });

  it('keeps everything when the backend has no such route', async () => {
    seed([row()]);
    expect(await run(recording(404).fetchImpl)).toEqual({ kind: 'unsupported', queued: 1 });
    expect(existsSync(sending())).toBe(true);
  });

  it('drops what the server refuses outright, rather than retrying it forever', async () => {
    seed([row()]);
    expect(await run(recording(400).fetchImpl)).toEqual({
      kind: 'drained',
      sent: 0,
      skipped: 0,
      rejected: 1,
    });
    expect(existsSync(sending())).toBe(false);
  });

  it('keeps only the rows nobody acknowledged when a later batch fails', async () => {
    const OTHER = 'https://github.com/acme/other';
    seed([row({ sessionId: 'ses_a' }), row({ sessionId: 'ses_b', originUrl: OTHER })]);
    const calls: string[] = [];
    const fetchImpl = (async (_input: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Sent['body'];
      calls.push(body.originUrl ?? '');
      const status = body.originUrl === OTHER ? 500 : 200;
      return new Response(JSON.stringify({ success: status === 200, data: {} }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    expect(await run(fetchImpl)).toMatchObject({ kind: 'error', queued: 1 });
    const left = readFileSync(sending(), 'utf8').trim().split('\n');
    expect(left).toHaveLength(1);
    expect(left[0]).toContain('ses_b');

    const next = recording();
    expect(await run(next.fetchImpl)).toMatchObject({ kind: 'drained', sent: 1 });
    expect(next.calls.map((c) => c.body.fires[0]!.sessionId)).toEqual(['ses_b']);
  });

  it.each([401, 402, 403])('holds the queue after a %i, then offers it again', async (status) => {
    seed([row()]);
    expect(await run(recording(status).fetchImpl)).toMatchObject({ kind: 'error' });
    expect(existsSync(sending())).toBe(true);

    const held = recording();
    expect(await run(held.fetchImpl)).toMatchObject({ kind: 'error' });
    expect(held.calls).toEqual([]);

    // Once the hold has passed, the same rows go out.
    const note = `${sending()}.held`;
    const at = new Date(Date.now() - 16 * 60_000).toISOString();
    writeFileSync(note, JSON.stringify({ at, message: `HTTP ${status}` }));
    const later = recording();
    expect(await run(later.fetchImpl)).toMatchObject({ kind: 'drained', sent: 1 });
    expect(existsSync(note)).toBe(false);
  });

  it('does not hold the queue after a server error, which may pass on the next Stop', async () => {
    seed([row()]);
    await run(recording(503).fetchImpl);
    const next = recording();
    expect(await run(next.fetchImpl)).toMatchObject({ kind: 'drained', sent: 1 });
  });

  /** A half-written last line is normal: the hook appends while this reads. */
  it('skips a line it cannot parse and counts it', async () => {
    writeFileSync(live(), `${JSON.stringify(row())}\n{"at":"2026-`, 'utf8');
    const { calls, fetchImpl } = recording();
    expect(await run(fetchImpl)).toEqual({
      kind: 'drained',
      sent: 1,
      skipped: 1,
      rejected: 0,
    });
    expect(calls[0]!.body.fires).toHaveLength(1);
  });
});

describe('what the wire carries, and what it must never', () => {
  it('never sends a path, however the local row is shaped', async () => {
    seed([
      row({
        argv: ['-rf', '/Users/someone/harbor/packages/backend/src'],
        via: 'npm run nuke (/Users/someone/harbor/package.json)',
        program: '/usr/local/bin/rm',
      }),
    ]);
    const { calls, fetchImpl } = recording();
    await run(fetchImpl);

    const fires = JSON.stringify(calls[0]!.body.fires);
    expect(fires).not.toContain('/');
    expect(fires).not.toContain('argv');
    expect(fires).not.toContain('command');
    expect(calls[0]!.body.fires[0]).toMatchObject({
      program: 'rm',
      via: 'script',
      targetClass: 'source',
      operandCount: 1,
    });
  });

  it('leaves the raw spelling of the program on this machine', async () => {
    seed([row({ program: 'prisma', rawProgram: './node_modules/.bin/prisma' })]);
    const { calls, fetchImpl } = recording();
    await run(fetchImpl);

    const fires = JSON.stringify(calls[0]!.body.fires);
    expect(fires).not.toContain('rawProgram');
    expect(fires).not.toContain('node_modules');
    expect(calls[0]!.body.fires[0]).toMatchObject({ program: 'prisma' });
  });

  it('posts each repo separately, and a repo-less fire without an origin', async () => {
    seed([
      row(),
      row({ originUrl: 'https://github.com/acme/other', sessionId: 'ses_2' }),
      row({ originUrl: '', sessionId: 'ses_3' }),
    ]);
    const { calls, fetchImpl } = recording();
    await run(fetchImpl);

    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.body.originUrl)).toEqual([
      ORIGIN,
      'https://github.com/acme/other',
      undefined,
    ]);
  });

  /** `ingestFiresSchema` caps `fires` at 500, so a busy week is several requests. */
  it('splits a long queue into batches the schema will accept', async () => {
    seed(
      Array.from({ length: 501 }, (_, i) =>
        row({ sessionId: `ses_${i}`, at: new Date(1757145600000 + i).toISOString() })
      )
    );
    const { calls, fetchImpl } = recording();
    expect(await run(fetchImpl)).toMatchObject({ kind: 'drained', sent: 501 });
    expect(calls.map((c) => c.body.fires.length)).toEqual([500, 1]);
  });

  it('addresses the workspace route the backend actually mounts', () => {
    expect(guardrailFiresUrl('https://api.test/v1/', 'ws_9')).toBe(
      'https://api.test/v1/workspaces/ws_9/context/guardrails/fires'
    );
  });
});
