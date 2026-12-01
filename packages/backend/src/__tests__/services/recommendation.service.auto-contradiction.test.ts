// The self-correcting loop. Unit tests for the AUTO-path
// conflict producer `recordAutoContradiction`: the wire the edge-case audit
// surfaced as missing (nothing else writes a `resolution: ROUTED` conflict, so
// the owner inbox had no source). Verifies the deterministic ladder maps to the
// locked resolution set, the challenger is linked as a pending Recommendation
// (never a Convention), NOTHING is archived/propagated this pass, and the race +
// idempotency guards short-circuit safely.

const findFirstRecommendation = jest.fn();
const findUniqueRecommendation = jest.fn();
const findFirstConvention = jest.fn();
const findFirstFact = jest.fn();
const findFirstAtomConflict = jest.fn();
const createAtomConflict = jest.fn();
// The fold of older open pairs, inside the
// create's transaction.
const findManyAtomConflict = jest.fn();
const updateAtomConflict = jest.fn();
const updateManyAtomConflict = jest.fn();
const updateManyRecommendation = jest.fn();
const updateManyConvention = jest.fn();
const updateManyStagedChunk = jest.fn();
const transaction = jest.fn();

/**
 * The incumbent is read by `readActiveIncumbents`, one
 * `findMany` per table. Each stub answers through its single-row mock, so the
 * tests below keep asserting on the one row they planted and the `where` the
 * reader built for it.
 */
const asFindMany =
  (findFirst: jest.Mock) =>
  async (args: unknown): Promise<unknown[]> => {
    const row = await findFirst(args);
    return row ? [row] : [];
  };

const prismaMock: Record<string, unknown> = {
  recommendation: {
    findFirst: findFirstRecommendation,
    findUnique: findUniqueRecommendation,
    updateMany: updateManyRecommendation,
  },
  convention: {
    findMany: asFindMany(findFirstConvention),
    updateMany: updateManyConvention,
  },
  fact: { findMany: asFindMany(findFirstFact) },
  atomConflict: {
    findFirst: findFirstAtomConflict,
    findMany: findManyAtomConflict,
    create: createAtomConflict,
    update: updateAtomConflict,
    updateMany: updateManyAtomConflict,
  },
  stagedMemoryChunk: { updateMany: updateManyStagedChunk },
  $transaction: transaction,
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {},
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  ConflictDetector,
  ConflictLabel,
  ConventionSource,
  ConventionStatus,
  RecommendationConfidence,
  RecommendationSourceType,
  RecommendationStatus,
} from '@prisma/client';

import { RecommendationService } from '@/services/recommendation.service';

const WS = 'ws_1';
const CHALLENGER_REC = 'rec_challenger';
const INCUMBENT_ATOM = 'conv_incumbent';

function challengerRec(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: CHALLENGER_REC,
    status: RecommendationStatus.PENDING,
    confidence: RecommendationConfidence.MEDIUM,
    sourceType: RecommendationSourceType.CHAT,
    provenance: null,
    uniqueUserCount: 1,
    createdAt: new Date('2026-07-10T00:00:00Z'),
    originatorId: 'user_1',
    holdReason: null,
    ...overrides,
  };
}

// An ACTIVE incumbent Convention row (the shape `convention.findFirst` selects).
function incumbentConvention(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: INCUMBENT_ATOM,
    ownerId: null,
    autoProvisional: true,
    source: ConventionSource.CORRECTION,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    recommendationId: null, // hand-authored default → no backing rec
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    ...overrides,
  };
}

function callArgs(overrides: Record<string, unknown> = {}): {
  workspaceId: string;
  challengerRecommendationId: string;
  incumbentAtomId: string;
  detectorScore?: number;
  detectorModel?: string;
} {
  return {
    workspaceId: WS,
    challengerRecommendationId: CHALLENGER_REC,
    incumbentAtomId: INCUMBENT_ATOM,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  findFirstRecommendation.mockReset();
  findUniqueRecommendation.mockReset();
  findFirstConvention.mockReset();
  findFirstFact.mockReset();
  findFirstAtomConflict.mockReset();
  createAtomConflict.mockReset();
  findManyAtomConflict.mockReset();
  updateManyAtomConflict.mockReset();
  // No prior conflict + a created row by default; per-test overrides below.
  findFirstAtomConflict.mockResolvedValue(null);
  createAtomConflict.mockResolvedValue({ id: 'conflict_new' });
  // Nothing older to fold, unless a test plants it.
  findManyAtomConflict.mockResolvedValue([]);
  updateManyAtomConflict.mockResolvedValue({ count: 1 });
  transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) => fn(prismaMock)
  );
});

describe('recordAutoContradiction: verdict → resolution map', () => {
  it('owner-locked incumbent → ROUTE_TO_OWNER → resolution ROUTED, links the rec, no archive', async () => {
    findFirstRecommendation.mockResolvedValue(challengerRec());
    // Owner-stewarded, non-provisional human rule → ladder rung 1 fires.
    findFirstConvention.mockResolvedValue(
      incumbentConvention({ ownerId: 'human_1', autoProvisional: false })
    );

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(
      callArgs({ detectorScore: 0.72, detectorModel: 'haiku-4.5' })
    );

    expect(result).toEqual({
      conflictId: 'conflict_new',
      resolution: 'ROUTED',
    });
    expect(createAtomConflict).toHaveBeenCalledTimes(1);
    const { data } = createAtomConflict.mock.calls[0][0];
    expect(data.resolution).toBe('ROUTED');
    expect(data.decidedBy).toBe('LADDER_CERTIFIED');
    expect(data.challengerId).toBeNull();
    expect(data.challengerRecommendationId).toBe(CHALLENGER_REC);
    expect(data.supersededAtomId).toBeUndefined();
    // Detector provenance threaded for eval/audit.
    expect(data.detector).toBe('LLM');
    expect(data.label).toBe('CONTRADICTS');
    expect(data.score).toBe(0.72);
    expect(data.detectorModel).toBe('haiku-4.5');
    // Auto-path telemetry marker + the merits winner for human-vs-ladder agreement.
    expect(data.basis.humanApproved).toBe(false);
    expect(data.basis.substantiveVerdict).toBeDefined();
  });

  it('provisional incumbent, higher-authority challenger → CHALLENGER_WINS → resolution ROUTED', async () => {
    findFirstRecommendation.mockResolvedValue(
      challengerRec({ provenance: { pr: 'org/repo#4821' } })
    );
    findFirstConvention.mockResolvedValue(incumbentConvention());

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result?.resolution).toBe('ROUTED');
    const { data } = createAtomConflict.mock.calls[0][0];
    expect(data.decidedBy).toBe('LADDER_AUTHORITY');
    expect(data.basis.verdict).toBe('CHALLENGER_WINS');
    expect(data.supersededAtomId).toBeUndefined();
  });

  it('provisional incumbent wins on the merits → resolution KEEP_INCUMBENT (held, not routed)', async () => {
    findFirstRecommendation.mockResolvedValue(
      challengerRec({ confidence: RecommendationConfidence.LOW })
    );
    findFirstConvention.mockResolvedValue(
      incumbentConvention({ recommendationId: 'rec_incumbent' })
    );
    findUniqueRecommendation.mockResolvedValue({
      confidence: RecommendationConfidence.HIGH,
      sourceType: RecommendationSourceType.CHAT,
      provenance: null,
      uniqueUserCount: 1,
    });

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result?.resolution).toBe('KEEP_INCUMBENT');
    const { data } = createAtomConflict.mock.calls[0][0];
    expect(data.decidedBy).toBe('LADDER_CONFIDENCE');
    expect(data.resolution).toBe('KEEP_INCUMBENT');
  });
});

/**
 * A capture held beside a SIMILAR live rule. The ladder's
 * INCUMBENT_WINS arm files a pair as KEEP_INCUMBENT, which no card renders; for
 * a contradiction that is the ladder settling it, for a neighbour it would lose
 * the capture outright. So a neighbour always routes, whatever the ladder says.
 */
describe('recordAutoContradiction: a held neighbour', () => {
  /** The exact setup that files a contradiction as KEEP_INCUMBENT above. */
  function incumbentWinsOnMerits(): void {
    findFirstRecommendation.mockResolvedValue(
      challengerRec({ confidence: RecommendationConfidence.LOW })
    );
    findFirstConvention.mockResolvedValue(
      incumbentConvention({ recommendationId: 'rec_incumbent' })
    );
    findUniqueRecommendation.mockResolvedValue({
      confidence: RecommendationConfidence.HIGH,
      sourceType: RecommendationSourceType.CHAT,
      provenance: null,
      uniqueUserCount: 1,
    });
  }

  it.each(['REFINES', 'DUPLICATE'] as const)(
    'routes a %s pair to a person even when the incumbent wins on merits',
    async (label) => {
      incumbentWinsOnMerits();

      const svc = new RecommendationService();
      const result = await svc.recordAutoContradiction({
        ...callArgs({ detectorScore: 0.71 }),
        label: ConflictLabel[label],
      });

      expect(result?.resolution).toBe('ROUTED');
      const { data } = createAtomConflict.mock.calls[0][0];
      expect(data.label).toBe(label);
      expect(data.resolution).toBe('ROUTED');
      expect(data.score).toBe(0.71);
      // The ladder still ran: its verdict is in the audit record, not lost.
      expect(data.decidedBy).toBe('LADDER_CONFIDENCE');
      expect(data.basis.verdict).toBe('INCUMBENT_WINS');
    }
  );

  it('keeps the KEEP_INCUMBENT hold for a contradiction, so only neighbours changed', async () => {
    incumbentWinsOnMerits();

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction({
      ...callArgs(),
      label: ConflictLabel.CONTRADICTS,
    });

    expect(result?.resolution).toBe('KEEP_INCUMBENT');
    expect(createAtomConflict.mock.calls[0][0].data.label).toBe('CONTRADICTS');
  });
});

describe('recordAutoContradiction: idempotency + race guards', () => {
  it('is a no-op when an OPEN conflict already exists for the same (rec, incumbent)', async () => {
    findFirstRecommendation.mockResolvedValue(challengerRec());
    findFirstConvention.mockResolvedValue(incumbentConvention());
    findFirstAtomConflict.mockResolvedValue({ id: 'conflict_existing' });

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result).toBeNull();
    expect(createAtomConflict).not.toHaveBeenCalled();
    // The idempotency query targets the unresolved-only predicate.
    const where = findFirstAtomConflict.mock.calls[0][0].where;
    expect(where.resolvedAt).toBeNull();
    expect(where.challengerRecommendationId).toBe(CHALLENGER_REC);
    expect(where.incumbentId).toBe(INCUMBENT_ATOM);
  });

  it('is a no-op when the challenger rec is not PENDING (raced approve/reject)', async () => {
    findFirstRecommendation.mockResolvedValue(
      challengerRec({ status: RecommendationStatus.APPROVED })
    );

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result).toBeNull();
    // Short-circuits before touching the incumbent or writing anything.
    expect(findFirstConvention).not.toHaveBeenCalled();
    expect(createAtomConflict).not.toHaveBeenCalled();
  });

  it('is a no-op when the challenger rec is missing (raced delete / wrong tenant)', async () => {
    findFirstRecommendation.mockResolvedValue(null);

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result).toBeNull();
    expect(findFirstConvention).not.toHaveBeenCalled();
    expect(createAtomConflict).not.toHaveBeenCalled();
  });

  it('is a no-op when the incumbent atom was archived out from under it (race)', async () => {
    findFirstRecommendation.mockResolvedValue(challengerRec());
    findFirstConvention.mockResolvedValue(null); // no ACTIVE incumbent

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result).toBeNull();
    expect(createAtomConflict).not.toHaveBeenCalled();
    // The incumbent query enforces the ACTIVE + tenant predicate.
    const where = findFirstConvention.mock.calls[0][0].where;
    expect(where.status).toBe(ConventionStatus.ACTIVE);
    expect(where.workspaceId).toBe(WS);
  });
});

describe('recordAutoContradiction: a fact as the incumbent', () => {
  it('reads the incumbent from Fact and files the pair under its type', async () => {
    findFirstRecommendation.mockResolvedValue(challengerRec());
    findFirstFact.mockResolvedValue({
      ...incumbentConvention({ id: 'tmem_stealth' }),
      content: 'Stealth ends 2026-11-01',
    });

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(
      callArgs({
        incumbentAtomId: 'tmem_stealth',
        incumbentEntityType: 'FACT',
      })
    );

    expect(result).not.toBeNull();
    // A fact id is never looked up as a rule.
    expect(findFirstConvention).not.toHaveBeenCalled();
    const { data } = createAtomConflict.mock.calls[0][0];
    expect(data.entityType).toBe('FACT');
    expect(data.incumbentId).toBe('tmem_stealth');
    // The idempotency read is per table: a rule and a fact may share an id space.
    expect(findFirstAtomConflict.mock.calls[0][0].where.entityType).toBe(
      'FACT'
    );
  });

  it('defaults to a rule, as every caller before 3c meant', async () => {
    findFirstRecommendation.mockResolvedValue(challengerRec());
    findFirstConvention.mockResolvedValue(incumbentConvention());

    const svc = new RecommendationService();
    await svc.recordAutoContradiction(callArgs());

    expect(findFirstFact).not.toHaveBeenCalled();
    expect(createAtomConflict.mock.calls[0][0].data.entityType).toBe(
      'CONVENTION'
    );
  });
});

describe("recordAutoContradiction: a person's own words", () => {
  // The setup that holds a machine-filed contradiction as KEEP_INCUMBENT.
  function incumbentWinsOnMerits(): void {
    findFirstRecommendation.mockResolvedValue(
      challengerRec({ confidence: RecommendationConfidence.LOW })
    );
    findFirstConvention.mockResolvedValue(
      incumbentConvention({ recommendationId: 'rec_incumbent' })
    );
    findUniqueRecommendation.mockResolvedValue({
      confidence: RecommendationConfidence.HIGH,
      sourceType: RecommendationSourceType.CHAT,
      provenance: null,
      uniqueUserCount: 1,
    });
  }

  // KEEP_INCUMBENT is a row no queue reads, and the capture path resolves the
  // pair the same minute, which needs a ROUTED row.
  // MUTATION: drop `personStated` from `routedToPerson` and it goes red.
  it('is ROUTED even when the incumbent wins on the merits', async () => {
    incumbentWinsOnMerits();

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction({
      ...callArgs(),
      personStated: true,
    });

    expect(result?.resolution).toBe('ROUTED');
    const { data } = createAtomConflict.mock.calls[0][0];
    expect(data.basis.personStated).toBe(true);
    // The ladder still ran, and its verdict stays in the audit record.
    expect(data.basis.verdict).toBe('INCUMBENT_WINS');
  });

  // The capture settles the pair with the newer
  // rule the same minute, so the ladder may not file it as KEEP_INCUMBENT.
  // MUTATION: drop `newestWins` from `routedToPerson` and it goes red.
  it('is ROUTED for a newest-wins settle, and not marked as a person', async () => {
    incumbentWinsOnMerits();

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction({
      ...callArgs(),
      newestWins: true,
    });

    expect(result?.resolution).toBe('ROUTED');
    const { data } = createAtomConflict.mock.calls[0][0];
    // The receipt names a person only when one said it.
    expect(data.basis).not.toHaveProperty('personStated');
    expect(data.basis.verdict).toBe('INCUMBENT_WINS');
  });

  it('CONTROL: the same pair from an agent alone is still held', async () => {
    incumbentWinsOnMerits();

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction(callArgs());

    expect(result?.resolution).toBe('KEEP_INCUMBENT');
    expect(createAtomConflict.mock.calls[0][0].data.basis).not.toHaveProperty(
      'personStated'
    );
  });

  // An agent's `harbor-wrong` flag is a claim for a
  // person to judge, not a capture for the ladder to settle.
  // MUTATION: drop `AGENT` from `routedToPerson` and it goes red.
  it("routes an agent's out-of-date flag to a person, whatever the ladder says", async () => {
    incumbentWinsOnMerits();

    const svc = new RecommendationService();
    const result = await svc.recordAutoContradiction({
      ...callArgs(),
      detector: ConflictDetector.AGENT,
    });

    expect(result?.resolution).toBe('ROUTED');
    const { data } = createAtomConflict.mock.calls[0][0];
    expect(data.detector).toBe(ConflictDetector.AGENT);
    expect(data.basis.verdict).toBe('INCUMBENT_WINS');
  });
});

/**
 * One open pair per old rule. Three captures
 * of the same reversal made three rows on /review; the newest stands for them,
 * and the older machine-filed ones are folded into it. A person's own words
 * (a HUMAN-detector pair, `personStated`) are never folded, and only a
 * CONTRADICTS pair folds or is folded.
 *
 * The atom_conflicts and recommendation tables are kept in memory here, so the
 * test reads the rows the fold leaves, not the calls it made.
 */
describe('recordAutoContradiction: older open pairs on the same rule fold into the newest', () => {
  interface Row {
    id: string;
    incumbentId: string;
    entityType: string;
    challengerRecommendationId: string;
    resolution: string;
    resolvedAt: Date | null;
    label: string;
    detector: string;
    basis: Record<string, unknown>;
  }
  let rows: Row[];
  let recs: Record<
    string,
    {
      status: string;
      sourceId: string | null;
      originatorId: string;
      holdReason: string | null;
    }
  >;

  beforeEach(() => {
    rows = [];
    recs = {};
    findFirstConvention.mockResolvedValue(incumbentConvention());
    findFirstRecommendation.mockImplementation(
      async ({
        where,
      }: {
        where: { id: string; status?: string; originatorId?: string };
      }) => {
        const rec = recs[where.id];
        if (!rec) return null;
        if (where.status && where.status !== rec.status) return null;
        if (where.originatorId && where.originatorId !== rec.originatorId) {
          return null;
        }
        return challengerRec({ id: where.id, ...rec });
      }
    );
    createAtomConflict.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        const row: Row = {
          id: `cf_${rows.length + 1}`,
          incumbentId: data.incumbentId as string,
          entityType: data.entityType as string,
          challengerRecommendationId: data.challengerRecommendationId as string,
          resolution: data.resolution as string,
          resolvedAt: null,
          label: data.label as string,
          detector: data.detector as string,
          basis: { ...(data.basis as Record<string, unknown>) },
        };
        rows.push(row);
        return { id: row.id };
      }
    );
    findManyAtomConflict.mockImplementation(
      async ({
        where,
      }: {
        where: {
          workspaceId: string;
          entityType: string;
          incumbentId: string;
          resolution: string;
          resolvedAt: null;
          label: string;
          detector: { not: string };
          id: { not: string };
        };
      }) =>
        rows
          .filter(
            (r) =>
              r.entityType === where.entityType &&
              r.incumbentId === where.incumbentId &&
              r.resolution === where.resolution &&
              r.resolvedAt === null &&
              r.label === where.label &&
              r.detector !== where.detector.not &&
              r.id !== where.id.not
          )
          .map((r) => ({
            id: r.id,
            challengerRecommendationId: r.challengerRecommendationId,
            basis: r.basis,
          }))
    );
    updateManyAtomConflict.mockImplementation(
      async ({
        where,
        data,
      }: {
        where: { id: string; resolution: string };
        data: { resolution: string; resolvedAt: Date };
      }) => {
        const row = rows.find(
          (r) => r.id === where.id && r.resolution === where.resolution
        );
        if (!row) return { count: 0 };
        row.resolution = data.resolution;
        row.resolvedAt = data.resolvedAt;
        return { count: 1 };
      }
    );
    updateAtomConflict.mockImplementation(
      async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { basis: Record<string, unknown> };
      }) => {
        const row = rows.find((r) => r.id === where.id);
        if (row) row.basis = data.basis;
        return row;
      }
    );
    updateManyRecommendation.mockImplementation(
      async ({
        where,
        data,
      }: {
        where: { id: string; status: string };
        data: { status: string };
      }) => {
        const rec = recs[where.id];
        if (!rec || rec.status !== where.status) return { count: 0 };
        rec.status = data.status;
        return { count: 1 };
      }
    );
    updateManyConvention.mockResolvedValue({ count: 0 });
    updateManyStagedChunk.mockResolvedValue({ count: 1 });
  });

  /** One capture filing its pair against the same old rule. */
  async function file(
    recId: string,
    extra: Record<string, unknown> = {},
    rec: { originatorId?: string; holdReason?: string | null } = {}
  ): Promise<{ conflictId: string } | null> {
    recs[recId] = {
      status: RecommendationStatus.PENDING,
      sourceId: `chunk_${recId}`,
      originatorId: rec.originatorId ?? 'user_1',
      holdReason: rec.holdReason ?? null,
    };
    return new RecommendationService().recordAutoContradiction({
      ...callArgs({ challengerRecommendationId: recId }),
      awaitsPerson: true,
      ...extra,
    });
  }

  const open = (): Row[] => rows.filter((r) => r.resolvedAt === null);

  it('three captures against one old rule leave one open row, the newest', async () => {
    await file('rec_a');
    await file('rec_b');
    const newest = await file('rec_c');

    expect(open().map((r) => r.id)).toEqual([newest?.conflictId]);
    const [a, b, c] = rows;
    // The older ones are closed for the old rule, and say what they folded
    // into: each into the one filed after it, the open one at the time.
    for (const older of [a, b]) {
      expect(older.resolution).toBe('KEEP_INCUMBENT');
      expect(older.resolvedAt).toBeInstanceOf(Date);
    }
    expect(a.basis.foldedInto).toBe(b.id);
    expect(b.basis.foldedInto).toBe(c.id);
    expect(c.resolution).toBe('ROUTED');
    expect(c.basis).not.toHaveProperty('foldedInto');
    // Each survivor lists what it stood for.
    expect(b.basis.folded).toEqual([a.id]);
    expect(c.basis.folded).toEqual([b.id]);
    // Their proposals leave the queue; the newest's stays.
    expect(recs.rec_a.status).toBe(RecommendationStatus.DISMISSED);
    expect(recs.rec_b.status).toBe(RecommendationStatus.DISMISSED);
    expect(recs.rec_c.status).toBe(RecommendationStatus.PENDING);
    // Their staged chunks are discarded as superseded.
    expect(updateManyStagedChunk).toHaveBeenCalledWith({
      where: { id: 'chunk_rec_a', discardedAt: null },
      data: { discardedAt: expect.any(Date), discardMode: 'superseded' },
    });
    expect(updateManyStagedChunk).toHaveBeenCalledWith({
      where: { id: 'chunk_rec_b', discardedAt: null },
      data: { discardedAt: expect.any(Date), discardMode: 'superseded' },
    });
    // Every fold ran in the create's transaction.
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it("never folds one person's pending rule into a different person's newer one", async () => {
    await file('rec_dana', {}, { originatorId: 'user_dana' });
    await file('rec_lee', {}, { originatorId: 'user_lee' });

    expect(open()).toHaveLength(2);
    expect(recs.rec_dana.status).toBe(RecommendationStatus.PENDING);
  });

  it.each(['secret', 'burst', 'client_reverses_rule'])(
    'never folds the same person’s proposal held for %s',
    async (holdReason) => {
      await file('rec_held', {}, { holdReason });
      await file('rec_new');

      expect(open()).toHaveLength(2);
      expect(recs.rec_held.status).toBe(RecommendationStatus.PENDING);
    }
  );

  it('a HUMAN-detector pair is neither folded nor folds the open one', async () => {
    await file('rec_agent');
    await file('rec_person', { detector: ConflictDetector.HUMAN });
    // ...and a later machine capture does not fold the person's pair.
    await file('rec_later');

    const person = rows.find(
      (r) => r.challengerRecommendationId === 'rec_person'
    );
    expect(person?.resolvedAt).toBeNull();
    expect(person?.basis).not.toHaveProperty('foldedInto');
    expect(recs.rec_person.status).toBe(RecommendationStatus.PENDING);
    // The person's pair never ran the fold; it was filed outside a transaction.
    expect(transaction).toHaveBeenCalledTimes(2);
    // The machine pairs still fold among themselves.
    const agent = rows.find(
      (r) => r.challengerRecommendationId === 'rec_agent'
    );
    expect(agent?.basis.foldedInto).toBe(
      rows.find((r) => r.challengerRecommendationId === 'rec_later')?.id
    );
  });

  it('a personStated pair is neither folded nor folds the open one', async () => {
    await file('rec_agent');
    await file('rec_stated', { personStated: true });

    // The person's pair did not fold the agent's.
    const agent = rows.find(
      (r) => r.challengerRecommendationId === 'rec_agent'
    );
    expect(agent?.resolvedAt).toBeNull();
    expect(transaction).toHaveBeenCalledTimes(1);

    await file('rec_later');

    const stated = rows.find(
      (r) => r.challengerRecommendationId === 'rec_stated'
    );
    expect(stated?.resolvedAt).toBeNull();
    expect(stated?.basis).not.toHaveProperty('foldedInto');
    expect(recs.rec_stated.status).toBe(RecommendationStatus.PENDING);
    // The agent's older pair folded into the later machine one.
    expect(agent?.resolution).toBe('KEEP_INCUMBENT');
  });

  it('a pair that is not CONTRADICTS does not fold the open one', async () => {
    await file('rec_agent');
    await file('rec_refines', { label: ConflictLabel.REFINES });

    expect(open()).toHaveLength(2);
    expect(recs.rec_agent.status).toBe(RecommendationStatus.PENDING);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(updateManyAtomConflict).not.toHaveBeenCalled();
  });
});
