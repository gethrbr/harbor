jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { type PrismaClient } from '@prisma/client';

import {
  getAtomCiteRate,
  getServeSplit,
} from '@/services/citation-health.service';

const WORKSPACE = 'ws_1';
const SINCE = new Date('2026-08-01T00:00:00.000Z');
const NOW = new Date('2026-08-08T00:00:00.000Z');

interface ObservationRow {
  atomId: string;
  cited: boolean;
  alwaysOn: boolean;
  sessionCitedAny: boolean;
}

interface RetrievalRow {
  source: string;
  atomIds: string[];
  queryTokens: string[];
}

function fakePrisma(over: {
  observations?: ObservationRow[];
  retrievals?: RetrievalRow[];
  alwaysOnAtomIds?: string[];
}): PrismaClient {
  return {
    citationObservation: {
      findMany: jest.fn().mockResolvedValue(over.observations ?? []),
    },
    sessionRetrievalLog: {
      findMany: jest.fn().mockResolvedValue(over.retrievals ?? []),
    },
    kgAtom: {
      findMany: jest
        .fn()
        .mockImplementation((args: { where?: { id?: { in?: string[] } } }) => {
          const asked = args?.where?.id?.in ?? [];
          const alwaysOn = new Set(over.alwaysOnAtomIds ?? []);
          return Promise.resolve(
            asked
              .filter((id) => alwaysOn.has(id))
              .map((id) => ({ id, body: { alwaysInject: true } }))
          );
        }),
    },
  } as unknown as PrismaClient;
}

function obs(over: Partial<ObservationRow> = {}): ObservationRow {
  return {
    atomId: 'ka_conv_a',
    cited: false,
    alwaysOn: false,
    sessionCitedAny: true,
    ...over,
  };
}

describe('getAtomCiteRate: what got used, per atom', () => {
  it('counts a cited atom against the atoms served beside it', async () => {
    const prisma = fakePrisma({
      observations: [
        obs({ atomId: 'ka_conv_a', cited: true }),
        obs({ atomId: 'ka_conv_b' }),
        obs({ atomId: 'ka_conv_c' }),
        obs({ atomId: 'ka_conv_d' }),
      ],
    });

    const rate = await getAtomCiteRate(prisma, WORKSPACE, SINCE, NOW);

    expect(rate.served).toBe(4);
    expect(rate.cited).toBe(1);
    expect(rate.citeRate).toBeCloseTo(0.25);
  });

  it('excludes always-on atoms from BOTH halves of the ratio', async () => {
    // The directive is served on every bundle and cited on most of them. Left
    // in, this reads as a 75% cite rate; the real selected-atom rate is 0%.
    const prisma = fakePrisma({
      observations: [
        obs({ atomId: 'ka_conv_directive', cited: true, alwaysOn: true }),
        obs({ atomId: 'ka_conv_directive', cited: true, alwaysOn: true }),
        obs({ atomId: 'ka_conv_directive', cited: true, alwaysOn: true }),
        obs({ atomId: 'ka_conv_real' }),
      ],
    });

    const rate = await getAtomCiteRate(prisma, WORKSPACE, SINCE, NOW);

    expect(rate.served).toBe(1);
    expect(rate.cited).toBe(0);
    expect(rate.citeRate).toBe(0);
    expect(rate.excluded.alwaysOnObservations).toBe(3);
    // The directive must not appear as the most-used rule on the home screen.
    expect(rate.mostUsed).toHaveLength(0);
  });

  it('excludes sessions that cited nothing: attention is not retrieval', async () => {
    const prisma = fakePrisma({
      observations: [
        obs({ atomId: 'ka_conv_a', cited: true }),
        obs({ atomId: 'ka_conv_b' }),
        // Same atoms, in a session where the agent never cited anything. These
        // are evidence about attention, not about our ranking.
        obs({ atomId: 'ka_conv_a', sessionCitedAny: false }),
        obs({ atomId: 'ka_conv_b', sessionCitedAny: false }),
        obs({ atomId: 'ka_conv_c', sessionCitedAny: false }),
      ],
    });

    const rate = await getAtomCiteRate(prisma, WORKSPACE, SINCE, NOW);

    expect(rate.served).toBe(2);
    expect(rate.cited).toBe(1);
    expect(rate.citeRate).toBeCloseTo(0.5);
    expect(rate.excluded.nonCitingSessionObservations).toBe(3);
  });

  it('reports never-used atoms, and never lists a cited atom among them', async () => {
    const prisma = fakePrisma({
      observations: [
        obs({ atomId: 'ka_conv_used', cited: true }),
        obs({ atomId: 'ka_conv_used' }),
        obs({ atomId: 'ka_conv_dead' }),
        obs({ atomId: 'ka_conv_dead' }),
        obs({ atomId: 'ka_conv_dead' }),
      ],
    });

    const rate = await getAtomCiteRate(prisma, WORKSPACE, SINCE, NOW);

    expect(rate.neverUsed).toEqual([{ atomId: 'ka_conv_dead', served: 3 }]);
    expect(rate.mostUsed).toEqual([{ atomId: 'ka_conv_used', uses: 1 }]);
  });

  it('returns a null rate rather than 0% when nothing qualified', async () => {
    // 0% and "no data" are different claims and only one of them is an
    // indictment. A fresh workspace must not be told its rules go unused.
    const prisma = fakePrisma({
      observations: [obs({ alwaysOn: true, cited: true })],
    });

    const rate = await getAtomCiteRate(prisma, WORKSPACE, SINCE, NOW);

    expect(rate.served).toBe(0);
    expect(rate.citeRate).toBeNull();
  });
});

describe('getServeSplit: why the quiet turns are quiet', () => {
  it('separates an explicit ask from the automatic per-turn path', async () => {
    const prisma = fakePrisma({
      retrievals: [
        { source: 'ASK', atomIds: ['ka_conv_a'], queryTokens: ['ledger'] },
        { source: 'GET_KNOWLEDGE', atomIds: [], queryTokens: ['vat'] },
        { source: 'SESSION_BUNDLE', atomIds: [], queryTokens: [] },
      ],
    });

    const split = await getServeSplit(prisma, WORKSPACE, SINCE, NOW);

    expect(split.explicit).toEqual({ total: 2, answered: 1 });
    expect(split.automatic.total).toBe(1);
  });

  it('files a directive-only bundle as its own class, not as a serve', async () => {
    const prisma = fakePrisma({
      retrievals: [
        {
          source: 'SESSION_BUNDLE',
          atomIds: ['ka_conv_directive'],
          queryTokens: ['migration', 'naming'],
        },
        {
          source: 'SESSION_BUNDLE',
          atomIds: ['ka_conv_directive', 'ka_conv_real'],
          queryTokens: ['migration', 'naming'],
        },
      ],
      alwaysOnAtomIds: ['ka_conv_directive'],
    });

    const split = await getServeSplit(prisma, WORKSPACE, SINCE, NOW);

    expect(split.automatic.directiveOnly).toBe(1);
    expect(split.automatic.served).toBe(1);
    expect(split.automatic.nothingRetrieved).toBe(0);
  });

  it('files a turn carrying no question as noQuery, not as a miss', async () => {
    const prisma = fakePrisma({
      retrievals: [
        { source: 'SESSION_BUNDLE', atomIds: [], queryTokens: [] },
        { source: 'SESSION_BUNDLE', atomIds: [], queryTokens: ['oauth'] },
      ],
    });

    const split = await getServeSplit(prisma, WORKSPACE, SINCE, NOW);

    expect(split.automatic.noQuery).toBe(1);
    expect(split.automatic.nothingRetrieved).toBe(1);
  });

  it('treats a one-token lookup as a real question, not as no-question', async () => {
    // The falsifier for property 4. If a token-count threshold ever creeps in,
    // this single-term lookup silently becomes "nobody asked" and the miss
    // disappears from the denominator instead of being counted.
    const prisma = fakePrisma({
      retrievals: [
        { source: 'SESSION_BUNDLE', atomIds: [], queryTokens: ['oauth'] },
      ],
    });

    const split = await getServeSplit(prisma, WORKSPACE, SINCE, NOW);

    expect(split.automatic.noQuery).toBe(0);
    expect(split.automatic.nothingRetrieved).toBe(1);
  });

  it('resolves the always-on set once, scoped to the workspace', async () => {
    const prisma = fakePrisma({
      retrievals: [
        {
          source: 'SESSION_BUNDLE',
          atomIds: ['ka_conv_a'],
          queryTokens: ['x'],
        },
        {
          source: 'SESSION_BUNDLE',
          atomIds: ['ka_conv_a', 'ka_conv_b'],
          queryTokens: ['x'],
        },
      ],
    });

    await getServeSplit(prisma, WORKSPACE, SINCE, NOW);

    const calls = (prisma.kgAtom.findMany as unknown as jest.Mock).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0].where.workspaceId).toBe(WORKSPACE);
    expect([...calls[0][0].where.id.in].sort()).toEqual([
      'ka_conv_a',
      'ka_conv_b',
    ]);
  });
});
