import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

export {};

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const citationPromptShownAt = jest.fn<boolean, [string | null, Date]>(
  () => true
);
jest.mock('@/services/session-citation.service', () => ({
  citationPromptShownAt: (sessionId: string | null, occurredAt: Date) =>
    citationPromptShownAt(sessionId, occurredAt),
  // The real fold: the per-session counting it does is what these tests check.
  foldCitationsBySession: jest.requireActual<
    typeof import('@/services/session-citation.service')
  >('@/services/session-citation.service').foldCitationsBySession,
}));

interface RetrievalRow {
  id?: string;
  workspaceId: string;
  userId: string | null;
  spaceId: string | null;
  sessionId: string | null;
  surface: string | null;
  atomIds: string[];
  ordinals?: number[];
  /** The repo axis; `null` is the coverage denominator's half. */
  repoBindingId?: string | null;
  suppressedReason?: string | null;
  occurredAt: Date;
  in?: 'live' | 'archive' | 'both';
}

interface AtomRow {
  workspaceId: string;
  id: string;
  type: string;
  filePath: string | null;
  conventionId: string | null;
  factId: string | null;
  /**
   * Mirror coverage. Two atoms with the same id and different `reverted` cannot exist, so
   * this doubles as the live/archived flag the mirror's denominator reads.
   * Defaults to live.
   */
  reverted?: boolean;
  body?: { body?: string };
}

interface CitationRow {
  workspaceId: string;
  sessionId: string;
  citedAtomIds: string[];
  occurredAt: Date;
}

interface StagedRow {
  workspaceId: string;
  userId: string | null;
  spaceId: string | null;
  recommendationId: string | null;
  discardedAt: Date | null;
  createdAt: Date;
  /** The agent session the session-key bridge bound this capture to; null = never. */
  agentSessionId?: string | null;
  /**
   * The staging session the row was written under. Non-null in the schema;
   * defaults to an ordinary capture session when a seed does not say.
   */
  sourceSessionId?: string;
}

const WS = 'ws_1';
const USER = 'user_1';
const NOW = new Date('2026-08-09T12:00:00Z');
const recent = (): Date => new Date(NOW.getTime() - 60 * 60 * 1000);
const ancient = (): Date => new Date(NOW.getTime() - 40 * 24 * 60 * 60 * 1000);

beforeAll(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      'setTimeout',
      'setInterval',
      'setImmediate',
      'clearTimeout',
      'clearInterval',
      'clearImmediate',
      'nextTick',
      'queueMicrotask',
      'performance',
    ],
  });
});

afterAll(() => {
  jest.useRealTimers();
});

function makeFakePrisma(seed: {
  retrievals?: RetrievalRow[];
  citations?: CitationRow[];
  staged?: StagedRow[];
  recommendations?: { id: string; status: string; spaceId?: string | null }[];
  atoms?: AtomRow[];
  // `domain` is the recorded classification the service now reads
  // alongside the category. Optional here for the same reason it is nullable in
  // the schema: most rows have never been classified, and a fixture that always
  // sets it would stop exercising that case.
  conventions?: { id: string; category: string; domain?: string | null }[];
  facts?: { id: string; category: string; domain?: string | null }[];
  ledger?: { type: string; cause: string; n: bigint }[];
  liveAtoms?: number;
  ledgerRowsEver?: number;
  /** Mirror coverage: one row per (atom × signal kind), as `AtomRealityCheck` stores it. */
  checks?: {
    workspaceId: string;
    atomId: string;
    signalKind: string;
    verdict: string;
    checkedAt: Date;
    authoredBy?: string | null;
  }[];
  spend?: {
    workspaceId: string;
    operation: string;
    cost: number | null;
    totalTokens: number;
    createdAt: Date;
  }[];
}) {
  const idsIn = (where: Record<string, unknown>): string[] =>
    (where.id as { in?: string[] } | undefined)?.in ?? [];
  const matchesWindow = (
    at: Date,
    where: Record<string, unknown>,
    key: string
  ): boolean => {
    const clause = where[key] as { gte?: Date } | undefined;
    return !clause?.gte || at.getTime() >= clause.gte.getTime();
  };
  const servingRows = (
    table: 'live' | 'archive',
    where: Record<string, unknown>,
    take: number | undefined,
    desc: boolean
  ) => {
    const and = (where.AND ?? []) as { OR?: { userId?: string | null }[] }[];
    const or = (where.OR ??
      and.find((clause) => clause.OR?.some((c) => 'userId' in c))?.OR) as
      | { userId: string | null }[]
      | undefined;
    const rows = (seed.retrievals ?? [])
      .map((row, index) => ({ ...row, id: row.id ?? `retrieval-${index}` }))
      .filter(
        (row) =>
          (row.in ?? 'live') !== (table === 'live' ? 'archive' : 'live') &&
          row.workspaceId === where.workspaceId &&
          matchesWindow(row.occurredAt, where, 'occurredAt') &&
          (where.spaceId === undefined || row.spaceId === where.spaceId) &&
          (or === undefined ||
            or.some((clause) => clause.userId === row.userId))
      );
    // The reader orders newest-first so a capped read is a describable subset
    // rather than an arbitrary one; the fake honours that, or a truncation test
    // would be asserting against the seed order instead of the query.
    if (desc) {
      rows.sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
    }
    return take === undefined ? rows : rows.slice(0, take);
  };
  interface ServingArgs {
    where: Record<string, unknown>;
    take?: number;
    orderBy?: { occurredAt?: 'asc' | 'desc' };
  }
  return {
    sessionRetrievalLog: {
      findMany: jest.fn(async ({ where, take, orderBy }: ServingArgs) =>
        servingRows('live', where, take, orderBy?.occurredAt === 'desc')
      ),
    },
    retrievalQuerySample: {
      findMany: jest.fn(async ({ where, take, orderBy }: ServingArgs) =>
        servingRows('archive', where, take, orderBy?.occurredAt === 'desc')
      ),
    },
    sessionCitation: {
      findMany: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const ids =
            (where.sessionId as { in?: string[] } | undefined)?.in ?? [];
          return (seed.citations ?? []).filter(
            (row) =>
              row.workspaceId === where.workspaceId &&
              matchesWindow(row.occurredAt, where, 'occurredAt') &&
              ids.includes(row.sessionId)
          );
        }
      ),
    },
    stagedMemoryChunk: {
      findMany: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const notPrefix = (
            where.NOT as
              | { sourceSessionId?: { startsWith?: string } }
              | undefined
          )?.sourceSessionId?.startsWith;
          return (seed.staged ?? []).filter(
            (row) =>
              row.workspaceId === where.workspaceId &&
              (where.userId === undefined || row.userId === where.userId) &&
              row.discardedAt === null &&
              matchesWindow(row.createdAt, where, 'createdAt') &&
              (where.spaceId === undefined || row.spaceId === where.spaceId) &&
              // The Space filter: the row's own Space, or the Space of the
              // recommendation it became.
              (where.OR === undefined ||
                (
                  where.OR as Array<{
                    spaceId?: string;
                    recommendationId?: { in: string[] };
                  }>
                ).some((clause) =>
                  clause.spaceId !== undefined
                    ? row.spaceId === clause.spaceId
                    : clause.recommendationId !== undefined &&
                      row.recommendationId !== null &&
                      clause.recommendationId.in.includes(row.recommendationId)
                )) &&
              (notPrefix === undefined ||
                !(row.sourceSessionId ?? 'sess_1').startsWith(notPrefix))
          );
        }
      ),
    },
    recommendation: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        (seed.recommendations ?? []).filter((row) =>
          where.spaceId !== undefined
            ? row.spaceId === where.spaceId
            : idsIn(where).includes(row.id)
        )
      ),
    },
    kgAtom: {
      findMany: jest.fn(
        async ({
          where,
          take,
          cursor,
          skip,
        }: {
          where: Record<string, unknown>;
          take?: number;
          cursor?: { workspaceId_id: { workspaceId: string; id: string } };
          skip?: number;
        }) => {
          const ids = idsIn(where);
          const rows = (seed.atoms ?? [])
            .filter(
              (row) =>
                row.workspaceId === where.workspaceId &&
                (ids.length > 0
                  ? ids.includes(row.id)
                  : where.reverted === undefined ||
                    (row.reverted ?? false) === where.reverted)
            )
            .sort((a, b) => a.id.localeCompare(b.id));
          // The reachability pass pages with a cursor; model it so a batching
          // bug cannot hide behind a fake that always returns everything.
          if (!cursor) return take ? rows.slice(0, take) : rows;
          const at = rows.findIndex(
            (row) => row.id === cursor.workspaceId_id.id
          );
          const from = at < 0 ? 0 : at + (skip ?? 0);
          return take ? rows.slice(from, from + take) : rows.slice(from);
        }
      ),
      // The corpus ledger: the live STOCK, counted off the rows rather than off the ledger.
      count: jest.fn(async () => seed.liveAtoms ?? 0),
    },
    // Mirror coverage: what reality last said about each atom.
    atomRealityCheck: {
      findMany: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const parts = (where.AND as
            | Record<string, unknown>[]
            | undefined) ?? [where];
          const merged = Object.assign({}, ...parts) as Record<string, unknown>;
          const authoredBy = Object.prototype.hasOwnProperty.call(
            merged,
            'authoredBy'
          )
            ? (merged.authoredBy as string | null)
            : undefined;
          return (seed.checks ?? []).filter(
            (row) =>
              row.workspaceId === merged.workspaceId &&
              matchesWindow(row.checkedAt, merged, 'checkedAt') &&
              (authoredBy === undefined ||
                (row.authoredBy ?? null) === authoredBy)
          );
        }
      ),
    },
    kGEvent: {
      count: jest.fn(
        async () => seed.ledgerRowsEver ?? (seed.ledger ?? []).length
      ),
    },
    // Write spend. The `in` on `operation` is modelled rather than assumed:
    // the read paths cost 10× the write path on the real corpus, so a service
    // that dropped the filter would still return a plausible-looking number.
    tokenUsage: {
      findMany: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const ops =
            (where.operation as { in?: string[] } | undefined)?.in ?? undefined;
          return (seed.spend ?? []).filter(
            (row) =>
              row.workspaceId === where.workspaceId &&
              matchesWindow(row.createdAt, where, 'createdAt') &&
              (ops === undefined || ops.includes(row.operation))
          );
        }
      ),
    },
    $queryRaw: jest.fn(async () => seed.ledger ?? []),
    convention: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        (seed.conventions ?? []).filter((row) => idsIn(where).includes(row.id))
      ),
    },
    fact: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        (seed.facts ?? []).filter((row) => idsIn(where).includes(row.id))
      ),
    },
  };
}

let fake: ReturnType<typeof makeFakePrisma>;

jest.mock('@/lib/utils/db', () => ({
  get prisma() {
    return fake;
  },
}));

// ts-jest lifts `jest.mock` above every import, so this loads against the fake.
import {
  computeCorpusReachability,
  computeLoopMetrics,
  computeRepoLoopSlices,
} from '@/services/loop-metrics.service';

const retrieval = (over: Partial<RetrievalRow> = {}): RetrievalRow => {
  const row: RetrievalRow = {
    workspaceId: WS,
    userId: USER,
    spaceId: null,
    sessionId: 'sess_1',
    surface: 'claude-code',
    atomIds: ['a1', 'a2'],
    repoBindingId: null,
    suppressedReason: null,
    occurredAt: recent(),
    ...over,
  };
  return {
    ...row,
    ordinals: over.ordinals ?? row.atomIds.map((_, i) => i + 1),
  };
};

const atom = (id: string, over: Partial<AtomRow> = {}): AtomRow => ({
  workspaceId: WS,
  id,
  type: 'convention',
  filePath: null,
  conventionId: null,
  factId: null,
  ...over,
});

describe('computeLoopMetrics', () => {
  it('returns an honest set of zeroes on an empty workspace', async () => {
    fake = makeFakePrisma({});
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.recall).toEqual({
      sessions: 0,
      served: 0,
      declined: 0,
      cited: 0,
      reported: 0,
    });
    expect(metrics.fit).toEqual({
      servedAtoms: 0,
      citedAtoms: 0,
      bundles: 0,
      avgBundle: null,
    });
    expect(metrics.attribution).toEqual({ recalls: 0, keyed: 0 });
    expect(metrics.contributed).toEqual({ total: 0, approved: 0, pending: 0 });
    // No traffic, so no surfaces. A surface row is evidence a client called;
    // inventing one for a client that never did would make the coverage table
    // report on sessions that never happened.
    expect(metrics.bySurface).toEqual([]);
    // …but ALL THREE domains are always present, because "this brain served
    // nothing to anyone outside engineering" is the sentence the domain split exists to make
    // sayable, and a dropped row cannot say it.
    expect(metrics.byDomain.map((d) => d.domain)).toEqual([
      'engineering',
      'non-engineering',
      'unknown',
    ]);
    expect(metrics.byDomain.every((d) => d.servedAtoms === 0)).toBe(true);
    expect(metrics.fit.avgBundle).toBeNull();
  });

  it('counts sessions, not rows, for recall', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_1' }),
        retrieval({ sessionId: 'sess_1' }), // same session, second turn
        retrieval({ sessionId: 'sess_2' }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.recall).toEqual({
      sessions: 2,
      served: 2,
      declined: 0,
      cited: 0,
      reported: 0,
    });
  });

  it('separates "ran a recall" from "received anything"', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_1', atomIds: ['a1'] }),
        retrieval({ sessionId: 'sess_2', atomIds: [] }), // served nothing
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.recall).toEqual({
      sessions: 2,
      served: 1,
      declined: 0,
      cited: 0,
      reported: 0,
    });
  });

  describe('recall.declined', () => {
    it('files a session harbor deliberately silenced as declined, not as a miss', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({ sessionId: 'sess_1', atomIds: ['a1'] }),
          retrieval({
            sessionId: 'sess_2',
            atomIds: [],
            suppressedReason: 'no-semantic-signal',
          }),
        ],
      });
      const metrics = await computeLoopMetrics({
        workspaceId: WS,
        userId: USER,
      });
      // A declined session is counted apart from served ones, so a workspace
      // where retrieval never failed does not read as half served.
      expect(metrics.recall).toEqual({
        sessions: 2,
        served: 1,
        declined: 1,
        cited: 0,
        reported: 0,
      });
    });

    it('still counts a session as a miss when one of its turns really failed', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            sessionId: 'sess_1',
            atomIds: [],
            suppressedReason: 'machine-turn',
          }),
          // Same session, a real question, and we had nothing for it.
          retrieval({ sessionId: 'sess_1', atomIds: [] }),
        ],
      });
      const metrics = await computeLoopMetrics({
        workspaceId: WS,
        userId: USER,
      });
      expect(metrics.recall).toEqual({
        sessions: 1,
        served: 0,
        declined: 0,
        cited: 0,
        reported: 0,
      });
    });

    it('never files a served session as declined, even when a turn was gated', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            sessionId: 'sess_1',
            atomIds: ['a1'],
            suppressedReason: 'no-semantic-signal',
          }),
        ],
      });
      const metrics = await computeLoopMetrics({
        workspaceId: WS,
        userId: USER,
      });
      expect(metrics.recall).toEqual({
        sessions: 1,
        served: 1,
        declined: 0,
        cited: 0,
        reported: 0,
      });
    });

    it('keeps served + declined + misses equal to sessions', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({ sessionId: 'served_1', atomIds: ['a1'] }),
          retrieval({ sessionId: 'served_2', atomIds: ['a2'] }),
          retrieval({
            sessionId: 'quiet_1',
            atomIds: [],
            suppressedReason: 'low-signal',
          }),
          retrieval({ sessionId: 'miss_1', atomIds: [] }),
        ],
      });
      const { recall } = await computeLoopMetrics({
        workspaceId: WS,
        userId: USER,
      });
      expect(recall).toEqual({
        sessions: 4,
        served: 2,
        declined: 1,
        cited: 0,
        reported: 0,
      });
      expect(recall.sessions - recall.served - recall.declined).toBe(1);
    });

    it('reads a pre-column row as a miss rather than guessing', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            sessionId: 'sess_1',
            atomIds: [],
            suppressedReason: null,
          }),
        ],
      });
      const metrics = await computeLoopMetrics({
        workspaceId: WS,
        userId: USER,
      });
      expect(metrics.recall).toEqual({
        sessions: 1,
        served: 0,
        declined: 0,
        cited: 0,
        reported: 0,
      });
    });
  });

  it('counts unkeyed recalls in the denominator so coverage can go red', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_1' }),
        retrieval({ sessionId: null }),
        retrieval({ sessionId: null }),
        retrieval({ sessionId: null }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.attribution).toEqual({ recalls: 4, keyed: 1 });
    // …and the un-keyed rows contribute no sessions, which is the point: they
    // are real serves that nothing can ever cite back.
    expect(metrics.recall.sessions).toBe(1);
  });

  it('averages the bundle over non-empty bundles only', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 's1', atomIds: ['a', 'b', 'c', 'd'] }),
        retrieval({ sessionId: 's2', atomIds: ['e', 'f'] }),
        retrieval({ sessionId: 's3', atomIds: [] }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.fit.servedAtoms).toBe(6);
    // 6 atoms over 2 non-empty bundles. Dividing by 3 would let empty recalls
    // drag the average down and make bundles look tighter than they are.
    expect(metrics.fit.avgBundle).toBe(3);
  });

  it('only counts citations belonging to sessions in the window', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_1', atomIds: ['a1', 'a2', 'a3'] }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 'sess_1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
        {
          workspaceId: WS,
          sessionId: 'sess_other',
          citedAtomIds: ['x'],
          occurredAt: recent(),
        },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.fit).toEqual({
      servedAtoms: 3,
      citedAtoms: 1,
      bundles: 1,
      avgBundle: 3,
    });
  });

  // One session can hold several rows for one citation:
  // the hook's report written once per turn before the merge on write, and an
  // MCP_TOOL row beside it. A rule counts once per session that cited it.
  it('counts a citation once per session, however many rows the session holds', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_1', atomIds: ['a1', 'a2', 'a3'] }),
        retrieval({ sessionId: 'sess_2', atomIds: ['a1'] }),
      ],
      citations: [
        // sess_1: two cumulative hook reports, then a tool call.
        {
          workspaceId: WS,
          sessionId: 'sess_1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
        {
          workspaceId: WS,
          sessionId: 'sess_1',
          citedAtomIds: ['a1', 'a2'],
          occurredAt: recent(),
        },
        {
          workspaceId: WS,
          sessionId: 'sess_1',
          citedAtomIds: ['a2'],
          occurredAt: recent(),
        },
        // A second session citing the same rule still counts again.
        {
          workspaceId: WS,
          sessionId: 'sess_2',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.fit.citedAtoms).toBe(3);
    expect(metrics.recall.cited).toBe(2);
  });

  it('excludes anything outside the window', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'recent' }),
        retrieval({ sessionId: 'old', occurredAt: ancient() }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.attribution.recalls).toBe(1);
  });

  it('honours a wider window when asked, and caps a silly one', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'old', occurredAt: ancient() })],
    });
    expect(
      (
        await computeLoopMetrics({
          workspaceId: WS,
          userId: USER,
          windowDays: 90,
        })
      ).attribution.recalls
    ).toBe(1);
    expect(
      (
        await computeLoopMetrics({
          workspaceId: WS,
          userId: USER,
          windowDays: 10_000,
        })
      ).windowDays
    ).toBe(365);
    expect(
      (
        await computeLoopMetrics({
          workspaceId: WS,
          userId: USER,
          windowDays: -5,
        })
      ).windowDays
    ).toBe(7);
  });

  it('narrows to a space when one is resolved from the repo', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'in', spaceId: 'proj_1' }),
        retrieval({ sessionId: 'out', spaceId: 'proj_2' }),
        retrieval({ sessionId: 'ws-only', spaceId: null }),
      ],
    });
    const metrics = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
      spaceId: 'proj_1',
    });
    expect(metrics.attribution.recalls).toBe(1);
    expect(metrics.spaceId).toBe('proj_1');
  });

  it('splits contributions into approved and still-pending', async () => {
    fake = makeFakePrisma({
      staged: [
        {
          workspaceId: WS,
          userId: USER,
          spaceId: null,
          recommendationId: 'r1',
          discardedAt: null,
          createdAt: recent(),
        },
        {
          workspaceId: WS,
          userId: USER,
          spaceId: null,
          recommendationId: 'r2',
          discardedAt: null,
          createdAt: recent(),
        },
        {
          workspaceId: WS,
          userId: USER,
          spaceId: null,
          recommendationId: null,
          discardedAt: null,
          createdAt: recent(),
        },
        {
          workspaceId: WS,
          userId: USER,
          spaceId: null,
          recommendationId: 'r3',
          discardedAt: recent(),
          createdAt: recent(),
        },
      ],
      recommendations: [
        { id: 'r1', status: 'APPROVED' },
        { id: 'r2', status: 'PENDING' },
        { id: 'r3', status: 'APPROVED' },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.contributed).toEqual({ total: 3, approved: 1, pending: 1 });
  });
});

describe('computeLoopMetrics: windows longer than the live table keeps', () => {
  it('counts a recall that only the archive still holds', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 'sess_old',
          atomIds: ['a1', 'a2'],
          occurredAt: ancient(),
          in: 'archive',
        }),
      ],
    });
    const metrics = await computeLoopMetrics({
      workspaceId: WS,
      windowDays: 90,
    });
    expect(metrics.recall).toEqual({
      sessions: 1,
      served: 1,
      declined: 0,
      cited: 0,
      reported: 0,
    });
    expect(metrics.fit.servedAtoms).toBe(2);
  });

  it('counts a row held by both tables exactly once', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_1', atomIds: ['a1', 'a2'], in: 'both' }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.recall).toEqual({
      sessions: 1,
      served: 1,
      declined: 0,
      cited: 0,
      reported: 0,
    });
    expect(metrics.fit).toMatchObject({ servedAtoms: 2, bundles: 1 });
    expect(metrics.attribution).toEqual({ recalls: 1, keyed: 1 });
  });

  it('still drops an archived recall older than the window', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess_now', atomIds: ['a1'] }),
        retrieval({
          sessionId: 'sess_old',
          atomIds: ['a2'],
          occurredAt: ancient(),
          in: 'archive',
        }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.recall).toEqual({
      sessions: 1,
      served: 1,
      declined: 0,
      cited: 0,
      reported: 0,
    });
    expect(metrics.fit.servedAtoms).toBe(1);
  });
});

describe('computeLoopMetrics: bySurface', () => {
  it('reports keyed ÷ recalls per surface, busiest first', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess-a', surface: 'claude-code' }),
        retrieval({ sessionId: 'sess-b', surface: 'claude-code' }),
        retrieval({ sessionId: null, surface: 'claude-code' }),
        retrieval({ sessionId: null, surface: 'cursor' }),
        retrieval({ sessionId: 'chat-1', surface: 'app-client' }),
      ],
    });
    const { bySurface } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });

    expect(bySurface.map((s) => s.surface)).toEqual([
      'claude-code',
      'app-client',
      'cursor',
    ]);
    expect(bySurface[0]!.attribution).toEqual({ recalls: 3, keyed: 2 });
    expect(bySurface[1]!.attribution).toEqual({ recalls: 1, keyed: 1 });
    // An honest zero, which is the whole point of the row existing.
    expect(bySurface[2]!.attribution).toEqual({ recalls: 1, keyed: 0 });
  });

  it('goes to 0 when the session key is stripped, not to "no data"', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: null }),
        retrieval({ sessionId: null }),
        retrieval({ sessionId: null }),
      ],
    });
    const { bySurface } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });

    expect(bySurface).toHaveLength(1);
    expect(bySurface[0]!.attribution).toEqual({ recalls: 3, keyed: 0 });
    // …and the atoms were really served. A surface can be 0% attributed and
    // still be doing all the work, which is exactly the WK finding.
    expect(bySurface[0]!.fit.servedAtoms).toBe(6);
  });

  it('labels pre-WK rows `unknown` rather than folding them into a real surface', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'sess-a', surface: null })],
    });
    const { bySurface } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });
    expect(bySurface[0]!.surface).toBe('unknown');
  });

  it('attributes citations to the surface that served the bundle', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'cc-1', surface: 'claude-code' }),
        retrieval({ sessionId: 'cur-1', surface: 'cursor' }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 'cc-1',
          citedAtomIds: ['a1', 'a2'],
          occurredAt: recent(),
        },
      ],
    });
    const { bySurface, fit } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });
    const claude = bySurface.find((s) => s.surface === 'claude-code')!;
    const cursor = bySurface.find((s) => s.surface === 'cursor')!;
    expect(claude.fit).toEqual({
      servedAtoms: 2,
      citedAtoms: 2,
      bundles: 1,
      avgBundle: 2,
    });
    expect(cursor.fit).toEqual({
      servedAtoms: 2,
      citedAtoms: 0,
      bundles: 1,
      avgBundle: 2,
    });
    // The slices sum to the whole, which is the check that keeps a per-surface
    // table from quietly disagreeing with the headline it sits under.
    expect(claude.fit.citedAtoms + cursor.fit.citedAtoms).toBe(fit.citedAtoms);
  });
});

describe('computeLoopMetrics: byTransport', () => {
  it('groups the CLI’s two arms into one row, in TRANSPORT_ORDER', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'cc-hook', surface: 'cli-hook' }),
        retrieval({ sessionId: 'cc-hook', surface: 'cli-hook' }),
        retrieval({ sessionId: 'mcp-1', surface: 'claude-code' }),
        retrieval({ sessionId: 'chat-1', surface: 'app-client' }),
        retrieval({ sessionId: 'web-1', surface: 'webapp-agent' }),
      ],
    });
    const { byTransport } = await computeLoopMetrics({ workspaceId: WS });

    expect(byTransport.map((t) => t.transport)).toEqual(['cli', 'mcp', 'web']);
    // Fixed order, not busiest-first: a four-row table that reshuffles week to
    // week is harder to read than one that does not.
    expect(byTransport[0]!.label).toBe('CLI');
    expect(byTransport[0]!.attribution).toEqual({ recalls: 3, keyed: 3 });
    expect(byTransport[0]!.recall.sessions).toBe(1);
  });

  it('keeps both arms visible inside the CLI row, each with its own numbers', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'cc-hook', surface: 'cli-hook' }),
        retrieval({ sessionId: null, surface: 'claude-code' }),
      ],
    });
    const { byTransport } = await computeLoopMetrics({ workspaceId: WS });
    const cli = byTransport.find((t) => t.transport === 'cli')!;

    expect(cli.clients.map((c) => c.surface)).toEqual([
      'claude-code',
      'cli-hook',
    ]);
    expect(
      cli.clients.find((c) => c.surface === 'cli-hook')!.attribution
    ).toEqual({ recalls: 1, keyed: 1 });
    expect(
      cli.clients.find((c) => c.surface === 'claude-code')!.attribution
    ).toEqual({ recalls: 1, keyed: 0 });
  });

  it('sends an unrecognised client to `mcp`: not to `unknown`, not to `cli`', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'cur-1', surface: 'cursor' }),
        retrieval({ sessionId: 'x-1', surface: 'cli-something' }),
        retrieval({ sessionId: null, surface: 'unknown' }),
      ],
    });
    const { byTransport } = await computeLoopMetrics({ workspaceId: WS });

    const mcp = byTransport.find((t) => t.transport === 'mcp')!;
    expect(mcp.clients.map((c) => c.surface).sort()).toEqual([
      'cli-something',
      'cursor',
    ]);
    expect(byTransport.some((t) => t.transport === 'cli')).toBe(false);
    // …and `unknown` keeps a row of its own. A caller we genuinely could not
    // name has to stay visible; folding it into MCP would make the table tidy
    // and the number a lie.
    const unknown = byTransport.find((t) => t.transport === 'unknown')!;
    expect(unknown.attribution).toEqual({ recalls: 1, keyed: 0 });
  });

  it('sums to the surface rows and to the workspace total', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'cc-hook', surface: 'cli-hook' }),
        retrieval({ sessionId: 'mcp-1', surface: 'claude-code' }),
        retrieval({ sessionId: 'cur-1', surface: 'cursor' }),
        retrieval({ sessionId: 'chat-1', surface: 'app-client' }),
        retrieval({ sessionId: null, surface: null }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 'chat-1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });
    const { byTransport, bySurface, fit, attribution } =
      await computeLoopMetrics({ workspaceId: WS });

    const sum = (
      rows: readonly { attribution: { recalls: number } }[]
    ): number => rows.reduce((n, r) => n + r.attribution.recalls, 0);
    expect(sum(byTransport)).toBe(sum(bySurface));
    expect(sum(byTransport)).toBe(attribution.recalls);
    expect(byTransport.reduce((n, t) => n + t.fit.servedAtoms, 0)).toBe(
      fit.servedAtoms
    );
    expect(byTransport.reduce((n, t) => n + t.fit.citedAtoms, 0)).toBe(
      fit.citedAtoms
    );
    expect(byTransport.flatMap((t) => t.clients)).toHaveLength(
      bySurface.length
    );
  });

  it('never merges the arms’ rates: the CLI row’s fitAsked is the asked half only', async () => {
    const afterRestore = new Date('2026-08-17T09:00:00Z');
    const beforeRestore = new Date('2026-08-15T09:00:00Z');
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 'cli-old',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2', 'a3'],
          occurredAt: beforeRestore,
        }),
        retrieval({
          sessionId: 'cli-new',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2'],
          occurredAt: afterRestore,
        }),
        retrieval({
          sessionId: 'mcp-1',
          surface: 'claude-code',
          atomIds: ['a1'],
          occurredAt: afterRestore,
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 'cli-new',
          citedAtomIds: ['a1'],
          occurredAt: afterRestore,
        },
      ],
    });
    const { byTransport } = await computeLoopMetrics({ workspaceId: WS });
    const cli = byTransport.find((t) => t.transport === 'cli')!;

    expect(cli.fit.servedAtoms).toBe(6);
    // `fitAsked` admits only the serves that were asked at the moment they ran:
    // the post-restoration CLI bundle plus the MCP arm. The three pre-restore
    // atoms stay out, so the row cannot publish the regime average that
    // `isCitationAskedAt` exists to prevent.
    expect(cli.fitAsked).not.toBeNull();
    expect(cli.fitAsked!.servedAtoms).toBe(3);
    expect(cli.fitAsked!.citedAtoms).toBe(1);
  });

  it('omits a transport nobody used rather than printing a zero row', async () => {
    // Absence is not a measurement. An `MCP · 0 recalls` row claims we
    // watched a non-CLI client and saw nothing, which is a much stronger
    // statement than never having had one connect.
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'chat-1', surface: 'app-client' })],
    });
    const { byTransport } = await computeLoopMetrics({ workspaceId: WS });

    expect(byTransport.map((t) => t.transport)).toEqual(['mcp']);
  });

  it('is empty when the window is', async () => {
    fake = makeFakePrisma({ retrievals: [] });
    const { byTransport } = await computeLoopMetrics({ workspaceId: WS });
    expect(byTransport).toEqual([]);
  });
});

describe('computeLoopMetrics: surfaces with no return leg', () => {
  it('marks the CLI surface unasked and leaves every other row asked', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 's1', surface: 'cli-hook' }),
        retrieval({ sessionId: 's2', surface: 'claude-code' }),
      ],
    });
    const { bySurface } = await computeLoopMetrics({ workspaceId: WS });

    const cli = bySurface.find((s) => s.surface === 'cli-hook')!;
    const claude = bySurface.find((s) => s.surface === 'claude-code')!;
    expect(cli.citationAsked).toBe(false);
    expect(claude.citationAsked).toBe(true);
  });

  it('returns a null fitAsked when nothing in the window was ever asked', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 's1', surface: 'cli-hook', atomIds: ['a1'] }),
        retrieval({
          sessionId: 's2',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2'],
        }),
      ],
    });
    const { fit, fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fitAsked).toBeNull();
    // …and the serves really happened. This is not an empty window being
    // described as an unasked one.
    expect(fit.servedAtoms).toBe(3);
  });

  it('reports fitAsked over the asked surfaces only, excluding the CLI serves', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's-cli',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2', 'a3'],
        }),
        retrieval({
          sessionId: 's-desk',
          surface: 'app-client',
          atomIds: ['a1', 'a2'],
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's-desk',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });
    const { fit, fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fit.servedAtoms).toBe(5);
    // `fitAsked` drops the three CLI atoms that could never have been cited, so
    // the rate is 1 of 2 rather than 1 of 5. The difference between "20% of what
    // we sent came back" and "half of what we ASKED about came back" is the
    // whole reason the second number exists.
    expect(fitAsked).not.toBeNull();
    expect(fitAsked!.servedAtoms).toBe(2);
    expect(fitAsked!.citedAtoms).toBe(1);
  });

  // The complement: an asked surface that came back empty keeps its zero. That
  // zero is a finding, and suppressing it would hide a real problem behind a
  // real caveat.
  it('keeps a genuine zero on a surface that was asked and cited nothing', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's1',
          surface: 'claude-code',
          atomIds: ['a1', 'a2'],
        }),
      ],
    });
    const { fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fitAsked).toEqual({
      servedAtoms: 2,
      citedAtoms: 0,
      bundles: 1,
      avgBundle: 2,
    });
  });

  it('excludes an unkeyed asked surface from a denominator it can never reach', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's-desk',
          surface: 'app-client',
          atomIds: ['a1', 'a2'],
        }),
        retrieval({
          sessionId: null,
          surface: 'unknown',
          atomIds: ['a3', 'a4', 'a5', 'a6'],
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's-desk',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });
    const { fit, fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fitAsked).not.toBeNull();
    expect(fitAsked!.servedAtoms).toBe(2);
    expect(fitAsked!.citedAtoms).toBe(1);
    expect(fitAsked!.bundles).toBe(1);
    // …and the headline `fit` still sees all six. The two disagreeing IS the
    // design: one answers what we sent, the other what we could measure.
    expect(fit.servedAtoms).toBe(6);
  });

  it('separates asked-but-unkeyed from never-asked', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: null,
          surface: 'unknown',
          atomIds: ['a1', 'a2'],
        }),
      ],
    });
    const { fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fitAsked).not.toBeNull();
    expect(fitAsked!.servedAtoms).toBe(0);
    expect(fitAsked!.avgBundle).toBeNull();
  });
});

describe('computeLoopMetrics: the CLI return-leg boundary', () => {
  const afterRestore = new Date('2026-08-17T09:00:00Z');
  const beforeRestore = new Date('2026-08-15T09:00:00Z');

  it('asks the CLI surface for rows served after the leg was restored', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's1',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2'],
          occurredAt: afterRestore,
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a1'],
          occurredAt: afterRestore,
        },
      ],
    });
    const { fitAsked, bySurface } = await computeLoopMetrics({
      workspaceId: WS,
      windowDays: 30,
    });

    const cli = bySurface.find((s) => s.surface === 'cli-hook')!;
    expect(cli.citationAsked).toBe(true);
    // A real rate, on the surface that carries most of the product's traffic.
    expect(fitAsked).not.toBeNull();
    expect(fitAsked!.servedAtoms).toBe(2);
    expect(fitAsked!.citedAtoms).toBe(1);
  });

  it('keeps pre-restoration CLI serves out of the denominator', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's-old',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2', 'a3', 'a4'],
          occurredAt: beforeRestore,
        }),
        retrieval({
          sessionId: 's-new',
          surface: 'cli-hook',
          atomIds: ['a5', 'a6'],
          occurredAt: afterRestore,
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's-new',
          citedAtomIds: ['a5'],
          occurredAt: afterRestore,
        },
      ],
    });
    const { fit, fitAsked } = await computeLoopMetrics({
      workspaceId: WS,
      windowDays: 30,
    });

    // 1 of 2, not 1 of 6: the four atoms served while nothing was asking are
    // not evidence that the rules were ignored.
    expect(fitAsked!.servedAtoms).toBe(2);
    expect(fitAsked!.citedAtoms).toBe(1);
    // …and `fit`, which answers "what did we send", still sees all six.
    expect(fit.servedAtoms).toBe(6);
  });

  it('excludes atoms served without an ordinal, on an asked surface', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's1',
          surface: 'claude-code',
          atomIds: ['a1', 'a2'],
        }),
        // The search hit: real atoms, no ordinals.
        retrieval({
          sessionId: 's1',
          surface: 'claude-code',
          atomIds: ['a3', 'a4', 'a5'],
          ordinals: [],
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });
    const { fit, fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fitAsked!.servedAtoms).toBe(2);
    expect(fitAsked!.citedAtoms).toBe(1);
    expect(fitAsked!.bundles).toBe(1);
    expect(fit.servedAtoms).toBe(5);
  });

  it('publishes row pairs that sum to the headline pair', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          sessionId: 's-cli',
          surface: 'cli-hook',
          atomIds: ['a1', 'a2'],
          occurredAt: afterRestore,
        }),
        retrieval({
          sessionId: 's-desk',
          surface: 'app-client',
          atomIds: ['a3'],
          occurredAt: afterRestore,
        }),
        // Neither of these can reach the total, and neither may reach a row.
        retrieval({
          sessionId: 's-old',
          surface: 'cli-hook',
          atomIds: ['a4', 'a5'],
          occurredAt: beforeRestore,
        }),
        retrieval({
          sessionId: 's-search',
          surface: 'claude-code',
          atomIds: ['a6'],
          ordinals: [],
          occurredAt: afterRestore,
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's-cli',
          citedAtomIds: ['a1'],
          occurredAt: afterRestore,
        },
      ],
    });
    const { fitAsked, bySurface } = await computeLoopMetrics({
      workspaceId: WS,
      windowDays: 30,
    });

    const summed = bySurface.reduce(
      (acc, row) => ({
        served: acc.served + (row.fitAsked?.servedAtoms ?? 0),
        cited: acc.cited + (row.fitAsked?.citedAtoms ?? 0),
      }),
      { served: 0, cited: 0 }
    );
    expect(summed.served).toBe(fitAsked!.servedAtoms);
    expect(summed.cited).toBe(fitAsked!.citedAtoms);
    // And the value itself, so the identity cannot hold at zero.
    expect(fitAsked!.servedAtoms).toBe(3);
    expect(fitAsked!.citedAtoms).toBe(1);
  });
});

describe('computeLoopMetrics: the capture arm', () => {
  const capture = (over: Partial<StagedRow> = {}): StagedRow => ({
    workspaceId: WS,
    userId: USER,
    spaceId: null,
    recommendationId: null,
    discardedAt: null,
    createdAt: recent(),
    agentSessionId: null,
    ...over,
  });

  it('places a bridged capture on the surface its session recalled through', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess-cli', surface: 'cli-hook' }),
        retrieval({ sessionId: 'chat-1', surface: 'app-client' }),
      ],
      staged: [
        capture({ agentSessionId: 'sess-cli' }),
        capture({ agentSessionId: 'sess-cli' }),
        capture({ agentSessionId: 'chat-1' }),
      ],
    });
    const { bySurface, captureAttribution } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });

    const cli = bySurface.find((s) => s.surface === 'cli-hook')!;
    const chat = bySurface.find((s) => s.surface === 'app-client')!;
    expect(cli.contributed).toBe(2);
    expect(chat.contributed).toBe(1);
    expect(captureAttribution).toEqual({ captures: 3, attributed: 3 });
  });

  it('reads 0 for a surface whose captures were never bridged', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'sess-cli', surface: 'cli-hook' })],
      staged: [capture(), capture()],
    });
    const { bySurface, captureAttribution } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });

    expect(bySurface.find((s) => s.surface === 'cli-hook')!.contributed).toBe(
      0
    );
    expect(captureAttribution).toEqual({ captures: 2, attributed: 0 });
  });

  it('does not invent a bucket for a capture whose session never recalled here', async () => {
    // A session bridged to a recall outside the window, or one that never
    // recalled at all. An 'unknown' surface row would make the surfaces sum to
    // the corpus and hide the very gap the pair exists to publish.
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'sess-cli', surface: 'cli-hook' })],
      staged: [
        capture({ agentSessionId: 'sess-cli' }),
        capture({ agentSessionId: 'sess-from-last-month' }),
      ],
    });
    const { bySurface, captureAttribution } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });

    expect(bySurface).toHaveLength(1);
    expect(captureAttribution).toEqual({ captures: 2, attributed: 1 });
  });

  it('the surface counts sum to `attributed`, never to `contributed.total`', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'sess-cli', surface: 'cli-hook' }),
        retrieval({ sessionId: 'chat-1', surface: 'app-client' }),
      ],
      staged: [
        capture({ agentSessionId: 'sess-cli' }),
        capture({ agentSessionId: 'chat-1' }),
        capture(),
        capture(),
      ],
    });
    const { bySurface, captureAttribution, contributed } =
      await computeLoopMetrics({ workspaceId: WS, userId: USER });

    const summed = bySurface.reduce((n, s) => n + s.contributed, 0);
    expect(summed).toBe(captureAttribution.attributed);
    expect(summed).not.toBe(contributed.total);
    expect(contributed.total).toBe(4);
  });

  it('a discarded capture is in neither the count nor the denominator', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'sess-cli', surface: 'cli-hook' })],
      staged: [
        capture({ agentSessionId: 'sess-cli' }),
        capture({ agentSessionId: 'sess-cli', discardedAt: recent() }),
      ],
    });
    const { bySurface, captureAttribution } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
    });

    expect(bySurface[0]!.contributed).toBe(1);
    expect(captureAttribution).toEqual({ captures: 1, attributed: 1 });
  });
});

describe('computeLoopMetrics: a rules import is not a contribution', () => {
  const IMPORT = 'rules-import:cmg7x1k2p0000abcd1234efgh:CLAUDE.md#';
  const row = (over: Partial<StagedRow> = {}): StagedRow => ({
    workspaceId: WS,
    userId: USER,
    spaceId: null,
    recommendationId: null,
    discardedAt: null,
    createdAt: recent(),
    agentSessionId: null,
    ...over,
  });

  it('leaves imported rows out of `contributed` and `captureAttribution`', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 'sess-cli', surface: 'cli-hook' })],
      staged: [
        // The person's own capture: the only contribution here.
        row({ recommendationId: 'r_own', agentSessionId: 'sess-cli' }),
        // Two rules out of the same CLAUDE.md, both still PENDING in review.
        row({ recommendationId: 'r_imp_0', sourceSessionId: `${IMPORT}0` }),
        row({ recommendationId: 'r_imp_1', sourceSessionId: `${IMPORT}1` }),
      ],
      recommendations: [
        { id: 'r_own', status: 'APPROVED' },
        { id: 'r_imp_0', status: 'PENDING' },
        { id: 'r_imp_1', status: 'APPROVED' },
      ],
    });

    const { contributed, captureAttribution, bySurface } =
      await computeLoopMetrics({ workspaceId: WS, userId: USER });

    expect(contributed).toEqual({ total: 1, approved: 1, pending: 0 });
    expect(captureAttribution).toEqual({ captures: 1, attributed: 1 });
    expect(bySurface.find((s) => s.surface === 'cli-hook')!.contributed).toBe(
      1
    );
  });

  it('counts a save the server filed into the Space, not only one that named it', async () => {
    fake = makeFakePrisma({
      staged: [
        row({ recommendationId: 'r_resolved' }),
        row({ recommendationId: 'r_named', spaceId: 'p_eng' }),
        row({ recommendationId: 'r_other' }),
      ],
      recommendations: [
        { id: 'r_resolved', status: 'PENDING', spaceId: 'p_eng' },
        { id: 'r_named', status: 'PENDING', spaceId: 'p_eng' },
        { id: 'r_other', status: 'PENDING', spaceId: 'p_mkt' },
      ],
    });

    const { contributed } = await computeLoopMetrics({
      workspaceId: WS,
      userId: USER,
      spaceId: 'p_eng',
    });

    expect(contributed.total).toBe(2);
  });

  it('filters in the query, on the shared prefix, so the row cap is spent on captures', async () => {
    fake = makeFakePrisma({});

    await computeLoopMetrics({ workspaceId: WS, userId: USER });

    expect(fake.stagedMemoryChunk.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          NOT: { sourceSessionId: { startsWith: 'rules-import:' } },
        }),
      })
    );
  });
});

/**
 * The domain axis. *"A workspace-wide cite rate of 60% that is 70%
 * engineering and 8% everything else is a company brain that works for one
 * function"*, and the aggregate hides it the way `HOOK_SCRAPE` hid inside the
 * blended rate until it was split.
 */
describe('computeLoopMetrics: byDomain', () => {
  const domainOf = (
    metrics: Awaited<ReturnType<typeof computeLoopMetrics>>,
    domain: string
  ) => metrics.byDomain.find((d) => d.domain === domain)!;

  it('splits served atoms by the domain a person STATED at capture', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['eng', 'sales'] })],
      atoms: [
        atom('eng', { conventionId: 'c_eng' }),
        atom('sales', { conventionId: 'c_sales' }),
      ],
      conventions: [
        { id: 'c_eng', category: 'TESTING' },
        { id: 'c_sales', category: 'OTHER', domain: 'NON_ENGINEERING' },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'engineering').servedAtoms).toBe(1);
    expect(domainOf(metrics, 'non-engineering').servedAtoms).toBe(1);
    expect(domainOf(metrics, 'unknown').servedAtoms).toBe(0);
  });

  it('counts an UNCLASSIFIED rule as unknown, never as non-engineering', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['unset'] })],
      atoms: [atom('unset', { conventionId: 'c_unset' })],
      conventions: [{ id: 'c_unset', category: 'OTHER' }],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'unknown').servedAtoms).toBe(1);
    expect(domainOf(metrics, 'non-engineering').servedAtoms).toBe(0);
    expect(domainOf(metrics, 'engineering').servedAtoms).toBe(0);
  });

  it('reads a fact’s domain through its own back-ref', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['tm'] })],
      atoms: [atom('tm', { type: STORED_FACT_ATOM_TYPE, factId: 'tm_1' })],
      facts: [{ id: 'tm_1', category: 'OTHER', domain: 'NON_ENGINEERING' }],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'non-engineering').servedAtoms).toBe(1);
  });

  it('files an atom it cannot resolve under `unknown`, never engineering', async () => {
    fake = makeFakePrisma({
      // `gone` was served and has since been deleted; `orphan` has a category
      // back-ref whose row is missing. Neither is evidence of engineering.
      retrievals: [
        retrieval({ sessionId: 's1', atomIds: ['gone', 'orphan', 'chunk'] }),
      ],
      atoms: [
        atom('orphan', { conventionId: 'c_missing' }),
        atom('chunk', { type: 'memory-chunk', filePath: 'notes/rates.md' }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'unknown').servedAtoms).toBe(3);
    expect(domainOf(metrics, 'engineering').servedAtoms).toBe(0);
  });

  it('counts a source-file chunk as engineering off its path', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['src'] })],
      atoms: [
        atom('src', {
          type: 'memory-chunk',
          filePath: 'packages/backend/src/index.ts',
        }),
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'engineering').servedAtoms).toBe(1);
  });

  it('counts a mixed bundle once for each domain it carried', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 's1', atomIds: ['eng', 'eng2', 'sales'] }),
        retrieval({ sessionId: 's2', atomIds: ['eng'] }),
      ],
      atoms: [
        atom('eng', { conventionId: 'c_eng' }),
        atom('eng2', { conventionId: 'c_eng' }),
        atom('sales', { conventionId: 'c_sales' }),
      ],
      conventions: [
        { id: 'c_eng', category: 'CODING' },
        { id: 'c_sales', category: 'OTHER', domain: 'NON_ENGINEERING' },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'engineering').bundles).toBe(2);
    expect(domainOf(metrics, 'non-engineering').bundles).toBe(1);
    expect(domainOf(metrics, 'unknown').bundles).toBe(0);
    // Atom counts, unlike bundle counts, DO partition the total.
    const served = metrics.byDomain.reduce((n, d) => n + d.servedAtoms, 0);
    expect(served).toBe(metrics.fit.servedAtoms);
  });

  it('splits citations by domain too: the gap the domain split exists to show', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['eng', 'sales'] })],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['eng'],
          occurredAt: recent(),
        },
      ],
      atoms: [
        atom('eng', { conventionId: 'c_eng' }),
        atom('sales', { conventionId: 'c_sales' }),
      ],
      conventions: [
        { id: 'c_eng', category: 'ARCHITECTURE' },
        { id: 'c_sales', category: 'OTHER', domain: 'NON_ENGINEERING' },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(domainOf(metrics, 'engineering').citedAtoms).toBe(1);
    // Served once, cited never: one row of the sentence the domain split wants sayable.
    expect(domainOf(metrics, 'non-engineering')).toEqual({
      domain: 'non-engineering',
      bundles: 1,
      servedAtoms: 1,
      citedAtoms: 0,
    });
  });
});

/**
 * `userId` became optional so the webapp render and the snapshot writer
 * can ask the same function for the workspace rollup. The service header
 * promised this before it was true.
 */
describe('computeLoopMetrics: the workspace rollup', () => {
  const twoPeople = () =>
    makeFakePrisma({
      retrievals: [
        retrieval({ sessionId: 'mine', userId: USER }),
        retrieval({ sessionId: 'theirs', userId: 'user_2' }),
        // An old row with no person at all: visible to both readings, because
        // it is exactly the row attribution exists to surface.
        retrieval({ sessionId: null, userId: null }),
      ],
      staged: [
        {
          workspaceId: WS,
          userId: USER,
          spaceId: null,
          recommendationId: null,
          discardedAt: null,
          createdAt: recent(),
        },
        {
          workspaceId: WS,
          userId: 'user_2',
          spaceId: null,
          recommendationId: null,
          discardedAt: null,
          createdAt: recent(),
        },
      ],
    });

  it('counts every person when no userId is given', async () => {
    fake = twoPeople();
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.attribution).toEqual({ recalls: 3, keyed: 2 });
    expect(metrics.contributed.total).toBe(2);
    expect(metrics.userId).toBeNull();
  });

  it('narrows to one person when a userId is given, keeping the unowned rows', async () => {
    fake = twoPeople();
    const metrics = await computeLoopMetrics({ workspaceId: WS, userId: USER });
    expect(metrics.attribution).toEqual({ recalls: 2, keyed: 1 });
    expect(metrics.contributed.total).toBe(1);
    expect(metrics.userId).toBe(USER);
  });
});

describe('computeRepoLoopSlices', () => {
  it('returns an honest empty on a workspace with no recalls', async () => {
    fake = makeFakePrisma({});
    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    expect(metrics.byRepo.size).toBe(0);
    expect(metrics.coverage).toEqual({ recalls: 0, identified: 0 });
    expect(metrics.truncated).toBe(false);
  });

  it('separates two repos that share one Space: the whole point of the column', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          spaceId: 'p_eng',
          repoBindingId: 'rb_a',
          sessionId: 's1',
          atomIds: ['a1', 'a2', 'a3'],
        }),
        retrieval({
          spaceId: 'p_eng',
          repoBindingId: 'rb_b',
          sessionId: 's2',
          atomIds: ['a1'],
        }),
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    expect(metrics.byRepo.get('rb_a')!.fit.servedAtoms).toBe(3);
    expect(metrics.byRepo.get('rb_b')!.fit.servedAtoms).toBe(1);
    expect(metrics.byRepo.get('rb_a')!.fit.avgBundle).toBe(3);
    expect(metrics.byRepo.get('rb_b')!.fit.avgBundle).toBe(1);
  });

  describe('citationAsked', () => {
    it('is false for a repo whose every recall ran on a surface with no return leg', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            repoBindingId: 'rb_cli',
            sessionId: 's1',
            surface: 'cli-hook',
            atomIds: ['a1', 'a2'],
          }),
          retrieval({
            repoBindingId: 'rb_cli',
            sessionId: 's2',
            surface: 'cli-hook',
            atomIds: ['a1'],
          }),
        ],
      });

      const slice = (
        await computeRepoLoopSlices({ workspaceId: WS })
      ).byRepo.get('rb_cli')!;
      expect(slice.fit.servedAtoms).toBe(3);
      expect(slice.fit.citedAtoms).toBe(0);
      expect(slice.citationAsked).toBe(false);
    });

    it('is true as soon as any recall ran on a surface that IS asked', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            repoBindingId: 'rb_mixed',
            sessionId: 's1',
            surface: 'cli-hook',
          }),
          retrieval({
            repoBindingId: 'rb_mixed',
            sessionId: 's2',
            surface: 'claude-code',
          }),
        ],
      });

      expect(
        (await computeRepoLoopSlices({ workspaceId: WS })).byRepo.get(
          'rb_mixed'
        )!.citationAsked
      ).toBe(true);
    });

    it('treats an unlabelled surface as asked rather than as a silence', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            repoBindingId: 'rb_old',
            sessionId: 's1',
            surface: null,
          }),
        ],
      });

      expect(
        (await computeRepoLoopSlices({ workspaceId: WS })).byRepo.get('rb_old')!
          .citationAsked
      ).toBe(true);
    });

    it('differs between two repos in the same workspace', async () => {
      fake = makeFakePrisma({
        retrievals: [
          retrieval({
            repoBindingId: 'rb_cli',
            sessionId: 's1',
            surface: 'cli-hook',
          }),
          retrieval({
            repoBindingId: 'rb_mcp',
            sessionId: 's2',
            surface: 'claude-code',
          }),
        ],
      });

      const metrics = await computeRepoLoopSlices({ workspaceId: WS });
      expect(metrics.byRepo.get('rb_cli')!.citationAsked).toBe(false);
      expect(metrics.byRepo.get('rb_mcp')!.citationAsked).toBe(true);
    });
  });

  it('keeps unidentified recalls in the denominator and out of every repo', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ repoBindingId: 'rb_a', sessionId: 's1' }),
        retrieval({ repoBindingId: null, sessionId: 's2', surface: 'ask' }),
        retrieval({ repoBindingId: null, sessionId: 's3', surface: 'ask' }),
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    expect(metrics.coverage).toEqual({ recalls: 3, identified: 1 });
    expect([...metrics.byRepo.keys()]).toEqual(['rb_a']);
    // The domain split's honest zero: a surface that CANNOT name a repo has to be visible as
    // such, not folded into one workspace-wide percentage.
    expect(metrics.bySurface).toEqual([
      { surface: 'ask', recalls: 2, identified: 0 },
      { surface: 'claude-code', recalls: 1, identified: 1 },
    ]);
  });

  it('records a repo that was recalled in and served NOTHING, distinctly from one never recalled in', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ repoBindingId: 'rb_a', sessionId: 's1', atomIds: [] }),
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    const slice = metrics.byRepo.get('rb_a')!;
    expect(slice.fit).toEqual({
      servedAtoms: 0,
      citedAtoms: 0,
      bundles: 0,
      avgBundle: null,
    });
    expect(slice.recall).toEqual({
      sessions: 1,
      served: 0,
      declined: 0,
      cited: 0,
      reported: 0,
    });
    expect(metrics.byRepo.has('rb_never')).toBe(false);
  });

  it('credits citations to the repo the session recalled in, and only keyed ones can cite', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          repoBindingId: 'rb_a',
          sessionId: 's1',
          atomIds: ['a1', 'a2'],
        }),
        retrieval({
          repoBindingId: 'rb_b',
          sessionId: null,
          atomIds: ['a1', 'a2', 'a3'],
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    expect(metrics.byRepo.get('rb_a')!.fit.citedAtoms).toBe(1);
    expect(metrics.byRepo.get('rb_b')!.fit.citedAtoms).toBe(0);
    expect(metrics.byRepo.get('rb_b')!.fit.servedAtoms).toBe(3);
  });

  it('credits a session once however many citation rows it holds', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ repoBindingId: 'rb_a', sessionId: 's1', atomIds: ['a1'] }),
      ],
      citations: [
        // Two cumulative hook reports from before the merge on write, and a
        // tool call, all naming the same rule.
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a1'],
          occurredAt: recent(),
        },
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    expect(metrics.byRepo.get('rb_a')!.fit.citedAtoms).toBe(1);
  });

  it('drops rows outside the window and reports the most recent use', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          repoBindingId: 'rb_a',
          sessionId: 's1',
          occurredAt: ancient(),
        }),
        retrieval({
          repoBindingId: 'rb_a',
          sessionId: 's2',
          occurredAt: recent(),
        }),
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    expect(metrics.coverage.recalls).toBe(1);
    expect(metrics.byRepo.get('rb_a')!.lastUsedAt).toEqual(recent());
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The DISTINCT half.
  // ───────────────────────────────────────────────────────────────────────────

  it('counts atoms once for the list and once per turn for the average: two units, both kept', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ repoBindingId: 'rb_a', sessionId: 's1', atomIds: ['a1'] }),
        retrieval({ repoBindingId: 'rb_a', sessionId: 's1', atomIds: ['a1'] }),
        retrieval({
          repoBindingId: 'rb_a',
          sessionId: 's1',
          atomIds: ['a1', 'a2'],
        }),
      ],
    });

    const slice = (await computeRepoLoopSlices({ workspaceId: WS })).byRepo.get(
      'rb_a'
    )!;
    expect(slice.fit.servedAtoms).toBe(4);
    expect([...slice.servedAtomIds].sort()).toEqual(['a1', 'a2']);
  });

  it('leaves served-minus-cited computable, and empty cited is a fact not a default', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({
          repoBindingId: 'rb_a',
          sessionId: 's1',
          atomIds: ['a1', 'a2', 'a3'],
        }),
        retrieval({
          repoBindingId: 'rb_b',
          sessionId: 's2',
          atomIds: ['a4', 'a5'],
        }),
      ],
      citations: [
        {
          workspaceId: WS,
          sessionId: 's1',
          citedAtomIds: ['a2'],
          occurredAt: recent(),
        },
        {
          workspaceId: WS,
          sessionId: 's2',
          citedAtomIds: [],
          occurredAt: recent(),
        },
      ],
    });

    const metrics = await computeRepoLoopSlices({ workspaceId: WS });
    const a = metrics.byRepo.get('rb_a')!;
    const b = metrics.byRepo.get('rb_b')!;
    expect([...a.citedAtomIds]).toEqual(['a2']);
    expect(
      a.servedAtomIds.filter((id) => !a.citedAtomIds.includes(id)).sort()
    ).toEqual(['a1', 'a3']);
    expect([...b.citedAtomIds]).toEqual([]);
    expect([...b.servedAtomIds].sort()).toEqual(['a4', 'a5']);
  });

  it('collects the served set on an empty bundle without inventing one', async () => {
    fake = makeFakePrisma({
      retrievals: [
        retrieval({ repoBindingId: 'rb_a', sessionId: 's1', atomIds: [] }),
      ],
    });
    const slice = (await computeRepoLoopSlices({ workspaceId: WS })).byRepo.get(
      'rb_a'
    )!;
    expect(slice.servedAtomIds).toEqual([]);
    expect(slice.citedAtomIds).toEqual([]);
  });
});

describe('the corpus', () => {
  it('sums each direction and ranks the causes biggest first', async () => {
    fake = makeFakePrisma({
      liveAtoms: 641,
      ledger: [
        { type: 'ADMITTED', cause: 'authored', n: BigInt(9) },
        { type: 'RETIRED', cause: 'human', n: BigInt(1) },
        { type: 'RETIRED', cause: 'cap', n: BigInt(3) },
      ],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.corpus.admitted).toBe(9);
    expect(metrics.corpus.retired).toBe(4);
    expect(metrics.corpus.liveAtoms).toBe(641);
    expect(metrics.corpus.retiredByCause.map((c) => c.cause)).toEqual([
      'cap',
      'human',
    ]);
    expect(metrics.corpus.ledgerEmpty).toBe(false);
  });

  it('says the ledger is empty rather than reporting a still week', async () => {
    fake = makeFakePrisma({ liveAtoms: 641, ledger: [], ledgerRowsEver: 0 });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.corpus.ledgerEmpty).toBe(true);
    expect(metrics.corpus.admitted).toBe(0);
    expect(metrics.corpus.liveAtoms).toBe(641);
  });

  it('reports a still week as zeroes once the ledger has history', async () => {
    fake = makeFakePrisma({ liveAtoms: 641, ledger: [], ledgerRowsEver: 12 });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.corpus.ledgerEmpty).toBe(false);
    expect(metrics.corpus.retired).toBe(0);
  });
});

/**
 * Mirror coverage.
 *
 * Every test here pins one of the three things that make the number a
 * measurement rather than a decoration: silence is not corroboration, the
 * buckets partition the corpus, and the ceiling is not the corpus.
 */
describe('mirror coverage', () => {
  const atom = (id: string, over: Partial<AtomRow> = {}): AtomRow => ({
    workspaceId: WS,
    id,
    type: 'convention',
    filePath: null,
    conventionId: null,
    factId: null,
    ...over,
  });
  const check = (
    atomId: string,
    verdict: string,
    over: {
      signalKind?: string;
      checkedAt?: Date;
      authoredBy?: string | null;
    } = {}
  ) => ({
    workspaceId: WS,
    atomId,
    signalKind: over.signalKind ?? 'repo_push',
    verdict,
    checkedAt: over.checkedAt ?? recent(),
    authoredBy: over.authoredBy ?? null,
  });

  it('leaves an untouched atom unchecked, and ages a stale verdict back out', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a'), atom('b'), atom('c')],
      checks: [
        check('a', 'corroborated'),
        // Older than the 7-day window: it must stop counting, or the number
        // holds flat forever and cannot be falsified.
        check('b', 'corroborated', { checkedAt: ancient() }),
      ],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.corroborated).toBe(1);
    expect(mirror.unchecked).toBe(2);
    expect(mirror.liveAtoms).toBe(3);
  });

  it('partitions live atoms exactly, whatever the verdicts say', async () => {
    fake = makeFakePrisma({
      atoms: ['a', 'b', 'c', 'd', 'e'].map((id) => atom(id)),
      checks: [
        check('a', 'corroborated'),
        check('b', 'contradicted'),
        check('c', 'ambiguous'),
      ],
    });
    const { mirror, mirrorByDomain } = await computeLoopMetrics({
      workspaceId: WS,
    });
    expect(mirror).toMatchObject({
      liveAtoms: 5,
      corroborated: 1,
      contradicted: 1,
      inconclusive: 1,
      unchecked: 2,
    });
    const sum =
      mirror.corroborated +
      mirror.contradicted +
      mirror.inconclusive +
      mirror.unchecked;
    expect(sum).toBe(mirror.liveAtoms);
    // …and the split adds back up to the whole, or one of the two is lying.
    const domainLive = mirrorByDomain.reduce((n, d) => n + d.liveAtoms, 0);
    expect(domainLive).toBe(mirror.liveAtoms);
  });

  it('counts an atom once even when two sensors examined it', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a')],
      checks: [
        check('a', 'corroborated', { signalKind: 'repo_push' }),
        check('a', 'contradicted', { signalKind: 'capture_examination' }),
      ],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.liveAtoms).toBe(1);
    expect(mirror.contradicted).toBe(1);
    expect(mirror.corroborated).toBe(0);
    expect(mirror.unchecked).toBe(0);
  });

  it('does not count a GATE-authored verdict as coverage', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a')],
      checks: [check('a', 'corroborated', { authoredBy: 'gate:domain-check' })],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.liveAtoms).toBe(1);
    expect(mirror.corroborated).toBe(0);
    expect(mirror.unchecked).toBe(1);
  });

  it('…while the same verdict from the product IS coverage', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a')],
      checks: [check('a', 'corroborated')],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.corroborated).toBe(1);
    expect(mirror.unchecked).toBe(0);
  });

  it('lets an undecidable verdict block a corroboration, but not a contradiction', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a'), atom('b')],
      checks: [
        check('a', 'ambiguous'),
        check('a', 'corroborated', { signalKind: 'capture_examination' }),
        check('b', 'ambiguous'),
        check('b', 'contradicted', { signalKind: 'capture_examination' }),
      ],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.inconclusive).toBe(1);
    expect(mirror.contradicted).toBe(1);
    expect(mirror.corroborated).toBe(0);
  });

  it('drops a verdict whose atom has been retired', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a'), atom('gone', { reverted: true })],
      checks: [check('a', 'corroborated'), check('gone', 'corroborated')],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.liveAtoms).toBe(1);
    expect(mirror.corroborated).toBe(1);
  });

  it('treats an unrecognised verdict as inconclusive rather than as silence', async () => {
    fake = makeFakePrisma({
      atoms: [atom('a')],
      checks: [check('a', 'something-new')],
    });
    const { mirror } = await computeLoopMetrics({ workspaceId: WS });
    expect(mirror.inconclusive).toBe(1);
    expect(mirror.unchecked).toBe(0);
  });

  it('never computes reachability on the request path', async () => {
    fake = makeFakePrisma({ atoms: [atom('a')] });
    const { mirror, mirrorByDomain } = await computeLoopMetrics({
      workspaceId: WS,
    });
    expect(mirror.reachable).toBeNull();
    expect(mirrorByDomain.every((d) => d.reachable === null)).toBe(true);
  });

  it('counts only atoms a repo signal could ever reach', async () => {
    fake = makeFakePrisma({
      atoms: [
        atom('names-a-file', {
          body: {
            body: 'always run packages/backend/src/app.ts before deploy',
          },
        }),
        atom('too-shallow', { body: { body: 'see README.md for setup' } }),
        atom('pure-prose', { body: { body: 'never ship on a Friday' } }),
        atom('archived', {
          reverted: true,
          body: { body: 'packages/backend/src/gone.ts is the entry point' },
        }),
      ],
    });
    const reach = await computeCorpusReachability(WS);
    expect(reach.liveAtoms).toBe(3);
    expect(reach.reachable).toBe(1);
    expect(reach.byDomain.reduce((n, d) => n + d.liveAtoms, 0)).toBe(3);
    expect(reach.byDomain.reduce((n, d) => n + d.reachable, 0)).toBe(1);
  });

  it('reads every atom across batch boundaries', async () => {
    const many = Array.from({ length: 450 }, (_, i) =>
      atom(`a${String(i).padStart(4, '0')}`, {
        body: { body: `see packages/backend/src/file${i}.ts` },
      })
    );
    fake = makeFakePrisma({ atoms: many });
    const reach = await computeCorpusReachability(WS);
    expect(reach.liveAtoms).toBe(450);
    expect(reach.reachable).toBe(450);
  });
});

describe('write spend', () => {
  const spendRow = (
    operation: string,
    cost: number | null,
    over: { totalTokens?: number; createdAt?: Date } = {}
  ) => ({
    workspaceId: WS,
    operation,
    cost,
    totalTokens: over.totalTokens ?? 600,
    createdAt: over.createdAt ?? recent(),
  });
  const recall = (sessionId: string, atomIds: string[]): RetrievalRow =>
    retrieval({ sessionId, atomIds });
  const cited = (sessionId: string, citedAtomIds: string[]): CitationRow => ({
    workspaceId: WS,
    sessionId,
    citedAtomIds,
    occurredAt: recent(),
  });

  it('divides cents by distinct atoms and reports dollars', async () => {
    fake = makeFakePrisma({
      retrievals: [recall('s1', ['a', 'b'])],
      citations: [cited('s1', ['a', 'b'])],
      spend: [spendRow('contradiction', 20), spendRow('connector_distill', 30)],
    });
    const { spend } = await computeLoopMetrics({ workspaceId: WS });
    expect(spend.writeSpendCents).toBe(50);
    expect(spend.writeSpendUsd).toBeCloseTo(0.5, 9);
    expect(spend.citedAtoms).toBe(2);
    expect(spend.costPerCitedAtomUsd).toBeCloseTo(0.25, 9);
  });

  it('counts an atom cited in three sessions once, while `fit` counts it three times', async () => {
    fake = makeFakePrisma({
      retrievals: [
        recall('s1', ['a']),
        recall('s2', ['a']),
        recall('s3', ['a']),
      ],
      citations: [cited('s1', ['a']), cited('s2', ['a']), cited('s3', ['a'])],
      spend: [spendRow('contradiction', 9)],
    });
    const { spend, fit } = await computeLoopMetrics({ workspaceId: WS });
    expect(fit.citedAtoms).toBe(3);
    expect(spend.citedAtoms).toBe(1);
    // …and the money follows the distinct one: 9¢ bought ONE used atom.
    expect(spend.costPerCitedAtomUsd).toBeCloseTo(0.09, 9);
  });

  it('returns null when the corpus was bought and never cited', async () => {
    fake = makeFakePrisma({
      retrievals: [recall('s1', ['a'])],
      citations: [],
      spend: [spendRow('connector_distill', 3.19)],
    });
    const { spend } = await computeLoopMetrics({ workspaceId: WS });
    expect(spend.writeSpendCents).toBeCloseTo(3.19, 9);
    expect(spend.citedAtoms).toBe(0);
    expect(spend.costPerCitedAtomUsd).toBeNull();
  });

  it('excludes inference spend, however large', async () => {
    fake = makeFakePrisma({
      retrievals: [recall('s1', ['a'])],
      citations: [cited('s1', ['a'])],
      spend: [
        spendRow('contradiction', 5),
        spendRow('agent_completion', 462),
        spendRow('context_ask', 16),
        spendRow('dashboard_insight', 8),
      ],
    });
    const { spend } = await computeLoopMetrics({ workspaceId: WS });
    expect(spend.writeSpendCents).toBe(5);
    expect(spend.spendRows).toBe(1);
  });

  it('counts rows that carry tokens and no price', async () => {
    fake = makeFakePrisma({
      retrievals: [recall('s1', ['a'])],
      citations: [cited('s1', ['a'])],
      spend: [
        spendRow('connector_distill', 0, { totalTokens: 563 }),
        spendRow('connector_distill', null, { totalTokens: 563 }),
        spendRow('connector_distill', 0.05, { totalTokens: 563 }),
        spendRow('connector_distill', 0, { totalTokens: 0 }),
      ],
    });
    const { spend } = await computeLoopMetrics({ workspaceId: WS });
    expect(spend.spendRows).toBe(4);
    expect(spend.unpricedRows).toBe(2);
    expect(spend.writeSpendCents).toBeCloseTo(0.05, 9);
  });

  it('drops spend older than the window', async () => {
    fake = makeFakePrisma({
      retrievals: [recall('s1', ['a'])],
      citations: [cited('s1', ['a'])],
      spend: [
        spendRow('contradiction', 7),
        spendRow('contradiction', 700, { createdAt: ancient() }),
      ],
    });
    const { spend } = await computeLoopMetrics({ workspaceId: WS });
    expect(spend.writeSpendCents).toBe(7);
  });

  it('cannot count a citation from a session that never recalled in the window', async () => {
    fake = makeFakePrisma({
      retrievals: [recall('s1', ['a'])],
      citations: [cited('s1', ['a']), cited('s_other', ['b', 'c'])],
      spend: [spendRow('contradiction', 6)],
    });
    const { spend, fit } = await computeLoopMetrics({ workspaceId: WS });
    expect(spend.citedAtoms).toBe(1);
    expect(fit.citedAtoms).toBe(1);
  });
});

describe('computeLoopMetrics: the citation-prompt arm', () => {
  /** Both rows are on an asked surface, at an asked moment. Only the arm differs. */
  const seed = () => ({
    retrievals: [
      retrieval({ sessionId: 'asked', atomIds: ['a1', 'a2'] }),
      retrieval({ sessionId: 'unasked', atomIds: ['a3', 'a4'] }),
    ],
    citations: [
      {
        workspaceId: WS,
        sessionId: 'asked',
        citedAtomIds: ['a1'],
        occurredAt: recent(),
      },
    ],
  });

  beforeEach(() => {
    citationPromptShownAt.mockImplementation(
      (sessionId: string | null) => sessionId === 'asked'
    );
  });

  it('keeps a never-asked session out of the Used denominator', async () => {
    fake = makeFakePrisma(seed());
    const { fit, fitAsked } = await computeLoopMetrics({ workspaceId: WS });

    expect(fit.servedAtoms).toBe(4);
    // …but only the asked session's two could ever have been named back.
    // 1 of 2 (50%), never 1 of 4 (25%), which is the reading that made the page
    // say "your rules are dead weight" about rules nobody was asked to cite.
    expect(fitAsked).not.toBeNull();
    expect(fitAsked!.servedAtoms).toBe(2);
    expect(fitAsked!.citedAtoms).toBe(1);
    expect(fitAsked!.bundles).toBe(1);
  });

  it('is asked the row’s OWN session and moment, never the surface’s', async () => {
    fake = makeFakePrisma(seed());
    await computeLoopMetrics({ workspaceId: WS });

    const seen = citationPromptShownAt.mock.calls.map(
      ([sessionId]) => sessionId
    );
    expect(seen).toEqual(expect.arrayContaining(['asked', 'unasked']));
    for (const [, occurredAt] of citationPromptShownAt.mock.calls) {
      expect(occurredAt).toBeInstanceOf(Date);
    }
  });

  it('reports `no return leg` when EVERY session in the window went unasked', async () => {
    citationPromptShownAt.mockReturnValue(false);
    fake = makeFakePrisma(seed());
    const { fitAsked, bySurface } = await computeLoopMetrics({
      workspaceId: WS,
    });

    expect(fitAsked).toBeNull();
    expect(bySurface.every((s) => !s.citationAsked)).toBe(true);
  });

  it('carries the same rule into the per-repo slices', async () => {
    fake = makeFakePrisma({
      ...seed(),
      retrievals: [
        retrieval({
          sessionId: 'asked',
          atomIds: ['a1', 'a2'],
          repoBindingId: 'rb_1',
        }),
        retrieval({
          sessionId: 'unasked',
          atomIds: ['a3', 'a4'],
          repoBindingId: 'rb_1',
        }),
      ],
    });
    const slice = (await computeRepoLoopSlices({ workspaceId: WS })).byRepo.get(
      'rb_1'
    )!;

    // The two passes compute this independently; the class of bug worth a test
    // is the two of them disagreeing about what a denominator admits.
    expect(slice.fit.servedAtoms).toBe(4);
    expect(slice.fitAsked).not.toBeNull();
    expect(slice.fitAsked!.servedAtoms).toBe(2);
  });
});

describe('computeLoopMetrics: LoopRecall.cited', () => {
  const citation = (
    sessionId: string,
    citedAtomIds: string[]
  ): CitationRow => ({
    workspaceId: WS,
    sessionId,
    citedAtomIds,
    occurredAt: recent(),
  });

  it('counts a session once however many rules it named', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['a1', 'a2', 'a3'] })],
      citations: [citation('s1', ['a1', 'a2', 'a3'])],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.recall.cited).toBe(1);
    // The atom grain still says three, and both are on the page. The point is
    // that they answer different questions, not that one replaces the other.
    expect(metrics.fit.citedAtoms).toBe(3);
  });

  it('does not count a session whose citation resolved to no atoms', async () => {
    fake = makeFakePrisma({
      retrievals: [retrieval({ sessionId: 's1', atomIds: ['a1'] })],
      citations: [citation('s1', [])],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.recall.cited).toBe(0);
  });

  it('is not moved by a session asking many times', async () => {
    fake = makeFakePrisma({
      retrievals: [
        ...Array.from({ length: 6 }, () =>
          retrieval({ sessionId: 'busy', atomIds: ['a1', 'a2', 'a3'] })
        ),
        ...Array.from({ length: 5 }, (_unused, i) =>
          retrieval({ sessionId: `quiet_${i}`, atomIds: ['a1'] })
        ),
      ],
      citations: [citation('busy', ['a1'])],
    });
    const metrics = await computeLoopMetrics({ workspaceId: WS });
    expect(metrics.recall.served).toBe(6);
    expect(metrics.recall.cited).toBe(1);
    expect(metrics.fit.servedAtoms).toBe(23);
    expect(metrics.fit.citedAtoms).toBe(1);
  });
});
