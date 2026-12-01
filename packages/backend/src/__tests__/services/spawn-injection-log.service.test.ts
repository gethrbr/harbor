import { getInjectionLogStats } from '@/services/spawn-injection-log.service';

// Aggregator powering the Injection
// stage of the layer-overview hero. Covers the four reader contracts: empty
// workspace shape, mixed-outcome counting, OK-only avg, coverage percent.

interface FakeAggregatePrisma {
  spawnInjectionLog: {
    groupBy: jest.Mock;
    aggregate: jest.Mock;
  };
}

const makeAggregatePrisma = (): FakeAggregatePrisma => ({
  spawnInjectionLog: {
    groupBy: jest.fn(),
    aggregate: jest.fn(),
  },
});

describe('getInjectionLogStats', () => {
  it('returns a zeroed shape when no rows exist in the window', async () => {
    const prisma = makeAggregatePrisma();
    prisma.spawnInjectionLog.groupBy.mockResolvedValue([]);
    prisma.spawnInjectionLog.aggregate.mockResolvedValue({
      _avg: { atomCount: null },
    });

    const stats = await getInjectionLogStats(
      prisma as unknown as Parameters<typeof getInjectionLogStats>[0],
      'ws_1'
    );

    expect(stats).toEqual({
      window: '7d',
      sessions: 0,
      atomsPerSessionAvg: 0,
      emptyInjections: 0,
      coveragePct: 0,
      byOutcome: {
        OK: 0,
        EMPTY: 0,
        DEGRADED_NO_BINDING: 0,
        DEGRADED_KG_FAIL: 0,
        OFFLINE: 0,
      },
    });
  });

  it('counts by outcome, computes coverage from OK / total, rounds avg to 1dp', async () => {
    const prisma = makeAggregatePrisma();
    prisma.spawnInjectionLog.groupBy.mockResolvedValue([
      { outcome: 'OK', _count: 8 },
      { outcome: 'EMPTY', _count: 1 },
      { outcome: 'DEGRADED_NO_BINDING', _count: 1 },
    ]);
    prisma.spawnInjectionLog.aggregate.mockResolvedValue({
      _avg: { atomCount: 11.27 },
    });

    const stats = await getInjectionLogStats(
      prisma as unknown as Parameters<typeof getInjectionLogStats>[0],
      'ws_1'
    );

    expect(stats.sessions).toBe(10);
    expect(stats.byOutcome.OK).toBe(8);
    expect(stats.byOutcome.EMPTY).toBe(1);
    expect(stats.byOutcome.DEGRADED_NO_BINDING).toBe(1);
    expect(stats.byOutcome.DEGRADED_KG_FAIL).toBe(0);
    expect(stats.coveragePct).toBe(80); // 8/10
    expect(stats.emptyInjections).toBe(1);
    expect(stats.atomsPerSessionAvg).toBe(11.3); // rounded
  });

  it('accepts a 30d window override and forwards it to the row filter', async () => {
    const prisma = makeAggregatePrisma();
    prisma.spawnInjectionLog.groupBy.mockResolvedValue([]);
    prisma.spawnInjectionLog.aggregate.mockResolvedValue({
      _avg: { atomCount: null },
    });

    const stats = await getInjectionLogStats(
      prisma as unknown as Parameters<typeof getInjectionLogStats>[0],
      'ws_1',
      '30d'
    );

    expect(stats.window).toBe('30d');
    const groupByCall = prisma.spawnInjectionLog.groupBy.mock.calls[0][0];
    const aggregateCall = prisma.spawnInjectionLog.aggregate.mock.calls[0][0];
    expect(groupByCall.where.workspaceId).toBe('ws_1');
    expect(groupByCall.where.occurredAt.gte).toBeInstanceOf(Date);
    expect(aggregateCall.where.outcome).toBe('OK');

    // 30d → ~30 days back from now, with a small tolerance for runtime drift.
    const cutoff: Date = groupByCall.where.occurredAt.gte;
    const ageMs = Date.now() - cutoff.getTime();
    const days = ageMs / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
  });

  it('returns 100% coverage when every row is OK', async () => {
    const prisma = makeAggregatePrisma();
    prisma.spawnInjectionLog.groupBy.mockResolvedValue([
      { outcome: 'OK', _count: 5 },
    ]);
    prisma.spawnInjectionLog.aggregate.mockResolvedValue({
      _avg: { atomCount: 8 },
    });

    const stats = await getInjectionLogStats(
      prisma as unknown as Parameters<typeof getInjectionLogStats>[0],
      'ws_1'
    );

    expect(stats.coveragePct).toBe(100);
    expect(stats.atomsPerSessionAvg).toBe(8);
  });
});
