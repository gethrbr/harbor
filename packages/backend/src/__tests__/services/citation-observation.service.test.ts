jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import logger from '@/lib/utils/logger';
import {
  MIXED_SURFACE,
  UNKNOWN_ATOM_TYPE,
  atomFeatureKey,
  buildObservations,
  collectCitationObservations,
  joinSessionOnceCitationLands,
  type ObservationAtomFeature,
  type ObservationCitationRow,
  type ObservationRetrievalRow,
} from '@/services/citation-observation.service';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

const WS = 'ws_obs';
const SESSION = 'chat-abc';

const T0 = new Date('2026-08-03T10:00:00.000Z');
const T1 = new Date('2026-08-03T10:05:00.000Z');

function citation(
  over: Partial<ObservationCitationRow> = {}
): ObservationCitationRow {
  return {
    workspaceId: WS,
    sessionId: SESSION,
    citedAtomIds: [],
    promptShown: true,
    surface: 'MCP_TOOL',
    occurredAt: T1,
    ...over,
  };
}

function bundle(
  over: Partial<ObservationRetrievalRow> = {}
): ObservationRetrievalRow {
  return {
    workspaceId: WS,
    sessionId: SESSION,
    atomIds: ['a1', 'a2'],
    ordinals: [1, 2],
    // Empty by default, as on a row written without ranks. Cases that care about
    // the rank set it explicitly, so the baseline reads `retrievalRank: null`
    // rather than a quietly back-filled one.
    ranks: [],
    queryTokens: ['prisma', 'migration'],
    occurredAt: T0,
    ...over,
  };
}

const FEATURES = new Map<string, ObservationAtomFeature>([
  [atomFeatureKey(WS, 'a1'), { type: 'convention', tags: ['prisma'] }],
  [atomFeatureKey(WS, 'a2'), { type: STORED_FACT_ATOM_TYPE, tags: ['acme'] }],
  [atomFeatureKey(WS, 'a3'), { type: 'doc', tags: [] }],
]);

const build = (args: {
  citations: ObservationCitationRow[];
  retrievals: ObservationRetrievalRow[];
  alwaysOn?: string[];
}) =>
  buildObservations({
    citations: args.citations,
    retrievals: args.retrievals,
    atomFeatures: FEATURES,
    alwaysOnAtomKeys: new Set(
      (args.alwaysOn ?? []).map((id) => atomFeatureKey(WS, id))
    ),
  });

describe('buildObservations: attribution', () => {
  it('attributes a re-served atom to the FIRST bundle, and counts the re-serves', () => {
    const drafts = build({
      citations: [citation({ citedAtomIds: ['a1'] })],
      retrievals: [
        bundle({ atomIds: ['a1'], ordinals: [1], queryTokens: ['first'] }),
        bundle({
          atomIds: ['a9', 'a1'],
          ordinals: [2, 1],
          queryTokens: ['second', 'query'],
          occurredAt: T1,
        }),
      ],
    });

    const a1 = drafts.find((d) => d.atomId === 'a1');
    expect(a1).toBeDefined();
    expect(a1?.queryTokens).toEqual(['first']);
    expect(a1?.bundleSize).toBe(1);
    expect(a1?.rankInBundle).toBe(0);
    expect(a1?.serveCount).toBe(2);
    expect(a1?.occurredAt).toEqual(T0);
  });

  it('orders bundles by time, not by the order the rows arrived', () => {
    const drafts = build({
      citations: [citation()],
      retrievals: [
        // The LATER bundle first in the array.
        bundle({
          atomIds: ['a1'],
          ordinals: [5],
          queryTokens: ['late'],
          occurredAt: T1,
        }),
        bundle({ atomIds: ['a1'], ordinals: [1], queryTokens: ['early'] }),
      ],
    });
    expect(drafts.find((d) => d.atomId === 'a1')?.queryTokens).toEqual([
      'early',
    ]);
  });

  it('records rankInBundle as the BUNDLE INDEX, not the session ordinal', () => {
    const drafts = build({
      citations: [citation()],
      retrievals: [
        bundle({ atomIds: ['a1', 'a2', 'a3'], ordinals: [7, 8, 9] }),
      ],
    });
    expect(
      drafts.map((d) => [d.atomId, d.rankInBundle, d.ordinal]).sort()
    ).toEqual([
      ['a1', 0, 7],
      ['a2', 1, 8],
      ['a3', 2, 9],
    ]);
  });
});

describe('buildObservations: labels', () => {
  it('unions cited atoms across a session’s reports', () => {
    const drafts = build({
      citations: [
        citation({ citedAtomIds: ['a1'] }), // mid-session
        citation({ citedAtomIds: ['a2'] }), // close row
      ],
      retrievals: [bundle()],
    });
    expect(drafts.every((d) => d.cited)).toBe(true);
    expect(drafts.every((d) => d.sessionCitedAny)).toBe(true);
  });

  // A ceremonial citation kept a useless atom over the
  // suppression bar. The agent's own "noise" is the stronger word.
  it('files an atom the agent called noise as not cited, even when it also cited it', () => {
    const drafts = build({
      citations: [
        citation({ citedAtomIds: ['a1', 'a2'] }), // mid-session: cites both
        citation({ citedAtomIds: [], noiseAtomIds: ['a2'] }), // close: a2 was noise
      ],
      retrievals: [bundle()],
    });
    const byId = new Map(drafts.map((d) => [d.atomId, d]));
    expect(byId.get('a1')?.cited).toBe(true);
    expect(byId.get('a2')?.cited).toBe(false);
    expect(byId.get('a2')?.sessionCitedAny).toBe(true);
  });

  it('reads a session whose only citation was noise as citing nothing', () => {
    const drafts = build({
      citations: [citation({ citedAtomIds: ['a1'], noiseAtomIds: ['a1'] })],
      retrievals: [bundle()],
    });
    expect(drafts.every((d) => !d.cited)).toBe(true);
    expect(drafts.every((d) => !d.sessionCitedAny)).toBe(true);
  });

  it('marks a silent session as attention-unproven rather than dropping it', () => {
    const drafts = build({
      citations: [citation({ citedAtomIds: [] })],
      retrievals: [bundle()],
    });
    expect(drafts).toHaveLength(2);
    expect(drafts.every((d) => d.cited)).toBe(false);
    expect(drafts.every((d) => d.sessionCitedAny)).toBe(false);
  });

  it('observes NOTHING for a session that produced no citation report', () => {
    expect(build({ citations: [], retrievals: [bundle()] })).toEqual([]);
  });

  it('records MIXED when a session’s reports disagree about the surface', () => {
    // An anomaly diagnosed earlier. Preserved rather than resolved:
    // crediting one surface with the other's work would hide it.
    const drafts = build({
      citations: [
        citation({ surface: 'MCP_TOOL' }),
        citation({ surface: 'HOOK_SCRAPE' }),
      ],
      retrievals: [bundle()],
    });
    expect(drafts.every((d) => d.surface === MIXED_SURFACE)).toBe(true);
  });
});

describe('buildObservations: features', () => {
  it('records always-on atoms rather than filtering them out', () => {
    const drafts = build({
      citations: [citation()],
      retrievals: [bundle()],
      alwaysOn: ['a1'],
    });
    expect(drafts.find((d) => d.atomId === 'a1')?.alwaysOn).toBe(true);
    expect(drafts.find((d) => d.atomId === 'a2')?.alwaysOn).toBe(false);
  });

  it('keeps an atom whose features are gone, typed as unknown', () => {
    const drafts = build({
      citations: [citation()],
      retrievals: [bundle({ atomIds: ['gone'], ordinals: [1] })],
    });
    // Dropping it would bias the sample toward atoms that still exist; the
    // rank and bundle-size dimensions are still valid for it.
    expect(drafts[0].atomType).toBe(UNKNOWN_ATOM_TYPE);
    expect(drafts[0].atomTags).toEqual([]);
  });

  it('drops the numbering for a row whose ordinals do not pair, keeping the atoms', () => {
    // Same rule as `buildOrdinalIndex`: pairing across a mismatch would attach
    // `#7` to whichever atom sits at that offset.
    const drafts = build({
      citations: [citation()],
      retrievals: [bundle({ atomIds: ['a1', 'a2'], ordinals: [1] })],
    });
    expect(drafts).toHaveLength(2);
    expect(drafts.every((d) => d.ordinal === null)).toBe(true);
    expect(drafts.map((d) => d.rankInBundle).sort()).toEqual([0, 1]);
  });

  it('reads the top retrieved atom as rank 0 even behind an always-on prefix', () => {
    const drafts = build({
      citations: [citation()],
      retrievals: [
        bundle({
          atomIds: ['a1', 'a2', 'a3'],
          ordinals: [1, 2, 3],
          // What `buildContextForRun` emits: `-1` for the force-include.
          ranks: [-1, 0, 1],
        }),
      ],
      alwaysOn: ['a1'],
    });

    const byId = new Map(drafts.map((d) => [d.atomId, d]));
    // The confound, in one line: the index says 1, the rank says 0.
    expect(byId.get('a2')?.rankInBundle).toBe(1);
    expect(byId.get('a2')?.retrievalRank).toBe(0);
    expect(byId.get('a3')?.retrievalRank).toBe(1);
    expect(byId.get('a1')?.retrievalRank).toBeNull();
  });

  it('leaves the rank NULL on a serving row written before the column', () => {
    // Not back-fillable: the scores lived only on the response, and
    // `session_retrieval_logs` prunes at 7 days. NULL is the honest reading and
    // `fitCitationPrior` excludes it rather than bucketing it as rank 0.
    const drafts = build({
      citations: [citation()],
      retrievals: [bundle({ atomIds: ['a1', 'a2'], ordinals: [1, 2] })],
    });
    expect(drafts.every((d) => d.retrievalRank === null)).toBe(true);
    // …while the position feature is unchanged, so the pre-rank sample stays
    // readable in its own terms.
    expect(drafts.map((d) => d.rankInBundle).sort()).toEqual([0, 1]);
  });

  it('classifies the query from the recorded tokens', () => {
    const drafts = build({
      citations: [citation()],
      retrievals: [
        bundle({ queryTokens: ['button', 'component', 'prisma', 'migration'] }),
      ],
    });
    expect(drafts[0].queryClasses).toEqual(
      expect.arrayContaining(['style', 'code', 'tool'])
    );
  });
});

describe('buildObservations: what it refuses to observe', () => {
  it('skips a bundle with no recorded query', () => {
    // No features. Admitting it would file every unclassifiable recall into one
    // bucket and dilute every cell that shares it.
    expect(
      build({
        citations: [citation()],
        retrievals: [bundle({ queryTokens: [] })],
      })
    ).toEqual([]);
  });

  it('skips an EMPTY recall', () => {
    expect(
      build({
        citations: [citation()],
        retrievals: [bundle({ atomIds: [], ordinals: [] })],
      })
    ).toEqual([]);
  });

  it('does not cross sessions, or workspaces', () => {
    const drafts = build({
      citations: [citation({ citedAtomIds: ['a1'] })],
      retrievals: [
        bundle({ sessionId: 'some-other-session' }),
        bundle({ workspaceId: 'ws_other' }),
      ],
    });
    expect(drafts).toEqual([]);
  });
});

describe('collectCitationObservations: the session-scoped run', () => {
  const findManyCitations = jest.fn();

  const stubPrisma = () =>
    ({
      sessionCitation: { findMany: findManyCitations },
      sessionRetrievalLog: { findMany: jest.fn().mockResolvedValue([]) },
      kgAtom: { findMany: jest.fn().mockResolvedValue([]) },
      citationObservation: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
      },
      convention: { findMany: jest.fn().mockResolvedValue([]) },
    }) as unknown as Parameters<typeof collectCitationObservations>[0];

  beforeEach(() => {
    findManyCitations.mockReset().mockResolvedValue([]);
  });

  it('narrows on BOTH halves of the session key, never the id alone', async () => {
    await collectCitationObservations(stubPrisma(), {
      session: { workspaceId: WS, sessionId: SESSION },
    });

    const where = findManyCitations.mock.calls[0]![0].where;
    expect(where.workspaceId).toBe(WS);
    expect(where.sessionId).toBe(SESSION);
  });

  it("reads the agent's noise with the citations, so the join can apply it", async () => {
    await collectCitationObservations(stubPrisma());

    const select = findManyCitations.mock.calls[0]![0].select;
    expect(select).toMatchObject({ citedAtomIds: true, noiseAtomIds: true });
  });

  it('is the same read, unnarrowed, when no session is named: the nightly pass', async () => {
    await collectCitationObservations(stubPrisma());

    const where = findManyCitations.mock.calls[0]![0].where;
    expect(where.workspaceId).toBeUndefined();
    expect(where.sessionId).toBeUndefined();
    // The window is still the join's own, so a session-scoped call cannot
    // silently become a wider or narrower read of history than the job's.
    expect(where.occurredAt.gte).toBeInstanceOf(Date);
  });

  it('reports an honest empty rather than throwing when the session filed nothing', async () => {
    const summary = await collectCitationObservations(stubPrisma(), {
      session: { workspaceId: WS, sessionId: 'never-reported' },
    });

    expect(summary).toEqual({
      citationRows: 0,
      sessions: 0,
      drafts: 0,
      created: 0,
      updated: 0,
    });
  });
});

describe('joinSessionOnceCitationLands: the ordering guarantee', () => {
  const findManyCitations = jest.fn();

  const stubPrisma = () =>
    ({
      sessionCitation: { findMany: findManyCitations },
      sessionRetrievalLog: { findMany: jest.fn().mockResolvedValue([]) },
      kgAtom: { findMany: jest.fn().mockResolvedValue([]) },
      citationObservation: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
      },
      convention: { findMany: jest.fn().mockResolvedValue([]) },
    }) as unknown as Parameters<typeof collectCitationObservations>[0];

  /** Let every already-queued microtask run, without advancing timers. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    findManyCitations.mockReset().mockResolvedValue([]);
    (logger.warn as jest.Mock).mockClear();
  });

  it('does NOT read the citation row until the write that creates it resolves', async () => {
    let land!: () => void;
    const citationWrite = new Promise<void>((resolve) => {
      land = resolve;
    });

    joinSessionOnceCitationLands(stubPrisma(), citationWrite, {
      workspaceId: WS,
      sessionId: SESSION,
    });
    await settle();

    expect(findManyCitations).not.toHaveBeenCalled();

    land();
    await settle();
    expect(findManyCitations).toHaveBeenCalledTimes(1);
  });

  it('narrows the join it finally runs to that one session', async () => {
    joinSessionOnceCitationLands(stubPrisma(), Promise.resolve(), {
      workspaceId: WS,
      sessionId: SESSION,
    });
    await settle();

    const where = findManyCitations.mock.calls[0]![0].where;
    expect(where.workspaceId).toBe(WS);
    expect(where.sessionId).toBe(SESSION);
  });

  it('skips the join when the citation write fails, the same silence 04:35 would produce', async () => {
    joinSessionOnceCitationLands(
      stubPrisma(),
      Promise.reject(new Error('citation write failed')),
      { workspaceId: WS, sessionId: SESSION }
    );
    await settle();

    // No citation row exists, so the nightly pass would observe nothing either.
    // Joining anyway would manufacture `sessionCitedAny: false` rows for a
    // session that never got to report.
    expect(findManyCitations).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('never rejects: a measurement must not surface as a failed ask', async () => {
    findManyCitations.mockRejectedValue(new Error('database is on fire'));

    expect(() =>
      joinSessionOnceCitationLands(stubPrisma(), Promise.resolve(), {
        workspaceId: WS,
        sessionId: SESSION,
      })
    ).not.toThrow();
    await settle();

    expect(logger.warn).toHaveBeenCalled();
  });
});
