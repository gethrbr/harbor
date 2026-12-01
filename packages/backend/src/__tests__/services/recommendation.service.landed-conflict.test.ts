const enqueueMock = jest.fn();
const bumpContextVersionMock = jest.fn();
const appendContextEventMock = jest.fn();
const recordReviewCatchMock = jest.fn();

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextOutboxService: jest.fn(() => ({ enqueue: enqueueMock })),
    getContextVersionService: jest.fn(() => ({ bump: bumpContextVersionMock })),
    getContextEventService: jest.fn(() => ({ append: appendContextEventMock })),
    getKnowledgeGraphService: jest.fn(() => ({
      recordReviewCatch: recordReviewCatchMock,
    })),
    getUserNotificationsService: jest.fn(() => ({
      markSettledConflictNoticesRead: jest.fn().mockResolvedValue(0),
    })),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const findFirstAtomConflict = jest.fn();
const findManyAtomConflict = jest.fn();
const findFirstConvention = jest.fn();
const findManyConvention = jest.fn();
const findManyRecommendation = jest.fn();

const prismaMock = {
  atomConflict: {
    findFirst: findFirstAtomConflict,
    findMany: findManyAtomConflict,
  },
  convention: { findFirst: findFirstConvention, findMany: findManyConvention },
  recommendation: { findMany: findManyRecommendation },
  // Where each side's spoken words live.
  stagedMemoryChunk: { findMany: jest.fn().mockResolvedValue([]) },
  $queryRaw: jest.fn().mockResolvedValue([{ count: 0 }]),
  $transaction: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));

import { AppError } from '@/middleware/error-handler';
import {
  RecommendationService,
  type ResolveConflictAction,
} from '@/services/recommendation.service';

const WS = 'ws_1';
const CONFLICT = 'conflict_1';
const INCUMBENT = 'conv_incumbent';
const CHALLENGER = 'conv_challenger';
const MERGED = 'conv_merged';
const USER = 'user_owner';

/** A ROUTED supersession pair: challengerId set, no pending recommendation. */
function landedConflict(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: CONFLICT,
    workspaceId: WS,
    entityType: 'CONVENTION',
    incumbentId: INCUMBENT,
    challengerId: CHALLENGER,
    challengerRecommendationId: null,
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    resolution: 'ROUTED',
    decidedBy: 'LADDER_AUTHORITY',
    basis: { substantiveVerdict: 'CHALLENGER_WINS', supersession: true },
    supersededAtomId: null,
    resolvedById: null,
    resolvedAt: null,
    detectedAt: new Date('2026-08-13T00:00:00Z'),
    affectedSessionCount: 0,
    ...overrides,
  };
}

function makeTx(opts: { claimCount?: number; archiveCount?: number } = {}): {
  calls: Array<{ method: string; args: unknown }>;
  client: unknown;
} {
  const calls: Array<{ method: string; args: unknown }> = [];
  const record =
    (method: string) =>
    (args: unknown): Promise<unknown> => {
      calls.push({ method, args });
      const where = (args as { where?: Record<string, unknown> })?.where ?? {};
      switch (method) {
        case 'convention.updateMany':
          return Promise.resolve({ count: opts.archiveCount ?? 1 });
        case 'atomConflict.updateMany':
          if (where.resolution === 'ROUTED') {
            return Promise.resolve({ count: opts.claimCount ?? 1 });
          }
          return Promise.resolve({ count: 0 });
        default:
          return Promise.resolve({ id: 'outbox_1' });
      }
    };
  const client = {
    convention: {
      updateMany: record('convention.updateMany'),
      create: (args: unknown): Promise<unknown> => {
        calls.push({ method: 'convention.create', args });
        const data = (args as { data: Record<string, unknown> }).data;
        return Promise.resolve({ id: MERGED, autoProvisional: false, ...data });
      },
    },
    atomConflict: {
      update: record('atomConflict.update'),
      updateMany: record('atomConflict.updateMany'),
    },
    atomRetirement: { upsert: record('atomRetirement.upsert') },
  };
  return { calls, client };
}

function wireTx(client: unknown): void {
  prismaMock.$transaction.mockImplementation(async (cb: unknown) =>
    (cb as (tx: unknown) => Promise<unknown>)(client)
  );
}

function call(action: ResolveConflictAction, mergedBody?: string) {
  return {
    conflictId: CONFLICT,
    workspaceId: WS,
    resolvedById: USER,
    action,
    mergedBody,
  };
}

/** Every `convention.findFirst` in the tx, in call order. */
const allArgsOf = (
  calls: Array<{ method: string; args: unknown }>,
  method: string
): Array<Record<string, unknown>> =>
  calls
    .filter((c) => c.method === method)
    .map((c) => c.args as Record<string, unknown>);

/**
 * The merge arm reads BOTH rules out of `convention.findFirst` (the challenger
 * for its body, the incumbent for the shape the merged rule inherits), so the
 * mock has to answer by id rather than returning one row to every caller.
 */
function wireBothRules(): void {
  findFirstConvention.mockImplementation(
    async (args: { where: { id: string } }) =>
      args.where.id === INCUMBENT
        ? {
            id: INCUMBENT,
            body: 'Feature gates here fail CLOSED.',
            status: 'ACTIVE',
            category: 'ARCHITECTURE',
            kind: 'GOTCHA',
            domain: 'ENGINEERING',
            scopeLevel: 'WORKSPACE',
            spaceId: null,
            spaceIds: [],
            originRepoUrl: 'https://github.com/acme/api',
          }
        : {
            id: CHALLENGER,
            body: 'Feature gates here fail OPEN, so a gated rollout is inert until the flag exists.',
            status: 'ACTIVE',
          }
  );
}

const argsOf = (
  calls: Array<{ method: string; args: unknown }>,
  method: string
): Record<string, unknown> | undefined =>
  calls.find((c) => c.method === method)?.args as
    | Record<string, unknown>
    | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  enqueueMock.mockResolvedValue({ id: 'outbox_1' });
  findFirstAtomConflict.mockResolvedValue(landedConflict());
  findFirstConvention.mockResolvedValue({
    id: CHALLENGER,
    body: 'Feature gates here fail OPEN, so a gated rollout is inert until the flag exists.',
    status: 'ACTIVE',
  });
});

describe('resolveRoutedConflict: a landed supersession pair', () => {
  it('KEEP_CHALLENGER archives the INCUMBENT and files a receipt for it', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    const result = await new RecommendationService().resolveRoutedConflict(
      call('KEEP_CHALLENGER')
    );

    expect(result.resolution).toBe('KEEP_CHALLENGER');
    expect(result.conventionId).toBe(CHALLENGER);

    const archive = argsOf(calls, 'convention.updateMany');
    expect(archive?.where).toMatchObject({ id: INCUMBENT, status: 'ACTIVE' });
    expect(archive?.data).toMatchObject({ status: 'ARCHIVED' });

    // The corpus ledger's cause, so the retirement is counted under the right reason.
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'CONVENTION_REVOKE',
        payload: expect.objectContaining({
          conventionId: INCUMBENT,
          cause: 'supersession',
        }),
      }),
      expect.anything()
    );
    // The propagation rail: the sessions that used the now-stale rule get a receipt.
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'ATOM_SUPERSEDE_PROPAGATE',
        payload: expect.objectContaining({
          supersededAtomId: INCUMBENT,
          winnerAtomId: CHALLENGER,
        }),
      }),
      expect.anything()
    );

    const receipt = argsOf(calls, 'atomRetirement.upsert');
    expect((receipt?.create as Record<string, unknown>)?.atomId).toBe(
      `ka_conv_${INCUMBENT}`
    );
    expect((receipt?.create as Record<string, unknown>)?.cause).toBe(
      'supersession'
    );
    expect((receipt?.create as Record<string, unknown>)?.outcome).toBe(
      'retired'
    );
  });

  it('KEEP_INCUMBENT archives the CHALLENGER: the arm that is a no-op on the proposal path', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    const result = await new RecommendationService().resolveRoutedConflict(
      call('KEEP_INCUMBENT')
    );

    expect(result.conventionId).toBe(INCUMBENT);
    const archive = argsOf(calls, 'convention.updateMany');
    expect(archive?.where).toMatchObject({ id: CHALLENGER, status: 'ACTIVE' });
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'CONVENTION_REVOKE',
        payload: expect.objectContaining({
          conventionId: CHALLENGER,
          cause: 'supersession',
        }),
      }),
      expect.anything()
    );
    const receipt = argsOf(calls, 'atomRetirement.upsert');
    expect((receipt?.create as Record<string, unknown>)?.atomId).toBe(
      `ka_conv_${CHALLENGER}`
    );
  });

  it('KEEP_BOTH archives nothing and records the over-flag', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(call('KEEP_BOTH'));

    expect(
      calls.find(
        (c) =>
          c.method === 'convention.updateMany' &&
          'status' in (c.args as { data: Record<string, unknown> }).data
      )
    ).toBeUndefined();
    expect(
      calls.find((c) => c.method === 'atomRetirement.upsert')
    ).toBeUndefined();
    expect(enqueueMock).not.toHaveBeenCalled();
    const update = argsOf(calls, 'atomConflict.update');
    expect((update?.data as Record<string, unknown>)?.basis).toMatchObject({
      falsePositive: true,
    });
  });

  it.each([
    ['KEEP_BOTH', [INCUMBENT, CHALLENGER]],
    ['KEEP_INCUMBENT', [INCUMBENT]],
    ['KEEP_CHALLENGER', [CHALLENGER]],
  ] as const)('%s marks what a person kept reviewed', async (action, kept) => {
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(call(action));

    const stamp = calls.find(
      (c) =>
        c.method === 'convention.updateMany' &&
        'lastReviewedAt' in (c.args as { data: Record<string, unknown> }).data
    );
    expect((stamp?.args as { where: unknown }).where).toEqual({
      id: { in: [...kept] },
      workspaceId: WS,
    });
  });

  it('KEEP_BOTH by policy records no reviewer and no over-flag', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict({
      ...call('KEEP_BOTH'),
      newestWins: true,
    });

    // Nothing archived, and nothing marked reviewed: nobody decided it.
    expect(
      calls.find((c) => c.method === 'convention.updateMany')
    ).toBeUndefined();
    const update = argsOf(calls, 'atomConflict.update');
    const basis = (update?.data as Record<string, unknown>)?.basis;
    expect(basis).toMatchObject({
      humanApproved: false,
      newestWins: true,
      ownerAction: 'KEEP_BOTH',
    });
    expect(basis).not.toHaveProperty('falsePositive');
  });

  it('writes citationCount as NULL, never 0 (an unmeasured number is a lie)', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('KEEP_CHALLENGER')
    );

    const receipt = argsOf(calls, 'atomRetirement.upsert');
    expect(
      (receipt?.create as Record<string, unknown>)?.citationCount
    ).toBeNull();
  });

  it('quotes the winning rule in the receipt: a fact, not a summary', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('KEEP_CHALLENGER')
    );

    const evidence = (
      argsOf(calls, 'atomRetirement.upsert')?.create as Record<string, unknown>
    )?.evidence as string;
    expect(evidence).toContain('fail OPEN');
  });
});

describe('resolveRoutedConflict: the landed path’s guards', () => {
  it('refuses when the challenger rule is not ACTIVE', async () => {
    findFirstConvention.mockResolvedValue({
      id: CHALLENGER,
      body: 'x',
      status: 'ARCHIVED',
    });

    await expect(
      new RecommendationService().resolveRoutedConflict(call('KEEP_CHALLENGER'))
    ).rejects.toThrow(AppError);
  });

  it('rolls back and re-reads when another resolve won the claim', async () => {
    const { client } = makeTx({ claimCount: 0 });
    wireTx(client);
    findFirstAtomConflict
      .mockResolvedValueOnce(landedConflict())
      .mockResolvedValueOnce(
        landedConflict({
          resolution: 'KEEP_CHALLENGER',
          resolvedAt: new Date(),
        })
      );

    // Same action as the winner, so the idempotent 200, not a duplicate archive.
    const result = await new RecommendationService().resolveRoutedConflict(
      call('KEEP_CHALLENGER')
    );
    expect(result.idempotent).toBe(true);
  });

  it('rolls back when the loser was already archived (no second propagation)', async () => {
    const { client } = makeTx({ archiveCount: 0 });
    wireTx(client);
    findFirstAtomConflict
      .mockResolvedValueOnce(landedConflict())
      .mockResolvedValueOnce(landedConflict());

    await expect(
      new RecommendationService().resolveRoutedConflict(call('KEEP_CHALLENGER'))
    ).rejects.toThrow(AppError);
  });
});

describe('listRoutedConflicts: the row that used to be dropped', () => {
  it('renders a LANDED challenger instead of silently skipping it', async () => {
    findManyAtomConflict.mockResolvedValue([landedConflict()]);
    findManyConvention.mockImplementation((args: unknown) => {
      const where = (args as { where: { id: { in: string[] } } }).where;
      if (where.id.in.includes(INCUMBENT)) {
        return Promise.resolve([
          {
            id: INCUMBENT,
            body: 'An absent flag blocks the guarded route.',
            category: 'OTHER',
            ownerId: null,
            source: 'MANUAL',
            createdAt: new Date('2026-07-01T00:00:00Z'),
          },
        ]);
      }
      return Promise.resolve([
        {
          id: CHALLENGER,
          body: 'Feature gates here fail OPEN.',
          category: 'OTHER',
          createdAt: new Date('2026-08-13T00:00:00Z'),
        },
      ]);
    });
    findManyRecommendation.mockResolvedValue([]);

    const rows = await new RecommendationService().listRoutedConflicts(WS);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.challenger.kind).toBe('LANDED');
    expect(rows[0]?.incumbent.id).toBe(INCUMBENT);
  });

  it('still drops a landed pair whose challenger was archived', async () => {
    findManyAtomConflict.mockResolvedValue([landedConflict()]);
    findManyConvention.mockImplementation((args: unknown) => {
      const where = (args as { where: { id: { in: string[] } } }).where;
      return Promise.resolve(
        where.id.in.includes(INCUMBENT)
          ? [
              {
                id: INCUMBENT,
                body: 'An absent flag blocks the guarded route.',
                category: 'OTHER',
                ownerId: null,
                source: 'MANUAL',
                createdAt: new Date('2026-07-01T00:00:00Z'),
              },
            ]
          : []
      );
    });
    findManyRecommendation.mockResolvedValue([]);

    expect(await new RecommendationService().listRoutedConflicts(WS)).toEqual(
      []
    );
  });
});

describe('resolveRoutedConflict: MERGE on a landed pair', () => {
  const MERGED_BODY =
    'Feature gates here fail CLOSED, so a gated rollout is inert until the flag exists.';

  beforeEach(() => wireBothRules());

  it('mints the merged rule and archives BOTH live rules', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    const result = await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );

    expect(result.resolution).toBe('MERGED');
    expect(result.conventionId).toBe(MERGED);

    const created = argsOf(calls, 'convention.create');
    expect((created?.data as Record<string, unknown>)?.body).toBe(MERGED_BODY);
    expect(created?.data).toMatchObject({
      category: 'ARCHITECTURE',
      kind: 'GOTCHA',
      scopeLevel: 'WORKSPACE',
      originRepoUrl: 'https://github.com/acme/api',
      source: 'CORRECTION',
      status: 'ACTIVE',
    });

    const archives = allArgsOf(calls, 'convention.updateMany');
    expect(archives).toHaveLength(2);
    expect(archives.map((a) => (a.where as { id: string }).id).sort()).toEqual(
      [INCUMBENT, CHALLENGER].sort()
    );
    // Conditional, both of them: an unguarded archive is a second propagation
    // for an act that already happened.
    for (const archive of archives) {
      expect(archive.where).toMatchObject({ status: 'ACTIVE' });
    }
  });

  it('serves the merged rule: the upsert nothing else on this path enqueues', async () => {
    const { client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );

    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'CONVENTION_UPSERT',
        payload: expect.objectContaining({
          conventionId: MERGED,
          body: MERGED_BODY,
        }),
      }),
      expect.anything()
    );
  });

  it('propagates to the sessions that used EITHER rule', async () => {
    const { client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );

    for (const loser of [INCUMBENT, CHALLENGER]) {
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ATOM_SUPERSEDE_PROPAGATE',
          payload: expect.objectContaining({
            supersededAtomId: loser,
            winnerAtomId: MERGED,
          }),
        }),
        expect.anything()
      );
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'CONVENTION_REVOKE',
          payload: expect.objectContaining({
            conventionId: loser,
            cause: 'supersession',
          }),
        }),
        expect.anything()
      );
    }
  });

  it('files a receipt for BOTH losers, each quoting the rule now being served', async () => {
    // The receipt rule, applied to the arm that retires twice: a receipt only one of two
    // losers gets is a receipt the product cannot promise.
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );

    const receipts = allArgsOf(calls, 'atomRetirement.upsert');
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) {
      const create = receipt.create as Record<string, unknown>;
      expect(create.cause).toBe('supersession');
      expect(create.outcome).toBe('retired');
      expect(create.signalRef).toBe(MERGED);
      expect(create.citationCount).toBeNull();
      expect(create.evidence).toContain('fail CLOSED');
      expect(create.evidence).toContain('Merged with the rule it was flagged');
    }
    expect(
      receipts.map((r) => (r.create as { atomId: string }).atomId)
    ).toEqual(
      expect.arrayContaining([`ka_conv_${INCUMBENT}`, `ka_conv_${CHALLENGER}`])
    );
  });

  it('records both losers in the basis: the single-valued column can only name one', async () => {
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );

    const update = argsOf(calls, 'atomConflict.update');
    const data = update?.data as Record<string, unknown>;
    expect(data.supersededAtomId).toBe(INCUMBENT);
    expect(data.basis).toMatchObject({
      ownerAction: 'MERGE',
      humanApproved: true,
      mergedFrom: [INCUMBENT, CHALLENGER],
      mergedConventionId: MERGED,
    });
    // No `agreedWithLadder`: the owner took neither side the ladder ranked, and
    // its absence is what makes Stage-5 telemetry count this as an override.
    expect(data.basis).not.toHaveProperty('agreedWithLadder');
  });

  it('claims the conflict as MERGED, not as KEEP_CHALLENGER', async () => {
    // The idempotency reason the enum value exists: a merge filed under
    // KEEP_CHALLENGER would let a later genuine KEEP_CHALLENGER replay return an
    // idempotent 200 for an archive that never happened.
    const { calls, client } = makeTx();
    wireTx(client);

    await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );

    const claim = allArgsOf(calls, 'atomConflict.updateMany').find(
      (c) => (c.where as Record<string, unknown>)?.resolution === 'ROUTED'
    );
    expect((claim?.data as Record<string, unknown>)?.resolution).toBe('MERGED');
    expect((claim?.data as Record<string, unknown>)?.decidedBy).toBe('OWNER');
  });

  it('refuses a merge with no body: never archive two rules in favour of nothing', async () => {
    const { client } = makeTx();
    wireTx(client);

    await expect(
      new RecommendationService().resolveRoutedConflict(call('MERGE'))
    ).rejects.toThrow(AppError);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('refuses when the CURRENT rule was archived under it', async () => {
    findFirstConvention.mockImplementation(
      async (args: { where: { id: string } }) =>
        args.where.id === INCUMBENT
          ? { id: INCUMBENT, body: 'x', status: 'ARCHIVED', spaceIds: [] }
          : { id: CHALLENGER, body: 'y', status: 'ACTIVE' }
    );

    await expect(
      new RecommendationService().resolveRoutedConflict(
        call('MERGE', MERGED_BODY)
      )
    ).rejects.toThrow(AppError);
  });

  it('rolls the whole merge back when the second rule was archived mid-flight', async () => {
    const { calls, client } = makeTx({ archiveCount: 0 });
    wireTx(client);

    await expect(
      new RecommendationService().resolveRoutedConflict(
        call('MERGE', MERGED_BODY)
      )
    ).rejects.toThrow(AppError);
    // The tx callback threw, so nothing after the failed archive ran.
    expect(
      calls.find((c) => c.method === 'atomRetirement.upsert')
    ).toBeUndefined();
  });

  it('returns the idempotent 200 on a replayed MERGE, and 409 for a different action', async () => {
    findFirstAtomConflict.mockResolvedValue(
      landedConflict({
        resolution: 'MERGED',
        resolvedAt: new Date('2026-08-18T00:00:00Z'),
        resolvedById: USER,
        basis: { mergedConventionId: MERGED, ownerAction: 'MERGE' },
      })
    );
    const { client } = makeTx();
    wireTx(client);

    const replay = await new RecommendationService().resolveRoutedConflict(
      call('MERGE', MERGED_BODY)
    );
    expect(replay.idempotent).toBe(true);
    expect(replay.conventionId).toBe(MERGED);

    await expect(
      new RecommendationService().resolveRoutedConflict(call('KEEP_CHALLENGER'))
    ).rejects.toThrow(AppError);
  });
});
