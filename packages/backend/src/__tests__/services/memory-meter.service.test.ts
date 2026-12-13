/**
 * The memory meter: rules repeated for you, mistakes blocked and corrections
 * learned, over 7 and 30 days, each from a record Harbor already keeps.
 */
import type { PrismaClient } from '@prisma/client';

import type { ImpactAtom, ImpactServe } from '@/services/impact-compute';
import { loadImpactDeliveries } from '@/services/impact.service';
import {
  countLearned,
  countStops,
  effectiveModeIn,
  getMemoryMeter,
} from '@/services/memory-meter.service';

jest.mock('@/services/impact.service', () => ({
  loadImpactDeliveries: jest.fn(),
}));

const NOW = new Date('2026-12-11T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY);

const atom = (id: string, over: Partial<ImpactAtom> = {}): ImpactAtom => ({
  atomId: `ka_conv_${id}`,
  entityId: id,
  kind: 'CONVENTION',
  label: `Rule ${id}`,
  createdAt: daysAgo(90),
  createdById: 'u1',
  origin: 'CORRECTION',
  alwaysOn: false,
  ...over,
});

const serve = (
  sessionId: string,
  atomIds: string[],
  at: Date
): ImpactServe => ({
  sessionId,
  userId: 'u1',
  atomIds,
  occurredAt: at,
});

interface CountArgs {
  where: Record<string, unknown>;
}

function fakeDb(counts: {
  fires?: (args: CountArgs) => number;
  chunks?: (args: CountArgs) => number;
  preferences?: (args: CountArgs) => number;
}) {
  return {
    guardrailFire: {
      count: jest.fn((args: CountArgs) =>
        Promise.resolve(counts.fires?.(args) ?? 0)
      ),
    },
    stagedMemoryChunk: {
      count: jest.fn((args: CountArgs) =>
        Promise.resolve(counts.chunks?.(args) ?? 0)
      ),
    },
    personalPreference: {
      count: jest.fn((args: CountArgs) =>
        Promise.resolve(counts.preferences?.(args) ?? 0)
      ),
    },
  };
}

const asPrisma = (db: ReturnType<typeof fakeDb>): PrismaClient =>
  db as unknown as PrismaClient;

/** The mode a fake fire count was asked about, read back from its where. */
function askedMode(args: CountArgs): string {
  const and = args.where.AND as Array<{ OR?: Array<Record<string, unknown>> }>;
  const modeArm = and[1]?.OR?.[1] as { localMode: { in: string[] } };
  return modeArm.localMode.in[0] ?? '';
}

const loadMock = loadImpactDeliveries as jest.MockedFunction<
  typeof loadImpactDeliveries
>;

function loaded(serves: ImpactServe[], list: ImpactAtom[]) {
  return {
    serves,
    atoms: new Map(list.map((a) => [a.atomId, a])),
    vendorBySession: new Map(),
    oldestServedAt: serves[0]?.occurredAt ?? null,
    truncated: false,
  };
}

beforeEach(() => {
  loadMock.mockReset();
});

describe('effectiveModeIn', () => {
  it('reads the machine mode when one was set, else the synced mode', () => {
    expect(effectiveModeIn(['BLOCK'])).toEqual({
      OR: [
        { localMode: null, mode: { in: ['BLOCK'] } },
        { localMode: { in: ['BLOCK'] } },
      ],
    });
  });
});

describe('countStops', () => {
  it('counts Block as denied and Hold as asked, leaving out allow-once and unreadable Spaces', async () => {
    const db = fakeDb({
      fires: (args) => (askedMode(args) === 'BLOCK' ? 3 : 2),
    });
    const since = daysAgo(7);
    const result = await countStops(asPrisma(db), 'w1', ['sp1'], since, NOW);

    expect(result).toEqual({ denied: 3, asked: 2 });
    expect(db.guardrailFire.count).toHaveBeenCalledTimes(2);
    const where = db.guardrailFire.count.mock.calls[0]?.[0].where;
    expect(where).toMatchObject({
      workspaceId: 'w1',
      firedAt: { gte: since, lte: NOW },
      exceptionReason: null,
      via: { not: 'leak' },
    });
    expect((where?.AND as unknown[])[0]).toEqual({
      OR: [{ spaceId: null }, { spaceId: { in: ['sp1'] } }],
    });
  });
});

describe('countLearned', () => {
  it("counts the viewer's own captures, not undone, and their preferences", async () => {
    const db = fakeDb({ chunks: () => 4, preferences: () => 1 });
    const since = daysAgo(30);
    const result = await countLearned(asPrisma(db), 'w1', 'u1', since, NOW);

    expect(result).toEqual({ captures: 4, preferences: 1 });
    expect(db.stagedMemoryChunk.count).toHaveBeenCalledWith({
      where: {
        workspaceId: 'w1',
        userId: 'u1',
        createdAt: { gte: since, lte: NOW },
        OR: [
          { discardMode: null },
          { discardMode: { notIn: ['user', 'revoked'] } },
        ],
      },
    });
    expect(db.personalPreference.count).toHaveBeenCalledWith({
      where: {
        workspaceId: 'w1',
        userId: 'u1',
        createdAt: { gte: since, lte: NOW },
      },
    });
  });
});

describe('getMemoryMeter', () => {
  it('counts a rule reaching a later session as repeated, per window', async () => {
    const a = atom('a');
    loadMock.mockResolvedValue(
      loaded(
        [
          serve('s1', [a.atomId], daysAgo(40)),
          serve('s2', [a.atomId], daysAgo(20)),
          serve('s3', [a.atomId], daysAgo(2)),
          // The same session again is not a repeat.
          serve('s3', [a.atomId], daysAgo(1)),
        ],
        [a]
      )
    );
    const db = fakeDb({});
    const meter = await getMemoryMeter(asPrisma(db), 'w1', {
      userId: 'u1',
      readableSpaceIds: [],
      now: NOW,
    });

    expect(meter.windows.map((w) => [w.days, w.rulesRepeated])).toEqual([
      [7, 1],
      [30, 2],
    ]);
    expect(meter.trackingSince).toBe(daysAgo(40).toISOString());
    expect(meter.asOf).toBe(NOW.toISOString());
  });

  it('never counts an always-on rule as repeated: it rides every session by design', async () => {
    const a = atom('a', { alwaysOn: true });
    loadMock.mockResolvedValue(
      loaded(
        [
          serve('s1', [a.atomId], daysAgo(3)),
          serve('s2', [a.atomId], daysAgo(2)),
        ],
        [a]
      )
    );
    const meter = await getMemoryMeter(asPrisma(fakeDb({})), 'w1', {
      userId: 'u1',
      readableSpaceIds: [],
      now: NOW,
    });
    expect(meter.windows.every((w) => w.rulesRepeated === 0)).toBe(true);
  });

  it('asks each window for its own stops and learnings', async () => {
    loadMock.mockResolvedValue(loaded([], []));
    const db = fakeDb({
      fires: (args) => {
        const since = (args.where.firedAt as { gte: Date }).gte;
        return since.getTime() === daysAgo(7).getTime() ? 1 : 5;
      },
      chunks: (args) =>
        (args.where.createdAt as { gte: Date }).gte.getTime() ===
        daysAgo(7).getTime()
          ? 2
          : 6,
      preferences: () => 1,
    });
    const meter = await getMemoryMeter(asPrisma(db), 'w1', {
      userId: 'u1',
      readableSpaceIds: ['sp1'],
      now: NOW,
    });

    expect(meter.windows).toEqual([
      {
        days: 7,
        rulesRepeated: 0,
        mistakesBlocked: { denied: 1, asked: 1 },
        correctionsLearned: { captures: 2, preferences: 1 },
      },
      {
        days: 30,
        rulesRepeated: 0,
        mistakesBlocked: { denied: 5, asked: 5 },
        correctionsLearned: { captures: 6, preferences: 1 },
      },
    ]);
    expect(meter.trackingSince).toBeNull();
    expect(meter.truncated).toBe(false);
  });
});
