// Outbox service unit tests.
// Cover: backoff schedule, enqueue accepting both prisma + tx clients,
// claim/done/retry-or-fail transitions, dispatch wiring per kind, and the
// stats roll-up.

const upsertConventionAtom = jest.fn();
const revokeConventionAtom = jest.fn();
const graduateConventionAtom = jest.fn();
const upsertFactAtom = jest.fn();
const revokeFactAtom = jest.fn();
const upsertMemoryChunkAtoms = jest.fn();
const revokeLegacySkillAtoms = jest.fn();
const spaceScopeToStore = jest.fn();
const propagateSupersession = jest.fn();
const backfillWorkspaceProseEmbeddings = jest.fn();
const backfillSpaceProseEmbeddings = jest.fn();

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: jest.fn(() => ({
      upsertConventionAtom,
      revokeConventionAtom,
      graduateConventionAtom,
      upsertFactAtom,
      revokeFactAtom,
      upsertMemoryChunkAtoms,
      revokeLegacySkillAtoms,
      spaceScopeToStore,
      backfillWorkspaceProseEmbeddings,
      backfillSpaceProseEmbeddings,
    })),
    getSupersedePropagatorService: jest.fn(() => ({
      propagate: propagateSupersession,
    })),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

const mockPrismaState = {
  // The admit guard re-reads the row an upsert event was minted from,
  // so every dispatch test now needs a row to find. Default ACTIVE: the guard
  // must be invisible to every case that is not the race it closes.
  convention: { findUnique: jest.fn() },
  fact: { findUnique: jest.fn() },
  contextOutboxEvent: {
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
    groupBy: jest.fn(),
  },
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({
  prisma: mockPrismaState,
}));

import { counter } from '@/lib/utils/metrics.util';
import {
  CLAIM_LEASE_MS,
  ContextOutboxService,
  MAX_ATTEMPTS,
  computeNextAttemptAt,
} from '@/services/context-outbox.service';
import {
  STORED_FACT_ID_KEY,
  STORED_SHARED_SCOPE,
} from '@/lib/kg/stored-values';

const resetAllMocks = (): void => {
  jest.clearAllMocks();
  for (const model of [mockPrismaState.convention, mockPrismaState.fact])
    model.findUnique.mockReset().mockResolvedValue({ status: 'ACTIVE' });
  mockPrismaState.contextOutboxEvent.create.mockReset();
  mockPrismaState.contextOutboxEvent.update.mockReset();
  mockPrismaState.contextOutboxEvent.updateMany.mockReset();
  mockPrismaState.contextOutboxEvent.findMany.mockReset();
  mockPrismaState.contextOutboxEvent.groupBy.mockReset();
  mockPrismaState.$transaction.mockReset();
  mockPrismaState.$queryRaw.mockReset();
};

describe('computeNextAttemptAt', () => {
  it('uses the first backoff entry for attempts=0', () => {
    const now = new Date('2026-06-05T00:00:00Z');
    const next = computeNextAttemptAt(0, now);
    // First backoff is 1m
    expect(next.getTime() - now.getTime()).toBe(60_000);
  });

  it('caps at the last backoff entry beyond the schedule length', () => {
    const now = new Date('2026-06-05T00:00:00Z');
    const next = computeNextAttemptAt(50, now);
    // Last backoff is 1h
    expect(next.getTime() - now.getTime()).toBe(60 * 60_000);
  });

  it('is monotonically non-decreasing across attempt counts', () => {
    const now = new Date('2026-06-05T00:00:00Z');
    let prev = 0;
    for (let attempts = 0; attempts < 12; attempts++) {
      const delta =
        computeNextAttemptAt(attempts, now).getTime() - now.getTime();
      expect(delta).toBeGreaterThanOrEqual(prev);
      prev = delta;
    }
  });
});

describe('ContextOutboxService.enqueue', () => {
  beforeEach(resetAllMocks);

  it('uses the supplied tx client when provided', async () => {
    const txCreate = jest.fn().mockResolvedValue({ id: 'ob_1' });
    const tx = { contextOutboxEvent: { create: txCreate } };

    const svc = new ContextOutboxService();
    await svc.enqueue(
      {
        workspaceId: 'ws_1',
        kind: 'CONVENTION_UPSERT' as never,
        payload: { conventionId: 'c_1' } as never,
      },
      tx as never
    );

    expect(txCreate).toHaveBeenCalledTimes(1);
    expect(mockPrismaState.contextOutboxEvent.create).not.toHaveBeenCalled();
  });

  it('falls back to the default prisma client when tx is omitted', async () => {
    mockPrismaState.contextOutboxEvent.create.mockResolvedValue({ id: 'ob_2' });

    const svc = new ContextOutboxService();
    await svc.enqueue({
      workspaceId: 'ws_1',
      kind: 'CONVENTION_UPSERT' as never,
      payload: { conventionId: 'c_1' } as never,
    });

    expect(mockPrismaState.contextOutboxEvent.create).toHaveBeenCalledTimes(1);
  });
});

describe('ContextOutboxService.claimBatch', () => {
  beforeEach(resetAllMocks);

  // The row lock ends when the claim transaction
  // commits, before anything is dispatched. A claimed row has to carry its own
  // lease, or a second process claims it again mid-dispatch.
  it('leases what it claims, and skips rows another worker still holds', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'ob_1' }]),
      contextOutboxEvent: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([{ id: 'ob_1' }]),
      },
    };
    mockPrismaState.$transaction.mockImplementation(
      (fn: (client: typeof tx) => unknown) => fn(tx)
    );

    const before = Date.now();
    const rows = await new ContextOutboxService().claimBatch(5);

    expect(rows).toEqual([{ id: 'ob_1' }]);
    const sql = (tx.$queryRaw.mock.calls[0][0] as string[]).join('?');
    expect(sql).toContain('"claimedUntil" IS NULL OR "claimedUntil" <= NOW()');
    const { data } = tx.contextOutboxEvent.updateMany.mock.calls[0][0];
    expect(data.attempts).toEqual({ increment: 1 });
    expect(data.claimedUntil.getTime()).toBeGreaterThanOrEqual(
      before + CLAIM_LEASE_MS
    );
  });

  it('every settle gives the lease back', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    const svc = new ContextOutboxService();
    const row = {
      id: 'ob_9',
      attempts: 1,
      workspaceId: 'ws_1',
      kind: 'CONVENTION_UPSERT',
      payload: {},
      status: 'PENDING',
      lastError: null,
      nextAttemptAt: new Date(),
      claimedUntil: new Date(),
      createdAt: new Date(),
      completedAt: null,
    } as never;

    await svc.markDone('ob_9');
    await svc.markRetryOrFail(row, new Error('boom'));
    await svc.markRetryOrFail(
      { ...(row as object), attempts: MAX_ATTEMPTS } as never,
      new Error('boom')
    );

    const writes = mockPrismaState.contextOutboxEvent.update.mock.calls;
    expect(writes).toHaveLength(3);
    for (const [call] of writes) expect(call.data.claimedUntil).toBeNull();
  });
});

describe('ContextOutboxService.markRetryOrFail', () => {
  beforeEach(resetAllMocks);

  it('transitions to PENDING with backoff when attempts < cap', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});

    const svc = new ContextOutboxService();
    const status = await svc.markRetryOrFail(
      {
        id: 'ob_3',
        attempts: 2,
        workspaceId: 'ws_1',
        kind: 'CONVENTION_UPSERT',
        payload: {} as never,
        status: 'PENDING',
        lastError: null,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        completedAt: null,
      } as never,
      new Error('boom')
    );

    expect(status).toBe('PENDING');
    expect(mockPrismaState.contextOutboxEvent.update).toHaveBeenCalledTimes(1);
    const call = mockPrismaState.contextOutboxEvent.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'ob_3' });
    expect(call.data.status).toBe('PENDING');
    expect(typeof call.data.lastError).toBe('string');
    expect(call.data.lastError).toContain('boom');
    expect(call.data.nextAttemptAt).toBeInstanceOf(Date);
  });

  it('transitions to FAILED at the attempts cap', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});

    const svc = new ContextOutboxService();
    const status = await svc.markRetryOrFail(
      {
        id: 'ob_4',
        attempts: MAX_ATTEMPTS,
        workspaceId: 'ws_1',
        kind: 'CONVENTION_UPSERT',
        payload: {} as never,
        status: 'PENDING',
        lastError: null,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        completedAt: null,
      } as never,
      new Error('boom')
    );

    expect(status).toBe('FAILED');
    const call = mockPrismaState.contextOutboxEvent.update.mock.calls[0][0];
    expect(call.data.status).toBe('FAILED');
    expect(call.data.completedAt).toBeInstanceOf(Date);
    // The dead-letter is a number now, not only a log line.
    expect(counter).toHaveBeenCalledWith('kg.outbox.failed', {
      workspaceId: 'ws_1',
      kind: 'CONVENTION_UPSERT',
    });
  });

  it('a retry that is not yet at the cap counts nothing', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    const svc = new ContextOutboxService();
    await svc.markRetryOrFail(
      {
        id: 'ob_5',
        attempts: 1,
        workspaceId: 'ws_1',
        kind: 'CONVENTION_UPSERT',
        payload: {} as never,
        status: 'PENDING',
        lastError: null,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        completedAt: null,
      } as never,
      new Error('boom')
    );
    expect(counter).not.toHaveBeenCalledWith(
      'kg.outbox.failed',
      expect.anything()
    );
  });

  it('truncates very long error messages', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    const giant = 'x'.repeat(5000);

    const svc = new ContextOutboxService();
    await svc.markRetryOrFail(
      {
        id: 'ob_5',
        attempts: 0,
        workspaceId: 'ws_1',
        kind: 'CONVENTION_UPSERT',
        payload: {} as never,
        status: 'PENDING',
        lastError: null,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        completedAt: null,
      } as never,
      new Error(giant)
    );

    const call = mockPrismaState.contextOutboxEvent.update.mock.calls[0][0];
    expect(call.data.lastError.length).toBeLessThanOrEqual(2000);
  });
});

describe('ContextOutboxService.dispatch', () => {
  beforeEach(() => {
    resetAllMocks();
    upsertConventionAtom.mockReset();
    revokeConventionAtom.mockReset();
    graduateConventionAtom.mockReset();
    upsertFactAtom.mockReset();
    revokeFactAtom.mockReset();
    upsertMemoryChunkAtoms.mockReset();
    revokeLegacySkillAtoms.mockReset();
    spaceScopeToStore.mockReset();
    propagateSupersession.mockReset();
    backfillWorkspaceProseEmbeddings
      .mockReset()
      .mockResolvedValue({ examined: 1, embedded: 1 });
    backfillSpaceProseEmbeddings
      .mockReset()
      .mockResolvedValue({ examined: 1, embedded: 1 });
  });

  const makeRow = (kind: string, payload: Record<string, unknown>) =>
    ({
      id: `ob_${kind}`,
      attempts: 1,
      workspaceId: 'ws_1',
      kind,
      payload,
      status: 'PENDING',
      lastError: null,
      nextAttemptAt: new Date(),
      createdAt: new Date(),
      completedAt: null,
    }) as never;

  it('routes CONVENTION_UPSERT to kg.upsertConventionAtom and marks DONE', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    upsertConventionAtom.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('CONVENTION_UPSERT', { conventionId: 'c_1', body: 'b' })
    );

    expect(upsertConventionAtom).toHaveBeenCalledWith(
      { conventionId: 'c_1', body: 'b' },
      { admit: expect.any(Function) }
    );
    expect(status).toBe('DONE');
    expect(mockPrismaState.contextOutboxEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'DONE' }),
      })
    );
  });

  it('the KG write asks again under its lock: an upsert of a rule archived since refuses, a revoke of a rule restored since refuses', async () => {
    // The early status read is outside the lock, so
    // an archive (and its REVOKE, drained elsewhere) can land after it. The
    // admit the dispatch hands the KG write is the check that runs in order.
    upsertConventionAtom.mockResolvedValue(undefined);
    const revokeConventionAtomMock = revokeConventionAtom;
    revokeConventionAtomMock.mockResolvedValue(undefined);
    const svc = new ContextOutboxService();

    await svc.dispatch(
      makeRow('CONVENTION_UPSERT', { conventionId: 'c_1', body: 'b' })
    );
    await svc.dispatch(makeRow('CONVENTION_REVOKE', { conventionId: 'c_1' }));
    const upsertAdmit = upsertConventionAtom.mock.calls[0][1].admit;
    const revokeAdmit = revokeConventionAtomMock.mock.calls[0][1].admit;

    const clientWith = (status: string | null) => ({
      convention: {
        findUnique: jest.fn().mockResolvedValue(status ? { status } : null),
      },
    });
    // Archived between the early read and the locked write.
    await expect(upsertAdmit(clientWith('ARCHIVED'))).resolves.toBe(false);
    await expect(upsertAdmit(clientWith('ACTIVE'))).resolves.toBe(true);
    // Restored between the archive and its revoke's turn.
    await expect(revokeAdmit(clientWith('ACTIVE'))).resolves.toBe(false);
    await expect(revokeAdmit(clientWith('ARCHIVED'))).resolves.toBe(true);
    await expect(revokeAdmit(clientWith(null))).resolves.toBe(true);
  });

  it('routes CONVENTION_GRADUATE to kg.graduateConventionAtom and marks DONE', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    graduateConventionAtom.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('CONVENTION_GRADUATE', {
        conventionId: 'c_grad',
        workspaceId: 'ws_1',
      })
    );

    expect(graduateConventionAtom).toHaveBeenCalledWith({
      conventionId: 'c_grad',
      workspaceId: 'ws_1',
    });
    expect(status).toBe('DONE');
  });

  it('routes an old SKILL_REVOKE to the legacy skill sweep for its workspace', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    revokeLegacySkillAtoms.mockResolvedValue(1);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('SKILL_REVOKE', { skillId: 's_1', workspaceId: 'ws_1' })
    );

    expect(revokeLegacySkillAtoms).toHaveBeenCalledWith('ws_1');
    expect(status).toBe('DONE');
  });

  it('marks an old SKILL_UPSERT done without a write', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('SKILL_UPSERT', { skillId: 's_1' })
    );

    expect(revokeLegacySkillAtoms).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('routes FACT_CHUNK_UPSERT to kg.upsertMemoryChunkAtoms', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    upsertMemoryChunkAtoms.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('FACT_CHUNK_UPSERT', {
        workspaceId: 'ws_1',
        scope: STORED_SHARED_SCOPE,
        fileName: 'memory.md',
        content: 'body',
        filePath: 'shared/memory.md',
      })
    );

    expect(upsertMemoryChunkAtoms).toHaveBeenCalledTimes(1);
    expect(status).toBe('DONE');
  });

  it('marks the row PENDING with backoff when the KG call throws', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    upsertConventionAtom.mockRejectedValue(new Error('s3 down'));

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('CONVENTION_UPSERT', { conventionId: 'c_2' })
    );

    expect(status).toBe('PENDING');
    const lastCall =
      mockPrismaState.contextOutboxEvent.update.mock.calls.at(-1)?.[0];
    expect(lastCall.data.status).toBe('PENDING');
    expect(lastCall.data.lastError).toContain('s3 down');
  });

  it('SKIPS a CONVENTION_UPSERT whose row was deleted after enqueue, and marks DONE', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.convention.findUnique.mockResolvedValue(null);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('CONVENTION_UPSERT', { conventionId: 'c_gone', body: 'b' })
    );

    expect(upsertConventionAtom).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('SKIPS a CONVENTION_UPSERT whose row was archived after enqueue', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.convention.findUnique.mockResolvedValue({
      status: 'ARCHIVED',
    });

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('CONVENTION_UPSERT', { conventionId: 'c_archived' })
    );

    expect(upsertConventionAtom).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('applies the same guard to FACT_UPSERT', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.fact.findUnique.mockResolvedValue(null);

    const svc = new ContextOutboxService();
    await svc.dispatch(
      makeRow('FACT_UPSERT', { [STORED_FACT_ID_KEY]: 'm_gone' })
    );

    expect(upsertFactAtom).not.toHaveBeenCalled();
  });

  it('never blocks a REVOKE: the guard is on admission only', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.convention.findUnique.mockResolvedValue(null);
    revokeConventionAtom.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('CONVENTION_REVOKE', { conventionId: 'c_1', workspaceId: 'ws_1' })
    );

    // A revoke for a row that is already gone is exactly the event that must
    // still run: it is what removes the atom.
    expect(revokeConventionAtom).toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('routes STORE_MANIFEST_SPACE (space scope) to kg.spaceScopeToStore and marks DONE', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.contextOutboxEvent.findMany.mockResolvedValue([]); // none newer
    spaceScopeToStore.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('STORE_MANIFEST_SPACE', { spaceId: 'p1' })
    );

    expect(spaceScopeToStore).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      spaceId: 'p1',
    });
    expect(status).toBe('DONE');
  });

  it('parses a null payload.spaceId as workspace scope', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.contextOutboxEvent.findMany.mockResolvedValue([]);
    spaceScopeToStore.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    await svc.dispatch(makeRow('STORE_MANIFEST_SPACE', { spaceId: null }));

    expect(spaceScopeToStore).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      spaceId: null,
    });
  });

  it('coalesces: SKIPS projection when a strictly-newer PENDING row exists for the SAME scope', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    // A newer pending projection for the same scope supersedes this one.
    mockPrismaState.contextOutboxEvent.findMany.mockResolvedValue([
      { payload: { spaceId: 'p1' } },
    ]);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('STORE_MANIFEST_SPACE', { spaceId: 'p1' })
    );

    // Superseded → no object-store work, but the row is still completed (handled).
    expect(spaceScopeToStore).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('does NOT coalesce when the newer PENDING row is a DIFFERENT scope', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.contextOutboxEvent.findMany.mockResolvedValue([
      { payload: { spaceId: 'other' } },
    ]);
    spaceScopeToStore.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('STORE_MANIFEST_SPACE', { spaceId: 'p1' })
    );

    expect(spaceScopeToStore).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      spaceId: 'p1',
    });
    expect(status).toBe('DONE');
  });

  it('only a DUE newer row can supersede: a deferred governance projection never holds a content write back', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.contextOutboxEvent.findMany.mockResolvedValue([]);
    spaceScopeToStore.mockResolvedValue(undefined);

    const svc = new ContextOutboxService();
    await svc.dispatch(makeRow('STORE_MANIFEST_SPACE', { spaceId: 'p1' }));

    const where = mockPrismaState.contextOutboxEvent.findMany.mock.calls[0][0]
      .where as { nextAttemptAt?: { lte?: unknown } };
    expect(where.nextAttemptAt?.lte).toBeInstanceOf(Date);
    expect(spaceScopeToStore).toHaveBeenCalledTimes(1);
  });

  it('retries (PENDING) when the object-store projection throws: PG read is unaffected', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    mockPrismaState.contextOutboxEvent.findMany.mockResolvedValue([]);
    spaceScopeToStore.mockRejectedValue(new Error('s3 unavailable'));

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('STORE_MANIFEST_SPACE', { spaceId: 'p1' })
    );

    expect(status).toBe('PENDING');
    const lastCall =
      mockPrismaState.contextOutboxEvent.update.mock.calls.at(-1)?.[0];
    expect(lastCall.data.status).toBe('PENDING');
    expect(lastCall.data.lastError).toContain('s3 unavailable');
  });

  // ─── The self-correcting loop: supersession propagation dispatch ───

  it('routes ATOM_SUPERSEDE_PROPAGATE to the propagator and marks DONE', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    propagateSupersession.mockResolvedValue(undefined);

    const payload = {
      workspaceId: 'ws_1',
      supersededAtomId: 'conv_loser',
      winnerAtomId: 'conv_winner',
      conflictId: 'cf_1',
    };
    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('ATOM_SUPERSEDE_PROPAGATE', payload)
    );

    expect(propagateSupersession).toHaveBeenCalledWith(payload);
    expect(status).toBe('DONE');
  });

  it('retries (PENDING) when propagation throws: the archive already committed', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    propagateSupersession.mockRejectedValue(
      new Error('injection log unavailable')
    );

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('ATOM_SUPERSEDE_PROPAGATE', {
        workspaceId: 'ws_1',
        supersededAtomId: 'conv_loser',
        winnerAtomId: 'conv_winner',
        conflictId: 'cf_1',
      })
    );

    expect(status).toBe('PENDING');
    const lastCall =
      mockPrismaState.contextOutboxEvent.update.mock.calls.at(-1)?.[0];
    expect(lastCall.data.status).toBe('PENDING');
    expect(lastCall.data.lastError).toContain('injection log unavailable');
  });
  // ── ATOM_EMBED: the write-path embed retry ──

  it('routes ATOM_EMBED to the workspace backfill, SCOPED to the one atom', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('ATOM_EMBED', { atomId: 'ka_conv_c1', spaceId: null })
    );

    expect(backfillWorkspaceProseEmbeddings).toHaveBeenCalledWith(
      'ws_1',
      new Set(['ka_conv_c1'])
    );
    expect(backfillSpaceProseEmbeddings).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('routes a space-scoped ATOM_EMBED to the space backfill', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('ATOM_EMBED', { atomId: 'ka_run_r1', spaceId: 'proj_1' })
    );

    expect(backfillSpaceProseEmbeddings).toHaveBeenCalledWith(
      'ws_1',
      'proj_1',
      new Set(['ka_run_r1'])
    );
    expect(backfillWorkspaceProseEmbeddings).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('marks DONE when the atom needs no vector (embedded: 0)', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    backfillWorkspaceProseEmbeddings.mockResolvedValue({
      examined: 3,
      embedded: 0,
    });

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('ATOM_EMBED', { atomId: 'ka_conv_gone', spaceId: null })
    );

    expect(status).toBe('DONE');
  });

  it('drains an ATOM_EMBED row with no atomId instead of burning the attempt cap', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(makeRow('ATOM_EMBED', {}));

    expect(backfillWorkspaceProseEmbeddings).not.toHaveBeenCalled();
    expect(backfillSpaceProseEmbeddings).not.toHaveBeenCalled();
    expect(status).toBe('DONE');
  });

  it('retries (PENDING) when the repair throws: the atom is still vectorless', async () => {
    mockPrismaState.contextOutboxEvent.update.mockResolvedValue({});
    backfillWorkspaceProseEmbeddings.mockRejectedValue(
      new Error('embeddings still down')
    );

    const svc = new ContextOutboxService();
    const status = await svc.dispatch(
      makeRow('ATOM_EMBED', { atomId: 'ka_conv_c1', spaceId: null })
    );

    expect(status).toBe('PENDING');
  });
});

describe('ContextOutboxService.getStats', () => {
  beforeEach(resetAllMocks);

  it('rolls up groupBy result into a flat object', async () => {
    mockPrismaState.contextOutboxEvent.groupBy.mockResolvedValue([
      { status: 'PENDING', _count: { _all: 3 } },
      { status: 'DONE', _count: { _all: 17 } },
      { status: 'FAILED', _count: { _all: 1 } },
    ] as never);

    const svc = new ContextOutboxService();
    const stats = await svc.getStats('ws_1');
    expect(stats).toEqual({ pending: 3, done: 17, failed: 1 });
  });

  it('returns zeros for missing statuses', async () => {
    mockPrismaState.contextOutboxEvent.groupBy.mockResolvedValue([] as never);

    const svc = new ContextOutboxService();
    const stats = await svc.getStats('ws_1');
    expect(stats).toEqual({ pending: 0, done: 0, failed: 0 });
  });
});
