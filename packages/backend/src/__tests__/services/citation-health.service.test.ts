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

import { type CounterSample } from '@/lib/utils/metrics.util';
import {
  CITATION_GATE,
  CITATION_REGIME_BOUNDARY,
  type CitationRow,
  computeSpread,
  computeStats,
  evaluateCitationGate,
  getCitationLiveness,
  getCitationSoakReport,
  rollupSessions,
  verdictAgainstThreshold,
  wilsonInterval,
} from '@/services/citation-health.service';

const POST_BOUNDARY = new Date('2026-07-31T12:00:00.000Z');
const PRE_BOUNDARY = new Date('2026-07-28T12:00:00.000Z');
const POST_FLIP = new Date('2026-08-27T12:00:00.000Z');

function row(over: Partial<CitationRow> = {}): CitationRow {
  return {
    sessionId: 'sess_1',
    servedAtomIds: ['a', 'b', 'c', 'd'],
    citedAtomIds: ['a'],
    citedRawCount: 1,
    droppedCount: 0,
    surface: 'MCP_TOOL',
    promptShown: true,
    occurredAt: POST_BOUNDARY,
    ...over,
  };
}

/** Build `n` sessions, `citedOf` of them citing `cited`-of-4 served atoms. */
function sessions(
  n: number,
  citing: number,
  citedPerSession = 1,
  over: Partial<CitationRow> = {}
): CitationRow[] {
  return Array.from({ length: n }, (_, i) =>
    row({
      sessionId: `sess_${i}`,
      citedAtomIds:
        i < citing ? ['a', 'b', 'c', 'd'].slice(0, citedPerSession) : [],
      citedRawCount: i < citing ? citedPerSession : 0,
      ...over,
    })
  );
}

describe('rollupSessions: the unit is the session, not the row', () => {
  it('collapses a session that reported several times into ONE session', () => {
    // The live shape: two mid-session tool citations, then the close report.
    // Counting rows would call this three sessions and treble its weight.
    const rolled = rollupSessions([
      row({ servedAtomIds: ['a', 'b'], citedAtomIds: ['a'] }),
      row({ servedAtomIds: ['a', 'b', 'c'], citedAtomIds: ['b'] }),
      row({
        servedAtomIds: ['a', 'b', 'c', 'd'],
        citedAtomIds: ['a'],
        surface: 'HOOK_SCRAPE',
      }),
    ]);

    expect(rolled).toHaveLength(1);
    expect([...rolled[0].served].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect([...rolled[0].cited].sort()).toEqual(['a', 'b']);
    expect([...rolled[0].surfaces].sort()).toEqual(['HOOK_SCRAPE', 'MCP_TOOL']);
  });

  it('sums raw and dropped counts across a session’s rows', () => {
    const rolled = rollupSessions([
      row({ citedRawCount: 3, droppedCount: 1 }),
      row({ citedRawCount: 2, droppedCount: 2 }),
    ]);
    expect(rolled[0].rawCount).toBe(5);
    expect(rolled[0].droppedCount).toBe(3);
  });

  it('ignores a surface value it does not recognise rather than trusting it', () => {
    const rolled = rollupSessions([row({ surface: 'SOMETHING_ELSE' })]);
    expect(rolled[0].surfaces.size).toBe(0);
  });
});

describe('computeStats', () => {
  it('rates by session and medians the ratio two ways', () => {
    // 4 sessions, 2 cite. Each served 4 atoms; the citing ones cite 1 and 2.
    const stats = computeStats(
      rollupSessions([
        row({ sessionId: 's1', citedAtomIds: ['a'], citedRawCount: 1 }),
        row({ sessionId: 's2', citedAtomIds: ['a', 'b'], citedRawCount: 2 }),
        row({ sessionId: 's3', citedAtomIds: [], citedRawCount: 0 }),
        row({ sessionId: 's4', citedAtomIds: [], citedRawCount: 0 }),
      ])
    );

    expect(stats.sessions).toBe(4);
    expect(stats.sessionsCited).toBe(2);
    expect(stats.citationRate).toBe(0.5);
    // citing-only: median(0.25, 0.5) = 0.375
    expect(stats.medianRatioAmongCiting).toBeCloseTo(0.375);
    // all: median(0, 0, 0.25, 0.5) = 0.125
    expect(stats.medianRatioAll).toBeCloseTo(0.125);
  });

  it('reports the drop rate over what the client SENT, not what resolved', () => {
    const stats = computeStats(
      rollupSessions([
        row({ sessionId: 's1', citedRawCount: 4, droppedCount: 1 }),
        row({ sessionId: 's2', citedRawCount: 6, droppedCount: 1 }),
      ])
    );
    expect(stats.dropRate).toBeCloseTo(2 / 10);
  });

  it('returns nulls rather than NaN on an empty slice', () => {
    const stats = computeStats([]);
    expect(stats.citationRate).toBeNull();
    expect(stats.medianRatioAmongCiting).toBeNull();
    expect(stats.dropRate).toBeNull();
  });
});

describe('evaluateCitationGate', () => {
  it('is INSUFFICIENT_DATA below the session floor, however good the rate', () => {
    // The expensive error: a perfect-looking rate on 12 sessions greenlighting
    // a change to what `confidence` means graph-wide.
    const verdict = evaluateCitationGate(
      computeStats(rollupSessions(sessions(12, 12, 2)))
    );
    expect(verdict.verdict).toBe('INSUFFICIENT_DATA');
    expect(verdict.reasons[0]).toContain(`12/${CITATION_GATE.minSessions}`);
  });

  it('PASSes when both conditions hold at ≥200 sessions', () => {
    // 200 sessions, 120 cite (60%), each citing 2 of 4 served, so ratio 0.5.
    const verdict = evaluateCitationGate(
      computeStats(rollupSessions(sessions(200, 120, 2)))
    );
    expect(verdict).toEqual({ verdict: 'PASS', reasons: [] });
  });

  it('FAILs on a low citation rate', () => {
    const verdict = evaluateCitationGate(
      computeStats(rollupSessions(sessions(200, 40, 2)))
    );
    expect(verdict.verdict).toBe('FAIL');
    expect(verdict.reasons.join(' ')).toContain('citation rate');
  });

  it('FAILs when the agent echoes the whole block back', () => {
    // Every citing session cites all 4 of its 4 served atoms, so ratio 1.0.
    // Equally fatal to acting on citations as nobody citing, and easy to mistake for health.
    const verdict = evaluateCitationGate(
      computeStats(rollupSessions(sessions(200, 160, 4)))
    );
    expect(verdict.verdict).toBe('FAIL');
    expect(verdict.reasons.join(' ')).toContain('∉');
  });

  it('PASSes as soon as the CI clears 40%, well under 200 sessions', () => {
    const stats = computeStats(rollupSessions(sessions(52, 28, 2)));
    expect(stats.rateVerdict).toBe('ABOVE');
    expect(evaluateCitationGate(stats)).toEqual({
      verdict: 'PASS',
      reasons: [],
    });
  });

  it('keeps soaking while the CI straddles 40%, even well above the floor', () => {
    const stats = computeStats(rollupSessions(sessions(52, 23, 2)));
    expect(stats.rateVerdict).toBe('UNDECIDED');
    const verdict = evaluateCitationGate(stats);
    expect(verdict.verdict).toBe('INSUFFICIENT_DATA');
    expect(verdict.reasons.join(' ')).toContain('straddles');
  });

  it('FAILs early too: a decided-below interval does not wait for 200 either', () => {
    // The rule has to cut both ways, or it is just a lower bar. 8/40 = 20%,
    // CI entirely below 40%, decided at 40 sessions.
    const stats = computeStats(rollupSessions(sessions(40, 8, 2)));
    expect(stats.rateVerdict).toBe('BELOW');
    const verdict = evaluateCitationGate(stats);
    expect(verdict.verdict).toBe('FAIL');
    expect(verdict.reasons.join(' ')).toContain('entirely BELOW');
  });

  it('falls back to the point estimate at the cap, and says that is what happened', () => {
    const stats = computeStats(rollupSessions(sessions(200, 79, 2)));
    expect(stats.rateVerdict).toBe('UNDECIDED');
    const verdict = evaluateCitationGate(stats);
    expect(verdict.verdict).toBe('FAIL');
    expect(verdict.reasons.join(' ')).toContain('POINT ESTIMATE');
  });

  it('gates on the CITING median: the all-sessions median is unsatisfiable at the gate’s own floor', () => {
    // Exactly the gate's minimum rate: 40% cite, each 2-of-4, so citing median 0.5.
    // 60% of sessions sit at 0, so the ALL-sessions median is 0 by arithmetic
    // and could never land in (0.1, 0.8). Gating on it would make the two
    // conditions jointly impossible anywhere in [40%, 50%].
    const stats = computeStats(rollupSessions(sessions(200, 80, 2)));
    expect(stats.medianRatioAll).toBe(0);
    expect(stats.medianRatioAmongCiting).toBeCloseTo(0.5);
    expect(evaluateCitationGate(stats).verdict).toBe('PASS');
  });
});

describe('wilsonInterval: a threshold gate cannot be read off a point estimate', () => {
  it('reproduces the two readings that decided the question opposite ways at the SAME rate', () => {
    // 20.8% on 48 sessions is decided below the 40% bar; 45.0% on 20 decides
    // nothing. A point estimate alone cannot tell those two apart.
    const pooled = wilsonInterval(10, 48)!;
    expect(pooled[0]).toBeCloseTo(0.117, 2);
    expect(pooled[1]).toBeCloseTo(0.343, 2);
    expect(verdictAgainstThreshold(pooled)).toBe('BELOW');

    const arm = wilsonInterval(9, 20)!;
    expect(arm[0]).toBeCloseTo(0.258, 2);
    expect(arm[1]).toBeCloseTo(0.658, 2);
    expect(verdictAgainstThreshold(arm)).toBe('UNDECIDED');
  });

  it('stays inside [0,1] at the extremes, where the normal approximation does not', () => {
    // 0/5 under a normal approximation gives a NEGATIVE lower bound, which would
    // print as a rate range no proportion can occupy.
    const none = wilsonInterval(0, 5)!;
    expect(none[0]).toBeCloseTo(0, 10);
    expect(none[0]).toBeGreaterThanOrEqual(0);
    expect(none[1]).toBeLessThan(1);
    const all = wilsonInterval(5, 5)!;
    expect(all[0]).toBeGreaterThan(0);
    expect(all[1]).toBe(1);
  });

  it('is null: not zero: with no sessions', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    expect(verdictAgainstThreshold(null)).toBe('NO_DATA');
  });

  it('narrows toward the point estimate as n grows, and only then decides', () => {
    const small = wilsonInterval(24, 48)!;
    const large = wilsonInterval(240, 480)!;
    expect(verdictAgainstThreshold(small)).toBe('UNDECIDED');
    expect(verdictAgainstThreshold(large)).toBe('ABOVE');
  });
});

describe('the regime boundary: rows from before and after the drain-stamping change must not pool', () => {
  it('keys a session on its EARLIEST row, so a straddling session counts as PRE', () => {
    // Conservative on purpose: a session that opened before the boundary was
    // served under the old drain, so its later citations resolved against a
    // served set that may already have been fragmented.
    const rolled = rollupSessions([
      row({ sessionId: 's1', occurredAt: POST_BOUNDARY }),
      row({ sessionId: 's1', occurredAt: PRE_BOUNDARY }),
    ]);
    expect(rolled).toHaveLength(1);
    expect(rolled[0].firstOccurredAt).toEqual(PRE_BOUNDARY);
    expect(rolled[0].lastOccurredAt).toEqual(POST_BOUNDARY);
    expect(rolled[0].firstOccurredAt.getTime()).toBeLessThan(
      CITATION_REGIME_BOUNDARY.getTime()
    );
  });

  it('does not let the newest-first query order pick the wrong end', () => {
    // `getCitationSoakReport` orders `occurredAt: desc`, so the FIRST row the
    // rollup sees is the LATEST one. Taking it as the session's start would put
    // every straddling session in the wrong regime.
    const rolled = rollupSessions([
      row({ sessionId: 's1', occurredAt: new Date('2026-07-31T09:00:00Z') }),
      row({ sessionId: 's1', occurredAt: new Date('2026-07-29T09:00:00Z') }),
      row({ sessionId: 's1', occurredAt: new Date('2026-07-30T09:00:00Z') }),
    ]);
    expect(rolled[0].firstOccurredAt.toISOString()).toBe(
      '2026-07-29T09:00:00.000Z'
    );
  });
});

describe('computeSpread: always-on atoms measure SERVICE, not selection', () => {
  const spreadSessions = rollupSessions(
    Array.from({ length: 10 }, (_, i) =>
      row({ sessionId: `s${i}`, citedAtomIds: ['always', `atom_${i}`] })
    )
  );

  it('excludes them from the headline numbers and reports them separately', () => {
    const spread = computeSpread(spreadSessions, {
      alwaysOnAtomIds: new Set(['always']),
    });
    expect(spread.distinctAtoms).toBe(10);
    expect(spread.citationEvents).toBe(10);
    expect(spread.topAtomShare).toBeCloseTo(0.1);
    expect(spread.alwaysOn).toEqual({
      atoms: 1,
      events: 10,
      top: [{ atomId: 'always', sessions: 10 }],
    });
  });

  it('pooled in, the standing directive reads as a popularity fixed point', () => {
    // The falsifying control. Pooled, one atom takes HALF of all citation events
    // and the spread looks like the concentration result that would rule out
    // acting on citations, produced entirely by an atom nothing ever had to select.
    const pooled = computeSpread(spreadSessions);
    expect(pooled.topAtomShare).toBeCloseTo(0.5);
    expect(pooled.alwaysOn.events).toBe(0);

    // Excluded, the honest number is 5× lower and says the opposite: citations
    // track the query. Same data, opposite conclusion about acting on citations.
    const split = computeSpread(spreadSessions, {
      alwaysOnAtomIds: new Set(['always']),
    });
    expect(split.topAtomShare!).toBeLessThan(pooled.topAtomShare!);
    expect(split.topAtomShare!).toBeCloseTo(0.1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

interface RetrievalWhere {
  atomIds?: { isEmpty?: boolean };
  ordinals?: { isEmpty?: boolean };
}

function stubPrisma(over: {
  rows?: CitationRow[];
  citationCount?: number;
  alwaysOnAtomIds?: string[];
  /** Live `SessionRetrievalLog` rows that carried atoms. */
  withAtoms?: number;
  /** Of those, how many carry ordinals. */
  numbered?: number;
  empty?: number;
  /** Ordinals on the most recent atom-carrying row; `null`, so no such row. */
  latestOrdinals?: number[] | null;
}): PrismaClient {
  const withAtoms = over.withAtoms ?? 0;
  const numbered = over.numbered ?? 0;
  const empty = over.empty ?? 0;
  return {
    sessionCitation: {
      findMany: jest.fn().mockResolvedValue(over.rows ?? []),
      count: jest
        .fn()
        .mockResolvedValue(over.citationCount ?? over.rows?.length ?? 0),
    },
    sessionRetrievalLog: {
      count: jest
        .fn()
        .mockImplementation((args: { where?: RetrievalWhere }) => {
          const where = args?.where ?? {};
          if (where.atomIds?.isEmpty === true) return Promise.resolve(empty);
          if (where.ordinals?.isEmpty === false)
            return Promise.resolve(numbered);
          return Promise.resolve(withAtoms);
        }),
      findFirst: jest
        .fn()
        .mockResolvedValue(
          over.latestOrdinals === null || over.latestOrdinals === undefined
            ? null
            : { ordinals: over.latestOrdinals }
        ),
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

function samples(
  entries: Array<[string, Record<string, string>, number]>
): CounterSample[] {
  return entries.map(([metric, labels, value]) => ({
    metric,
    labels,
    value,
  }));
}

describe('getCitationLiveness: a broken pipeline must not read as an honest zero', () => {
  it('is BROKEN when a write failed, even though the table looks merely empty', () => {
    // When `session_citations` does not exist, every write throws, and the DB-visible
    // state is indistinguishable from "agents don't cite". The counter is the only
    // thing that tells them apart.
    return getCitationLiveness(stubPrisma({ citationCount: 0 }), {
      counterSamples: samples([
        ['kg.citation.received', { surface: 'MCP_TOOL' }, 14],
        ['kg.citation.dropped', { reason: 'write_failed' }, 14],
      ]),
    }).then((health) => {
      expect(health.status).toBe('BROKEN');
      expect(health.detail).toContain('session_citations');
      expect(health.counters.writeFailed).toBe(14);
    });
  });

  it('is BROKEN when reports arrive and none resolve', async () => {
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 0,
        withAtoms: 9,
        numbered: 0,
        latestOrdinals: [1, 2],
      }),
      {
        counterSamples: samples([
          ['kg.citation.received', { surface: 'HOOK_SCRAPE' }, 6],
          ['kg.citation.dropped', { reason: 'no_served_set' }, 6],
        ]),
      }
    );
    expect(health.status).toBe('BROKEN');
    expect(health.counters.noServedSet).toBe(6);
  });

  it('surfaces the no_cited_field leak in the detail line', async () => {
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 4,
        withAtoms: 9,
        numbered: 9,
        latestOrdinals: [1, 2],
      }),
      {
        counterSamples: samples([
          ['kg.citation.received', { surface: 'HOOK_SCRAPE' }, 4],
          [
            'kg.citation.resolved',
            { surface: 'HOOK_SCRAPE', state: 'cited' },
            3,
          ],
          ['kg.citation.dropped', { reason: 'no_cited_field' }, 11],
        ]),
      }
    );
    expect(health.counters.noCitedField).toBe(11);
    expect(health.detail).toContain('11 report(s)');
    expect(health.detail).toContain('left the denominator');
  });

  it('the leak does NOT flip the verdict: the drain omits by design past its caps', async () => {
    // `MAX_SCRAPE_PER_DRAIN` and the transcript size ceiling both omit the
    // field deliberately, so a healthy system emits some of these. Flipping to
    // BROKEN would cry wolf on designed behaviour; the number is reported so a
    // human can judge the trend instead ("track trends, not scores").
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 4,
        withAtoms: 9,
        numbered: 9,
        latestOrdinals: [1, 2],
      }),
      {
        counterSamples: samples([
          ['kg.citation.received', { surface: 'HOOK_SCRAPE' }, 4],
          [
            'kg.citation.resolved',
            { surface: 'HOOK_SCRAPE', state: 'cited' },
            3,
          ],
          ['kg.citation.dropped', { reason: 'no_cited_field' }, 11],
        ]),
      }
    );
    expect(health.status).toBe('LIVE');
  });

  it('is BROKEN the moment the serve side stops numbering, however healthy the ratio', async () => {
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 0,
        withAtoms: 400,
        numbered: 380,
        latestOrdinals: [],
      }),
      { counterSamples: [] }
    );
    expect(health.status).toBe('BROKEN');
    expect(health.detail).toContain('stopped numbering');
  });

  it('does NOT call a fresh numbering rollout broken just because the backlog is unnumbered', async () => {
    // Rows from before numbering cannot be numbered and only leave on the 7-day
    // prune, so a low numbered ratio is healthy here. A ratio threshold would
    // misfire for a week.
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 0,
        withAtoms: 80,
        numbered: 10,
        empty: 75,
        latestOrdinals: [1, 2, 3],
      }),
      { counterSamples: [] }
    );
    expect(health.status).toBe('NO_DATA');
    expect(health.detail).toContain('serve side is numbering');
  });

  it('names the serve side when nothing is being SERVED at all', async () => {
    const health = await getCitationLiveness(
      stubPrisma({ citationCount: 0, withAtoms: 0, empty: 40 }),
      { counterSamples: [] }
    );
    expect(health.status).toBe('NO_DATA');
    expect(health.detail).toContain('nothing is being SERVED');
    expect(health.serveSide.latestRowNumbered).toBeNull();
  });

  it('does not count rows that served nothing toward the numbered ratio', async () => {
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 0,
        withAtoms: 80,
        numbered: 10,
        empty: 75,
        latestOrdinals: [1],
      }),
      { counterSamples: [] }
    );
    expect(health.serveSide).toEqual({
      rowsWithAtoms: 80,
      rowsNumbered: 10,
      rowsEmpty: 75,
      latestRowNumbered: true,
    });
  });

  it('does not read a CLI process’s empty counter registry as health', async () => {
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 0,
        withAtoms: 40,
        numbered: 40,
        latestOrdinals: [7],
      }),
      { counterSamples: [], countersObservable: false }
    );
    expect(health.countersObservable).toBe(false);
    expect(health.detail).toContain('counters not observable');
    // …and the DB-derived half still works, so the report is not useless.
    expect(health.serveSide.latestRowNumbered).toBe(true);
  });

  it('is LIVE once rows land', async () => {
    const health = await getCitationLiveness(
      stubPrisma({
        citationCount: 31,
        withAtoms: 40,
        numbered: 38,
        latestOrdinals: [4, 5],
      }),
      {
        counterSamples: samples([
          ['kg.citation.received', { surface: 'MCP_TOOL' }, 12],
          ['kg.citation.resolved', { surface: 'MCP_TOOL', state: 'cited' }, 9],
          ['kg.citation.resolved', { surface: 'MCP_TOOL', state: 'empty' }, 3],
        ]),
      }
    );
    expect(health.status).toBe('LIVE');
    expect(health.counters.resolved).toBe(12);
    expect(health.counters.resolvedCited).toBe(9);
  });
});

describe('getCitationSoakReport', () => {
  it('splits by surface and by promptShown over the same rolled-up sessions', async () => {
    const report = await getCitationSoakReport(
      stubPrisma({
        rows: [
          ...sessions(4, 2, 2, { surface: 'MCP_TOOL', promptShown: true }).map(
            (r, i) => ({ ...r, sessionId: `tool_${i}` })
          ),
          ...sessions(4, 1, 2, {
            surface: 'HOOK_SCRAPE',
            promptShown: false,
          }).map((r, i) => ({ ...r, sessionId: `hook_${i}` })),
        ],
      })
    );

    expect(report.overall.sessions).toBe(8);
    expect(report.bySurface.MCP_TOOL.sessions).toBe(4);
    expect(report.bySurface.MCP_TOOL.citationRate).toBe(0.5);
    expect(report.bySurface.HOOK_SCRAPE.sessions).toBe(4);
    expect(report.bySurface.HOOK_SCRAPE.citationRate).toBe(0.25);
    expect(report.byPromptShown.shown.sessions).toBe(4);
    expect(report.byPromptShown.hidden.sessions).toBe(4);
    expect(report.multiSurfaceSessions).toBe(0);
    expect(report.gate.verdict).toBe('INSUFFICIENT_DATA');
  });

  it('flags a session that reported through both surfaces', async () => {
    const report = await getCitationSoakReport(
      stubPrisma({
        rows: [
          row({ sessionId: 's1', surface: 'MCP_TOOL' }),
          row({ sessionId: 's1', surface: 'HOOK_SCRAPE' }),
        ],
      })
    );
    expect(report.overall.sessions).toBe(1);
    expect(report.multiSurfaceSessions).toBe(1);
  });

  it('reports the per-atom spread by distinct sessions, not raw mentions', async () => {
    const report = await getCitationSoakReport(
      stubPrisma({
        rows: [
          row({ sessionId: 's1', citedAtomIds: ['a', 'b'] }),
          row({ sessionId: 's1', citedAtomIds: ['a'] }),
          row({ sessionId: 's2', citedAtomIds: ['a'] }),
        ],
      })
    );
    expect(report.spread.distinctAtoms).toBe(2);
    expect(report.spread.top[0]).toEqual({ atomId: 'a', sessions: 2 });
    expect(report.spread.citationEvents).toBe(3);
  });

  it('defaults its window to the last 30 days and passes it to the query', async () => {
    const prisma = stubPrisma({ rows: [] });
    const now = new Date('2026-08-10T00:00:00.000Z');
    await getCitationSoakReport(prisma, { now });

    const where = (prisma.sessionCitation.findMany as unknown as jest.Mock).mock
      .calls[0][0].where;
    expect(where.occurredAt.gte).toEqual(new Date('2026-07-11T00:00:00.000Z'));
    expect(where.occurredAt.lte).toEqual(now);
  });

  it('reads the GATE on the treatment arm, not on the pool', async () => {
    const report = await getCitationSoakReport(
      stubPrisma({
        rows: [
          // 200 post-boundary prompted sessions, 60% citing 2-of-4.
          ...sessions(200, 120, 2, { promptShown: true }).map((r, i) => ({
            ...r,
            sessionId: `shown_${i}`,
          })),
          ...sessions(200, 10, 2, { promptShown: false }).map((r, i) => ({
            ...r,
            sessionId: `hidden_${i}`,
          })),
        ],
      })
    );

    expect(report.regime.postShown.sessions).toBe(200);
    expect(report.gate.verdict).toBe('PASS');
    expect(report.gateSlice).toContain('shown the instruction line');
    expect(report.overall.citationRate).toBeCloseTo(0.325);
    expect(report.gatePooled.verdict).toBe('FAIL');
  });

  it('refuses to compute the A/B across the KG_CITATION_PROMPT flip', async () => {
    const report = await getCitationSoakReport(
      stubPrisma({
        rows: [
          ...sessions(10, 5, 2, {
            promptShown: true,
            occurredAt: POST_FLIP,
          }).map((r, i) => ({ ...r, sessionId: `post_${i}` })),
          ...sessions(10, 0, 2, {
            promptShown: false,
            occurredAt: POST_FLIP,
          }).map((r, i) => ({ ...r, sessionId: `postoff_${i}` })),
        ],
      })
    );

    expect(report.promptArm.comparable).toBe(false);
    expect(report.promptArm.deltaPp).toBeNull();
    expect(report.promptArm.reason).toContain('no comparable arms');
    expect(report.byPromptShown.shown.sessions).toBe(10);
  });

  it('computes the A/B over the drain-fixed, pre-flip slice when both arms are there', async () => {
    const report = await getCitationSoakReport(
      stubPrisma({
        rows: [
          ...sessions(10, 5, 2, {
            promptShown: true,
            occurredAt: POST_BOUNDARY,
          }).map((r, i) => ({ ...r, sessionId: `armon_${i}` })),
          ...sessions(10, 1, 2, {
            promptShown: false,
            occurredAt: POST_BOUNDARY,
          }).map((r, i) => ({ ...r, sessionId: `armoff_${i}` })),
          ...sessions(50, 50, 2, {
            promptShown: true,
            occurredAt: POST_FLIP,
          }).map((r, i) => ({ ...r, sessionId: `post_${i}` })),
          // …and neither must PRE-boundary rows, whose rate is biased down by
          // the drain that was still deleting served sets under them.
          ...sessions(7, 7, 2, {
            promptShown: true,
            occurredAt: PRE_BOUNDARY,
          }).map((r, i) => ({ ...r, sessionId: `predrain_${i}` })),
        ],
      })
    );

    expect(report.promptArm.comparable).toBe(true);
    expect(report.promptArm.shown.sessions).toBe(10);
    expect(report.promptArm.hidden.sessions).toBe(10);
    expect(report.promptArm.deltaPp).toBeCloseTo(40);
    expect(report.regime.spansBoundary).toBe(true);
    // 67 sessions carry promptShown=true across the window (10 arm + 50 post-flip
    // + 7 pre-drain-fix); only 10 of them are arm data. The whole-window slice is
    // a fair description of the shipping config and is not the A/B.
    expect(report.byPromptShown.shown.sessions).toBe(67);
  });

  it('excludes always-on atoms from the spread, using the atom body flag', async () => {
    const prisma = stubPrisma({
      rows: [
        row({ sessionId: 's1', citedAtomIds: ['ka_conv_standing', 'a'] }),
        row({ sessionId: 's2', citedAtomIds: ['ka_conv_standing', 'b'] }),
        row({ sessionId: 's3', citedAtomIds: ['ka_conv_standing'] }),
      ],
      alwaysOnAtomIds: ['ka_conv_standing'],
    });
    const report = await getCitationSoakReport(prisma);

    expect(report.spread.distinctAtoms).toBe(2);
    expect(report.spread.citationEvents).toBe(2);
    expect(report.spread.topAtomShare).toBeCloseTo(0.5);
    expect(report.spread.alwaysOn).toEqual({
      atoms: 1,
      events: 3,
      top: [{ atomId: 'ka_conv_standing', sessions: 3 }],
    });
    const asked = (prisma.kgAtom.findMany as unknown as jest.Mock).mock
      .calls[0][0].where.id.in;
    expect([...asked].sort()).toEqual(['a', 'b', 'ka_conv_standing']);
  });
});
