const serveTrackingFindUniqueMock = jest.fn();
const serveTrackingUpdateManyMock = jest.fn();
const conventionFindManyMock = jest.fn();
const factFindManyMock = jest.fn();
const guardrailFindManyMock = jest.fn();
const spaceFindManyMock = jest.fn();
const settingsFindUniqueMock = jest.fn();
const userFindUniqueMock = jest.fn();
const repoBindingFindManyMock = jest.fn();
const atomRetirementUpsertMock = jest.fn();
const atomRetirementEventCreateMock = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    serveTracking: {
      findUnique: serveTrackingFindUniqueMock,
      updateMany: serveTrackingUpdateManyMock,
    },
    convention: { findMany: conventionFindManyMock },
    fact: { findMany: factFindManyMock },
    guardrail: { findMany: guardrailFindManyMock },
    space: { findMany: spaceFindManyMock },
    repoBinding: { findMany: repoBindingFindManyMock },
    workspaceAgentSettings: { findUnique: settingsFindUniqueMock },
    user: { findUnique: userFindUniqueMock },
    atomRetirement: { upsert: atomRetirementUpsertMock },
    atomRetirementEvent: { create: atomRetirementEventCreateMock },
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const archiveConventionMock = jest.fn();
const archiveMemoryMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getConventionService: () => ({
      archiveIfStillUnused: archiveConventionMock,
    }),
    getFactService: () => ({ archiveIfStillUnused: archiveMemoryMock }),
  },
}));

import {
  UnusedRuleRetirementService,
  isEligibilitySpike,
  sweepCap,
  unusedEvidenceSentence,
} from '@/services/unused-rule-retirement.service';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-09-20T05:10:00.000Z');
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * DAY);
const WS = 'ws_sweep';

/** A ledger that comfortably covers 90 days and ran this morning. */
const GOOD_TRACKING = {
  trackingSince: daysAgo(200),
  coveredThrough: daysAgo(1),
  lastSweepEligible: null as number | null,
};

/** `n` ACTIVE conventions, none of them served, all old enough to judge. */
const silentConventions = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `conv_${i}`,
    body: `Rule number ${i}`,
    status: 'ACTIVE',
    alwaysInject: false,
    autoProvisional: false,
    expiresAt: null,
    // Staggered so the silent-longest-first order is observable.
    createdAt: daysAgo(300 + i),
    lastServedAt: null,
    lastReviewedAt: null,
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    spaceIds: [],
    // The CAPTURE kind. Item 6's exemption reads this, not the table.
    kind: 'CONVENTION',
  }));

let service: UnusedRuleRetirementService;

beforeEach(() => {
  jest.clearAllMocks();
  serveTrackingFindUniqueMock.mockResolvedValue(GOOD_TRACKING);
  serveTrackingUpdateManyMock.mockResolvedValue({ count: 1 });
  conventionFindManyMock.mockResolvedValue([]);
  factFindManyMock.mockResolvedValue([]);
  guardrailFindManyMock.mockResolvedValue([]);
  spaceFindManyMock.mockResolvedValue([]);
  // No repo binding by default: `harbor sync` is not distributing anything, so
  // the file-distribution exemption is off unless a test switches it on.
  repoBindingFindManyMock.mockResolvedValue([]);
  settingsFindUniqueMock.mockResolvedValue({
    unusedRuleRetireSetById: 'usr_dana',
    unusedRuleRetireSetAt: new Date('2026-09-14T00:00:00.000Z'),
    // Item 6. Empty is the default and the pre-Phase-4 behaviour; the cases
    // that exercise the exemption set it themselves.
    unusedRuleRetireExemptKinds: [],
  });
  userFindUniqueMock.mockResolvedValue({ name: 'Dana', email: 'd@x.co' });
  atomRetirementUpsertMock.mockResolvedValue({});
  atomRetirementEventCreateMock.mockResolvedValue({});
  archiveConventionMock.mockResolvedValue({ id: 'archived' });
  archiveMemoryMock.mockResolvedValue({ id: 'archived' });
  service = new UnusedRuleRetirementService();
});

describe('sweepCap, the per-run bound', () => {
  it('is a floor of 50 for a small corpus', () => {
    expect(sweepCap(0)).toBe(50);
    expect(sweepCap(324)).toBe(50);
  });

  it('grows with the corpus once 10% passes the floor', () => {
    expect(sweepCap(501)).toBe(51);
    expect(sweepCap(3000)).toBe(300);
  });
});

describe('isEligibilitySpike, the circuit breaker', () => {
  it('has no opinion without a baseline, so a first run is never held', () => {
    expect(isEligibilitySpike(400, null)).toBe(false);
  });

  it('needs BOTH the ratio and the absolute delta', () => {
    // 10x, but seven rules. Noise in a small workspace.
    expect(isEligibilitySpike(7, 0)).toBe(false);
    // 80 more rules, but only 1.6x. An ordinary week in a big one.
    expect(isEligibilitySpike(210, 130)).toBe(false);
    // Both: 4x and 90 more.
    expect(isEligibilitySpike(120, 30)).toBe(true);
  });

  it('catches a jump from zero to many', () => {
    expect(isEligibilitySpike(40, 0)).toBe(true);
    expect(isEligibilitySpike(20, 0)).toBe(false);
  });
});

describe('sweepWorkspace: the outcomes that retire nothing', () => {
  it('not-measured: the record cannot answer, and NO baseline is written', async () => {
    serveTrackingFindUniqueMock.mockResolvedValue({
      trackingSince: daysAgo(30),
      coveredThrough: daysAgo(1),
      lastSweepEligible: null,
    });
    conventionFindManyMock.mockResolvedValue(silentConventions(5));

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.outcome).toBe('not-measured');
    expect(result.retired).toBe(0);
    expect(serveTrackingUpdateManyMock).not.toHaveBeenCalled();
    expect(archiveConventionMock).not.toHaveBeenCalled();
  });

  it('nothing-eligible: a clean corpus still records its baseline', async () => {
    conventionFindManyMock.mockResolvedValue([]);

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.outcome).toBe('nothing-eligible');
    expect(serveTrackingUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { lastSweepAt: NOW, lastSweepEligible: 0 },
      })
    );
  });

  it('spike-hold: retires NOTHING, and still moves the baseline', async () => {
    serveTrackingFindUniqueMock.mockResolvedValue({
      ...GOOD_TRACKING,
      lastSweepEligible: 10,
    });
    conventionFindManyMock.mockResolvedValue(silentConventions(60));

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.outcome).toBe('spike-hold');
    expect(result.eligible).toBe(60);
    expect(result.previousEligible).toBe(10);
    expect(archiveConventionMock).not.toHaveBeenCalled();
    expect(serveTrackingUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { lastSweepAt: NOW, lastSweepEligible: 60 },
      })
    );
  });
});

describe('sweepWorkspace: the run that retires', () => {
  it('archives the eligible rules and reports them', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(3));

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.outcome).toBe('retired');
    expect(result.retired).toBe(3);
    expect(result.held).toBe(0);
    expect(archiveConventionMock).toHaveBeenCalledTimes(3);
  });

  it('re-reads the exempt list at write time and hands it to the guard', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(1));
    // The plan's read sees nothing exempt; the write phase's read sees GOTCHA,
    // which is the person ticking the box while the run is in flight.
    settingsFindUniqueMock
      .mockResolvedValueOnce({
        unusedRuleRetireSetById: 'usr_dana',
        unusedRuleRetireSetAt: NOW,
        unusedRuleRetireExemptKinds: [],
      })
      .mockResolvedValueOnce({
        unusedRuleRetireSetById: 'usr_dana',
        unusedRuleRetireSetAt: NOW,
      })
      .mockResolvedValueOnce({ unusedRuleRetireExemptKinds: ['GOTCHA'] });

    await service.sweepWorkspace(WS, 90, { now: NOW });

    const [, , , , exemptKinds] = archiveConventionMock.mock.calls[0];
    expect(exemptKinds).toEqual(['GOTCHA']);
  });

  it('never calls the memory archive at all when FACT is exempt', async () => {
    conventionFindManyMock.mockResolvedValue([]);
    factFindManyMock.mockResolvedValue([
      {
        id: 'mem_1',
        name: 'The release window',
        status: 'ACTIVE',
        expiresAt: null,
        createdAt: daysAgo(300),
        lastServedAt: null,
        lastReviewedAt: null,
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
    ]);
    // Eligible on the plan's read, exempt by the time the write runs.
    settingsFindUniqueMock
      .mockResolvedValueOnce({
        unusedRuleRetireSetById: null,
        unusedRuleRetireSetAt: null,
        unusedRuleRetireExemptKinds: [],
      })
      .mockResolvedValueOnce({
        unusedRuleRetireSetById: null,
        unusedRuleRetireSetAt: null,
      })
      .mockResolvedValueOnce({
        unusedRuleRetireExemptKinds: ['FACT'],
      });

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(archiveMemoryMock).not.toHaveBeenCalled();
    // HELD, not retired: the row never left recall, so it must not reach the
    // notifier either.
    expect(result.retired).toBe(0);
    expect(result.held).toBe(1);
    expect(result.retiredRows).toEqual([]);
  });

  it('passes the CUTOFF to the conditional archive, not `now`', async () => {
    // The guard asks "has anything happened since `now - days`". Handing it
    // `now` would archive a rule served an hour ago.
    conventionFindManyMock.mockResolvedValue(silentConventions(1));

    await service.sweepWorkspace(WS, 90, { now: NOW });

    const [, , cutoff, now] = archiveConventionMock.mock.calls[0];
    expect((cutoff as Date).toISOString()).toBe(daysAgo(90).toISOString());
    expect((now as Date).toISOString()).toBe(NOW.toISOString());
  });

  it('caps the run, silent-longest first', async () => {
    // 60 eligible in a 60-rule corpus: the cap is the floor of 50, so ten rules
    // survive this Sunday and go next Sunday.
    conventionFindManyMock.mockResolvedValue(silentConventions(60));

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.eligible).toBe(60);
    expect(result.cap).toBe(50);
    expect(result.attempted).toBe(50);
    expect(result.retired).toBe(50);
    expect(archiveConventionMock).toHaveBeenCalledTimes(50);
    // `conv_59` was created 359 days ago, the longest silence in the set, so it
    // must be in the batch; `conv_0` at 300 days is the one left behind.
    const archivedIds = archiveConventionMock.mock.calls.map((c) => c[0]);
    expect(archivedIds).toContain('conv_59');
    expect(archivedIds).not.toContain('conv_0');
  });

  it('counts a row the conditional archive refused as held, not as retired', async () => {
    // Somebody pressed Restore between the plan and the write, so the guard
    // refuses the archive and the row counts as held.
    conventionFindManyMock.mockResolvedValue(silentConventions(3));
    archiveConventionMock
      .mockResolvedValueOnce({ id: 'a' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'c' });

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(2);
    expect(result.held).toBe(1);
    // And no receipt for the rule that stayed: a receipt saying "retired" on a
    // live rule is worse than no receipt at all.
    expect(atomRetirementUpsertMock).toHaveBeenCalledTimes(2);
  });

  it('isolates a throwing archive so the rest of the batch still runs', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(3));
    archiveConventionMock
      .mockResolvedValueOnce({ id: 'a' })
      .mockRejectedValueOnce(new Error('pg went away'))
      .mockResolvedValueOnce({ id: 'c' });

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(2);
    expect(result.failed).toBe(1);
  });

  describe('the file-distribution exemption', () => {
    /** One silent memory, old enough to judge, never served. */
    const silentMemory = (over: Record<string, unknown> = {}) => [
      {
        id: 'mem_1',
        name: 'The release window',
        status: 'ACTIVE',
        expiresAt: null,
        createdAt: daysAgo(300),
        lastServedAt: null,
        lastReviewedAt: null,
        scopeLevel: 'WORKSPACE',
        spaceId: null,
        ...over,
      },
    ];

    it('a memory harbor sync writes to disk is exempt, not retired', async () => {
      // The whole finding: `getContextBundle` hands this memory to every bound
      // repo and the CLI writes it to the agent's memory directory, where it is
      // read with no recall and therefore no ledger row. Retiring it would also
      // DELETE the file from every machine on the next sync.
      factFindManyMock.mockResolvedValue(silentMemory());
      repoBindingFindManyMock.mockResolvedValue([{ spaceId: null }]);

      const result = await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(result.retired).toBe(0);
      expect(result.exemptByReason['file-distributed']).toBe(1);
      expect(archiveMemoryMock).not.toHaveBeenCalled();
    });

    it('…and the SAME memory is retired when nothing is syncing it', async () => {
      // The falsifier for the case above: without this, that test would also
      // pass against a predicate that simply exempts every fact.
      factFindManyMock.mockResolvedValue(silentMemory());
      repoBindingFindManyMock.mockResolvedValue([]);

      const result = await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(result.retired).toBe(1);
      expect(result.exemptByReason['file-distributed']).toBe(0);
    });

    it('a sync-disabled binding is not a distribution channel', async () => {
      // `syncEnabled: false` is in the WHERE, so someone with manage rights who switched the
      // channel off gets their memories swept normally again.
      factFindManyMock.mockResolvedValue(silentMemory());
      repoBindingFindManyMock.mockResolvedValue([]);

      await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(repoBindingFindManyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workspaceId: WS, syncEnabled: true },
        })
      );
    });

    it('a PROJECT memory travels only to bindings on its OWN Space', async () => {
      factFindManyMock.mockResolvedValue(
        silentMemory({ scopeLevel: 'PROJECT', spaceId: 'space_a' })
      );
      spaceFindManyMock.mockResolvedValue([
        { id: 'space_a', lastRecallAt: daysAgo(1) },
      ]);
      repoBindingFindManyMock.mockResolvedValue([{ spaceId: 'space_b' }]);

      const result = await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(result.exemptByReason['file-distributed']).toBe(0);
      expect(result.retired).toBe(1);
    });

    it('…and IS exempt once a binding names that Space', async () => {
      factFindManyMock.mockResolvedValue(
        silentMemory({ scopeLevel: 'PROJECT', spaceId: 'space_a' })
      );
      spaceFindManyMock.mockResolvedValue([
        { id: 'space_a', lastRecallAt: daysAgo(1) },
      ]);
      repoBindingFindManyMock.mockResolvedValue([{ spaceId: 'space_a' }]);

      const result = await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(result.exemptByReason['file-distributed']).toBe(1);
      expect(result.retired).toBe(0);
    });

    it('a WORKSPACE memory carrying a stale spaceId is still exempt', async () => {
      // The bundle's filter keys on `scopeLevel`, so it ships this row to every
      // binding. A `spaceId`-based test here would call it undistributed and
      // hand a live memory to the sweep, which is the dangerous direction.
      factFindManyMock.mockResolvedValue(
        silentMemory({ scopeLevel: 'WORKSPACE', spaceId: 'space_stale' })
      );
      repoBindingFindManyMock.mockResolvedValue([{ spaceId: 'space_b' }]);

      const result = await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(result.exemptByReason['file-distributed']).toBe(1);
      expect(result.retired).toBe(0);
    });

    it('conventions are never file-distributed, so a binding does not shield them', async () => {
      // The sync bundle carries skills, memories and documents. Not conventions.
      conventionFindManyMock.mockResolvedValue(silentConventions(3));
      repoBindingFindManyMock.mockResolvedValue([{ spaceId: null }]);

      const result = await service.sweepWorkspace(WS, 90, { now: NOW });

      expect(result.exemptByReason['file-distributed']).toBe(0);
      expect(result.retired).toBe(3);
    });
  });

  it('routes a fact to the fact writer', async () => {
    conventionFindManyMock.mockResolvedValue([]);
    factFindManyMock.mockResolvedValue([
      {
        id: 'mem_1',
        name: 'The release window',
        status: 'ACTIVE',
        expiresAt: null,
        createdAt: daysAgo(300),
        lastServedAt: null,
        lastReviewedAt: null,
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
    ]);

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(1);
    expect(archiveMemoryMock).toHaveBeenCalledWith(
      'mem_1',
      WS,
      expect.any(Date),
      expect.any(Date)
    );
    expect(archiveConventionMock).not.toHaveBeenCalled();
  });
});

describe('sweepWorkspace: the kinds the settings exempt', () => {
  const gotcha = () => [
    { ...silentConventions(1)[0], kind: 'GOTCHA' as const },
  ];

  it('does not retire a kind on the exempt list', async () => {
    conventionFindManyMock.mockResolvedValue(gotcha());
    settingsFindUniqueMock.mockResolvedValue({
      unusedRuleRetireSetById: 'usr_dana',
      unusedRuleRetireSetAt: new Date('2026-09-14T00:00:00.000Z'),
      unusedRuleRetireExemptKinds: ['GOTCHA'],
    });

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(0);
    expect(result.exemptByReason['kind-exempt']).toBe(1);
    expect(archiveConventionMock).not.toHaveBeenCalled();
  });

  it('…and retires the SAME rule when nothing is exempt', async () => {
    // The falsifier. Without it the case above also passes against a sweep
    // that has stopped archiving anything.
    conventionFindManyMock.mockResolvedValue(gotcha());

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(1);
    expect(result.exemptByReason['kind-exempt']).toBe(0);
  });

  it('leaves the kinds nobody ticked alone', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(1));
    settingsFindUniqueMock.mockResolvedValue({
      unusedRuleRetireSetById: 'usr_dana',
      unusedRuleRetireSetAt: new Date('2026-09-14T00:00:00.000Z'),
      unusedRuleRetireExemptKinds: ['GOTCHA'],
    });

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(1);
  });

  it('treats a missing settings row as exempting nothing', async () => {
    conventionFindManyMock.mockResolvedValue(gotcha());
    settingsFindUniqueMock.mockResolvedValue(null);

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(1);
  });
});

describe('sweepWorkspace: Keep, and what it is worth', () => {
  /** The same silent rule, differing only in whether somebody pressed Keep. */
  const silentConvention = (over: Record<string, unknown> = {}) => [
    { ...silentConventions(1)[0], ...over },
  ];

  it('a rule somebody kept yesterday is not retired', async () => {
    conventionFindManyMock.mockResolvedValue(
      silentConvention({ lastReviewedAt: daysAgo(1) })
    );

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(0);
    expect(result.eligible).toBe(0);
    expect(archiveConventionMock).not.toHaveBeenCalled();
  });

  it('…and the SAME rule is retired when nobody kept it', async () => {
    // The falsifier for the case above. Without it, that test also passes
    // against a sweep that retires nothing at all.
    conventionFindManyMock.mockResolvedValue(
      silentConvention({ lastReviewedAt: null })
    );

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(1);
  });

  it('a keep older than the window stops counting', async () => {
    conventionFindManyMock.mockResolvedValue(
      silentConvention({ lastReviewedAt: daysAgo(200) })
    );

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(1);
  });

  // The boundary, from the safe side. A rule kept exactly at the edge is the
  // one a reader would most like us not to have rounded against them.
  it('a keep just inside the window still holds', async () => {
    conventionFindManyMock.mockResolvedValue(
      silentConvention({ lastReviewedAt: daysAgo(89) })
    );

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(0);
  });
});

describe('sweepWorkspace: the dry run writes nothing at all', () => {
  it('archives nothing, writes no receipt, and does NOT move the baseline', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(5));

    const result = await service.sweepWorkspace(WS, 90, {
      now: NOW,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    // It still REPORTS what it would have done. A rehearsal that reports
    // nothing cannot be checked against the real run.
    expect(result.eligible).toBe(5);
    expect(result.attempted).toBe(5);
    expect(result.retired).toBe(0);

    expect(archiveConventionMock).not.toHaveBeenCalled();
    expect(atomRetirementUpsertMock).not.toHaveBeenCalled();
    // The one that would do damage a week later, not today.
    expect(serveTrackingUpdateManyMock).not.toHaveBeenCalled();
  });
});

describe('sweepWorkspace: the receipt', () => {
  const receiptData = (): Record<string, unknown> =>
    (
      atomRetirementUpsertMock.mock.calls[0][0] as {
        create: Record<string, unknown>;
      }
    ).create;

  it('carries the cause, the outcome and its own signal kind', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(1));

    await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(receiptData()).toMatchObject({
      atomId: 'ka_conv_conv_0',
      conventionId: 'conv_0',
      factId: null,
      outcome: 'retired',
      cause: 'unused',
      signalKind: 'usage_window',
      signalRef: null,
    });
  });

  it('leaves citationCount NULL: nothing here measured citations', async () => {
    // The falsifier, and `?? 0` anywhere near it is the NULL bug: a lie
    // wearing a number.
    conventionFindManyMock.mockResolvedValue(silentConventions(1));

    await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(receiptData().citationCount).toBeNull();
  });

  it('appends the history row beside the projection', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(1));

    await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(atomRetirementEventCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ cause: 'unused', outcome: 'retired' }),
      })
    );
  });

  it('a receipt failure does not un-archive the row or stop the run', async () => {
    conventionFindManyMock.mockResolvedValue(silentConventions(2));
    atomRetirementUpsertMock.mockRejectedValue(new Error('unique violation'));

    const result = await service.sweepWorkspace(WS, 90, { now: NOW });

    expect(result.retired).toBe(2);
    expect(result.failed).toBe(0);
  });
});

describe('unusedEvidenceSentence: what a person reads on the archived row', () => {
  const policy = { name: 'Dana', setAt: new Date('2026-09-14T00:00:00.000Z') };

  it('names the last serve, the window, the setting and its author', () => {
    const sentence = unusedEvidenceSentence({
      days: 90,
      lastServedAt: new Date('2026-06-02T09:00:00.000Z'),
      trackingSince: daysAgo(200),
      policy,
    });

    expect(sentence).toBe(
      'No agent received this rule in 90 days (last sent 2026-06-02). ' +
        'Retired by the workspace setting "After 90 days", set by Dana on 2026-09-14.'
    );
  });

  it('bounds "never" by the record, because an unbounded "never" is a lie', () => {
    // The whole reason a NULL `lastServedAt` is readable at all is that the
    // window vouches for the period. A sentence that says "never sent" without
    // saying since when is the empty-collection bug in prose.
    const sentence = unusedEvidenceSentence({
      days: 90,
      lastServedAt: null,
      trackingSince: new Date('2026-08-10T00:00:00.000Z'),
      policy,
    });

    expect(sentence).toContain(
      'No agent has ever received this rule since the serve record began on 2026-08-10'
    );
    expect(sentence).toContain('more than 90 days');
  });

  it('drops the attribution rather than inventing one when the author is gone', () => {
    const sentence = unusedEvidenceSentence({
      days: 180,
      lastServedAt: new Date('2026-01-02T00:00:00.000Z'),
      trackingSince: daysAgo(400),
      policy: { name: null, setAt: null },
    });

    expect(sentence).toBe(
      'No agent received this rule in 180 days (last sent 2026-01-02). ' +
        'Retired by the workspace setting "After 180 days".'
    );
  });
});
