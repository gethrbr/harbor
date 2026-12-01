// Supersession propagation: unit tests for SupersedePropagatorService.
// The load-bearing invariant is the raw-id → `ka_conv_<id>` bridge (querying the
// injection log with the raw Convention.id silently matches nothing → the whole
// wave's headline metric would read 0). Also covers idempotency, the exact-count /
// capped-stamp split, zero-session and deleted-conflict safety, and the bump gate.

const bump = jest.fn();

// Arrow wrapper keeps the mock reference lazy (evaluated at call-time), matching
// this repo's ts-jest hoisting pattern.
jest.mock('@/services/service-registry', () => ({
  __esModule: true,
  serviceRegistry: {
    getContextVersionService: () => ({ bump: (...a: unknown[]) => bump(...a) }),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const prismaMock = {
  $queryRaw: jest.fn(),
  sessionContextCorrection: { createMany: jest.fn() },
  atomConflict: { updateMany: jest.fn(), findUnique: jest.fn() },
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));

import { Prisma } from '@prisma/client';

import logger from '@/lib/utils/logger';
import {
  SupersedePropagatorService,
  STAMP_CAP,
} from '@/services/supersede-propagator.service';

const warnMock = logger.warn as jest.Mock;

const basePayload = {
  workspaceId: 'ws_1',
  supersededAtomId: 'conv_loser',
  winnerAtomId: 'conv_winner',
  conflictId: 'cf_1',
};

const resetAll = (): void => {
  jest.clearAllMocks();
  prismaMock.$queryRaw.mockReset();
  prismaMock.sessionContextCorrection.createMany.mockReset();
  prismaMock.atomConflict.updateMany.mockReset();
  prismaMock.atomConflict.findUnique.mockReset();
  bump.mockReset();
  bump.mockResolvedValue(1);
  // Default: every enqueued receipt row is newly inserted (first-run shape). The
  // retry test overrides this to { count: 0 } to prove the bump is gated on rows
  // ACTUALLY written this run, not sessions found.
  prismaMock.sessionContextCorrection.createMany.mockImplementation(
    (args: { data: unknown[] }) => Promise.resolve({ count: args.data.length })
  );
  prismaMock.atomConflict.updateMany.mockResolvedValue({ count: 1 });
  // Conflict exists by default; the "conflict gone" test overrides to null.
  prismaMock.atomConflict.findUnique.mockResolvedValue({ id: 'cf_1' });
};

describe('SupersedePropagatorService.propagate', () => {
  beforeEach(resetAll);

  it('bridges the raw Convention.id to the ka_conv_ atom key (the silent-zero guard)', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ sessionId: 's1' }]);

    await new SupersedePropagatorService().propagate(basePayload);

    // Tagged-template call args: [strings, workspaceId, atomKey, STAMP_CAP].
    const firstCallArgs = prismaMock.$queryRaw.mock.calls[0];
    expect(firstCallArgs[1]).toBe('ws_1');
    expect(firstCallArgs[2]).toBe('ka_conv_conv_loser');
    expect(firstCallArgs[2]).not.toBe('conv_loser');
  });

  // A replaced FACT is served as `ka_tmem_<id>`. Bridged
  // as a rule it would match no session, and the propagation would read 0.
  // MUTATION: always bridge through `conventionAtomKey` and it goes red.
  it('bridges a replaced fact to its ka_tmem_ key', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ sessionId: 's1' }]);

    await new SupersedePropagatorService().propagate({
      ...basePayload,
      supersededAtomId: 'tmem_loser',
      supersededEntityType: 'FACT',
    });

    expect(prismaMock.$queryRaw.mock.calls[0][2]).toBe('ka_tmem_tmem_loser');
    // The receipt keeps the raw id; the session reader joins the conflict
    // for the table.
    expect(
      prismaMock.sessionContextCorrection.createMany.mock.calls[0][0].data[0]
        .supersededAtomId
    ).toBe('tmem_loser');
  });

  // Events enqueued before 3c carry no type, and every one was a rule.
  it('reads an event with no type, or an unknown one, as a rule', async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);

    await new SupersedePropagatorService().propagate(basePayload);
    await new SupersedePropagatorService().propagate({
      ...basePayload,
      supersededEntityType: 'SKILL',
    });

    expect(prismaMock.$queryRaw.mock.calls[0][2]).toBe('ka_conv_conv_loser');
    expect(prismaMock.$queryRaw.mock.calls[1][2]).toBe('ka_conv_conv_loser');
  });

  it('stamps each affected session and lands the exact count on the conflict', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([
      { sessionId: 's1' },
      { sessionId: 's2' },
      { sessionId: 's3' },
    ]);

    await new SupersedePropagatorService().propagate(basePayload);

    const createArg =
      prismaMock.sessionContextCorrection.createMany.mock.calls[0][0];
    expect(createArg.data).toHaveLength(3);
    expect(createArg.skipDuplicates).toBe(true); // idempotent under retry
    expect(createArg.data[0]).toEqual({
      workspaceId: 'ws_1',
      sessionId: 's1',
      supersededAtomId: 'conv_loser',
      winnerAtomId: 'conv_winner',
      conflictId: 'cf_1',
    });

    expect(prismaMock.atomConflict.updateMany).toHaveBeenCalledWith({
      where: { id: 'cf_1' },
      data: { affectedSessionCount: 3 },
    });
    // Under the cap → the exact count IS the stamped set; no second COUNT query.
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(bump).toHaveBeenCalledTimes(1);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('stamps only fields the SessionContextCorrection model actually declares', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ sessionId: 's1' }]);

    await new SupersedePropagatorService().propagate(basePayload);

    const declared = new Set(
      Prisma.dmmf.datamodel.models
        .find((m) => m.name === 'SessionContextCorrection')
        ?.fields.map((f) => f.name) ?? []
    );
    expect(declared.size).toBeGreaterThan(0); // the lookup itself must not be vacuous
    const stamped =
      prismaMock.sessionContextCorrection.createMany.mock.calls[0][0].data[0];
    expect(Object.keys(stamped).filter((key) => !declared.has(key))).toEqual(
      []
    );
  });

  it('zero affected sessions → count 0, no stamps, no bump, never fails', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]);

    await new SupersedePropagatorService().propagate(basePayload);

    expect(
      prismaMock.sessionContextCorrection.createMany
    ).not.toHaveBeenCalled();
    expect(prismaMock.atomConflict.updateMany).toHaveBeenCalledWith({
      where: { id: 'cf_1' },
      data: { affectedSessionCount: 0 },
    });
    expect(bump).not.toHaveBeenCalled();
  });

  it('at the cap: pays an exact COUNT(DISTINCT), warns, stamps only CAP rows', async () => {
    const capped = Array.from({ length: STAMP_CAP }, (_, i) => ({
      sessionId: `s${i}`,
    }));
    prismaMock.$queryRaw
      .mockResolvedValueOnce(capped) // distinct-session page (== CAP)
      .mockResolvedValueOnce([{ count: 4200 }]); // exact COUNT(DISTINCT)

    await new SupersedePropagatorService().propagate(basePayload);

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    expect(warnMock).toHaveBeenCalledTimes(1);
    // Honest headline count (> stamped rows), not the capped length.
    expect(prismaMock.atomConflict.updateMany).toHaveBeenCalledWith({
      where: { id: 'cf_1' },
      data: { affectedSessionCount: 4200 },
    });
    const createArg =
      prismaMock.sessionContextCorrection.createMany.mock.calls[0][0];
    expect(createArg.data).toHaveLength(STAMP_CAP);
  });

  it('a conflict gone at drain → early return before any reverse-lookup or stamp', async () => {
    // Cascade-deleted (e.g. workspace removed) between enqueue and drain: without
    // the existence check, createMany would FK-violate on conflictId and the event
    // would retry to MAX_ATTEMPTS then dead-letter. Guard treats it as already-done.
    prismaMock.atomConflict.findUnique.mockResolvedValueOnce(null);

    await expect(
      new SupersedePropagatorService().propagate(basePayload)
    ).resolves.toBeUndefined();

    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(
      prismaMock.sessionContextCorrection.createMany
    ).not.toHaveBeenCalled();
    expect(prismaMock.atomConflict.updateMany).not.toHaveBeenCalled();
    expect(bump).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledTimes(1);
  });

  it('a conflict deleted AFTER the existence check (updateMany count 0) is still a no-op', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ sessionId: 's1' }]);
    prismaMock.atomConflict.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      new SupersedePropagatorService().propagate(basePayload)
    ).resolves.toBeUndefined();
  });

  it('a retry stamping 0 new receipts does NOT re-bump contextVersion', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ sessionId: 's1' }]);
    // skipDuplicates → 0 rows inserted on a re-drain of the same event.
    prismaMock.sessionContextCorrection.createMany.mockResolvedValueOnce({
      count: 0,
    });

    await new SupersedePropagatorService().propagate(basePayload);

    // The count still lands (deterministic SET, retry-stable)…
    expect(prismaMock.atomConflict.updateMany).toHaveBeenCalledWith({
      where: { id: 'cf_1' },
      data: { affectedSessionCount: 1 },
    });
    // …but no pointless refetch for zero new receipts.
    expect(bump).not.toHaveBeenCalled();
  });

  it('tolerates a missing winnerAtomId (pure-revoke shape) → null on the receipt', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ sessionId: 's1' }]);

    await new SupersedePropagatorService().propagate({
      workspaceId: 'ws_1',
      supersededAtomId: 'conv_loser',
      conflictId: 'cf_1',
    });

    const createArg =
      prismaMock.sessionContextCorrection.createMany.mock.calls[0][0];
    expect(createArg.data[0].winnerAtomId).toBeNull();
  });

  it('throws on a malformed payload (surfaced via retry/FAIL, never a silent no-op)', async () => {
    await expect(
      new SupersedePropagatorService().propagate({ workspaceId: 'ws_1' })
    ).rejects.toThrow(/malformed payload/);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});
