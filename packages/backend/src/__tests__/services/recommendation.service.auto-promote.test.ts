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
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const findUniqueRecommendation = jest.fn();
const findFirstRecommendation = jest.fn();
const findManyConventions = jest.fn();

// Row count returned by the atomic PENDING→APPROVED claim
// (`recommendation.updateMany`). Default 1 (we won the race); a race test sets it
// to 0 before the call to simulate LOSING the race → the sentinel throws and the
// transaction rolls back. Reset to 1 in beforeEach.
let recClaimCount = 1;

// Tx client surface used inside the approval $transaction callback. Records each
// call so tests can assert the convention.create / recommendation.updateMany args.
const makeTx = (): {
  calls: Array<{ method: string; args: unknown[] }>;
  client: Record<string, unknown>;
} => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const recordCall = (method: string) => (args: unknown) => {
    calls.push({ method, args: [args] });
    if (method === 'convention.create') {
      const data = (args as { data?: Record<string, unknown> })?.data ?? {};
      return Promise.resolve({
        id: 'conv_new',
        body: data.body ?? 'body',
        category: data.category ?? 'OTHER',
        scopeLevel: data.scopeLevel ?? 'WORKSPACE',
        workspaceId: data.workspaceId ?? 'ws_1',
        spaceId: data.spaceId ?? null,
        kind: data.kind ?? 'CONVENTION',
        recommendationId: data.recommendationId ?? null,
        expiresAt: null,
        // Echo the lifecycle marker so the CONVENTION_UPSERT
        // payload (built from `created`) carries it.
        autoProvisional: data.autoProvisional ?? false,
      });
    }
    if (method === 'recommendation.updateMany') {
      return Promise.resolve({ count: recClaimCount });
    }
    return Promise.resolve({});
  };
  const client = {
    convention: {
      updateMany: recordCall('convention.updateMany'),
      create: recordCall('convention.create'),
    },
    recommendation: { updateMany: recordCall('recommendation.updateMany') },
  };
  return { calls, client };
};

const prismaMock = {
  recommendation: {
    findUnique: findUniqueRecommendation,
    findFirst: findFirstRecommendation,
  },
  convention: { findMany: findManyConventions },
  // The challenger check `approve()` runs before it branches on
  // type. Null = "this proposal is in no open conflict", which is what every
  // case in this file is.
  atomConflict: {
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
  },
  $transaction: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));

import { ConventionCategory } from '@prisma/client';

import { RecommendationService } from '@/services/recommendation.service';

beforeEach(() => {
  jest.clearAllMocks();
  recClaimCount = 1;
  findUniqueRecommendation.mockReset();
  findFirstRecommendation.mockReset();
  findManyConventions.mockReset();
  prismaMock.$transaction.mockReset();
  enqueueMock.mockReset();
  bumpContextVersionMock.mockReset();
  appendContextEventMock.mockReset();
  recordReviewCatchMock.mockReset();
});

const pendingLearning = {
  id: 'rec_pref',
  type: 'CONVENTION',
  status: 'PENDING',
  body: 'Prefer named exports over default exports',
  category: null,
  workspaceId: 'ws_1',
  scopeLevel: 'WORKSPACE',
  spaceId: null,
  originatorId: 'user_alice',
  provenance: null,
  expiresAt: null,
};

describe('autoPromoteLearning (auto-insert)', () => {
  it('approves the recommendation + writes an ACTIVE autoApproved convention attributed to the capturer', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingLearning });
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    const result = await svc.autoPromoteLearning({
      recommendationId: 'rec_pref',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
    });

    expect(result).toEqual({ conventionId: 'conv_new' });

    // Recommendation marked APPROVED via the atomic guarded claim,
    // attributed to the capturing user; the where-clause pins status:PENDING.
    const recClaim = calls.find((c) => c.method === 'recommendation.updateMany')
      ?.args?.[0] as {
      where?: Record<string, unknown>;
      data?: Record<string, unknown>;
    };
    expect(recClaim?.where?.status).toBe('PENDING');
    expect(recClaim?.data?.status).toBe('APPROVED');
    expect(recClaim?.data?.resolvedById).toBe('user_alice');

    // Convention: autoApproved, capturer as creator + owner.
    const createData = (
      calls.find((c) => c.method === 'convention.create')?.args?.[0] as {
        data?: Record<string, unknown>;
      }
    )?.data;
    expect(createData?.autoApproved).toBe(true);
    expect(createData?.autoProvisional).toBe(false);
    expect(createData?.kind).toBe('CONVENTION');
    expect(createData?.createdById).toBe('user_alice');
    expect(createData?.ownerId).toBe('user_alice');
    expect(createData?.scopeLevel).toBe('WORKSPACE');
    expect(createData?.recommendationId).toBe('rec_pref');
    expect(createData?.status).toBe('ACTIVE');
  });

  it('enqueues exactly one CONVENTION_UPSERT inside the tx and NO revoke', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingLearning });
    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.autoPromoteLearning({
      recommendationId: 'rec_pref',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
    });

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const [input, tx] = enqueueMock.mock.calls[0];
    expect(input.kind).toBe('CONVENTION_UPSERT');
    // The atom mirrors the row's (false) lifecycle marker.
    expect(input.payload.autoProvisional).toBe(false);
    // Proves the enqueue is inside the tx (second arg is the tx client).
    expect(tx).toBe(client);
    // No contradiction handling on the auto path.
    expect(recordReviewCatchMock).not.toHaveBeenCalled();
    // Version bump + APPROVE audit still happen, inside the tx.
    expect(bumpContextVersionMock).toHaveBeenCalledTimes(1);
    expect(appendContextEventMock).toHaveBeenCalledTimes(1);
    expect(appendContextEventMock.mock.calls[0][0].actorId).toBe('user_alice');
    expect(appendContextEventMock.mock.calls[0][0].action).toBe('APPROVE');
  });

  it('is idempotent - a non-PENDING recommendation is a no-op (no second atom)', async () => {
    findFirstRecommendation.mockResolvedValue({
      ...pendingLearning,
      status: 'APPROVED',
    });

    const svc = new RecommendationService();
    const result = await svc.autoPromoteLearning({
      recommendationId: 'rec_pref',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
    });

    expect(result).toBeNull();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('returns null when the recommendation no longer exists', async () => {
    findFirstRecommendation.mockResolvedValue(null);

    const svc = new RecommendationService();
    const result = await svc.autoPromoteLearning({
      recommendationId: 'gone',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
    });

    expect(result).toBeNull();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  // The out-of-tx PENDING pre-check can pass for two racing callers.
  // The atomic in-tx claim (`updateMany where status:PENDING`) lets exactly one
  // win; the loser sees count===0, the tx rolls back, and no SECOND atom is
  // written. autoPromoteLearning translates the rollback to an idempotent null.
  it('returns null (no second atom) when the atomic claim loses the PENDING→APPROVED race', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingLearning });
    recClaimCount = 0; // lose the race: the atomic claim matches no PENDING row
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    const result = await svc.autoPromoteLearning({
      recommendationId: 'rec_pref',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
    });

    expect(result).toBeNull();
    // The claim was attempted, but no convention was created and nothing was
    // enqueued - the transaction rolled back cleanly.
    expect(calls.some((c) => c.method === 'recommendation.updateMany')).toBe(
      true
    );
    expect(calls.some((c) => c.method === 'convention.create')).toBe(false);
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(bumpContextVersionMock).not.toHaveBeenCalled();
  });
});

describe('autoPromoteLearning: provisional shared write', () => {
  // Emergence recs are category-less (see maybeFireConventionEmergence); the
  // convention lands with category OTHER downstream. What Tier B adds over Tier
  // A is `autoProvisional: true` → the atom enters recall down-weighted and is
  // subject to the provisional decay pass (earn permanence or archive out).
  const pendingConvention = {
    id: 'rec_conv',
    type: 'CONVENTION',
    status: 'PENDING',
    body: 'Retries use exponential backoff capped at thirty seconds',
    category: null,
    workspaceId: 'ws_1',
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    originatorId: null,
    provenance: null,
    expiresAt: null,
  };

  it('writes an ACTIVE provisional CONVENTION attributed to the triggering author', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingConvention });
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    const result = await svc.autoPromoteLearning({
      recommendationId: 'rec_conv',
      workspaceId: 'ws_1',
      capturingUserId: 'user_bob',
      autoProvisional: true,
    });

    expect(result).toEqual({ conventionId: 'conv_new' });

    const createData = (
      calls.find((c) => c.method === 'convention.create')?.args?.[0] as {
        data?: Record<string, unknown>;
      }
    )?.data;
    expect(createData?.autoApproved).toBe(true);
    // The Tier B differentiator: the shared rule enters provisional.
    expect(createData?.autoProvisional).toBe(true);
    expect(createData?.kind).toBe('CONVENTION');
    expect(createData?.createdById).toBe('user_bob');
    expect(createData?.ownerId).toBe('user_bob');
    expect(createData?.status).toBe('ACTIVE');
  });

  it('enqueues one CONVENTION_UPSERT carrying autoProvisional=true and NO revoke', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingConvention });
    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.autoPromoteLearning({
      recommendationId: 'rec_conv',
      workspaceId: 'ws_1',
      capturingUserId: 'user_bob',
      autoProvisional: true,
    });

    const upsert = enqueueMock.mock.calls.find(
      ([input]) => (input as { kind?: string }).kind === 'CONVENTION_UPSERT'
    );
    expect(upsert).toBeDefined();
    expect(
      (upsert?.[0] as { payload: { autoProvisional?: boolean } }).payload
        .autoProvisional
    ).toBe(true);
    // Side-effect-free: the auto path never archives a human-curated rule.
    const revoked = enqueueMock.mock.calls.some(
      ([input]) => (input as { kind?: string }).kind === 'CONVENTION_REVOKE'
    );
    expect(revoked).toBe(false);
    expect(recordReviewCatchMock).not.toHaveBeenCalled();
  });

  it('defaults autoProvisional=false when the flag is omitted (Tier A callers unchanged)', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingConvention });
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.autoPromoteLearning({
      recommendationId: 'rec_conv',
      workspaceId: 'ws_1',
      capturingUserId: 'user_bob',
    });

    const createData = (
      calls.find((c) => c.method === 'convention.create')?.args?.[0] as {
        data?: Record<string, unknown>;
      }
    )?.data;
    expect(createData?.autoProvisional).toBe(false);
  });
});

describe('findContradictingActiveConventions (read-only pre-check)', () => {
  it('resolves a null category to OTHER (the bucket the row is stored under) and queries it', async () => {
    findManyConventions.mockResolvedValue([
      { id: 'c_other', body: 'Use pnpm for all installs', workspaceId: 'ws_1' },
    ]);
    const svc = new RecommendationService();
    const result = await svc.findContradictingActiveConventions({
      workspaceId: 'ws_1',
      category: null,
      body: 'Use pnpm for all install',
    });
    expect(result.map((c) => c.id)).toEqual(['c_other']);
    const where = (
      findManyConventions.mock.calls[0][0] as { where: Record<string, unknown> }
    ).where;
    expect(where.category).toBe(ConventionCategory.OTHER);
  });

  it('returns only same-category ACTIVE conventions Levenshtein-similar past the threshold', async () => {
    findManyConventions.mockResolvedValue([
      { id: 'c_near', body: 'Use pnpm for all installs', workspaceId: 'ws_1' },
      {
        id: 'c_far',
        body: 'Prefer squash merges on the main branch',
        workspaceId: 'ws_1',
      },
    ]);
    const svc = new RecommendationService();
    const result = await svc.findContradictingActiveConventions({
      workspaceId: 'ws_1',
      category: ConventionCategory.TOOLING,
      body: 'Use pnpm for all install',
    });
    expect(result.map((c) => c.id)).toEqual(['c_near']);
    // Scoped to workspace + category + ACTIVE only.
    const where = (
      findManyConventions.mock.calls[0][0] as { where: Record<string, unknown> }
    ).where;
    expect(where).toMatchObject({
      workspaceId: 'ws_1',
      category: ConventionCategory.TOOLING,
      status: 'ACTIVE',
    });
  });

  it('returns [] when no active convention is similar enough (no false contradiction)', async () => {
    findManyConventions.mockResolvedValue([
      {
        id: 'c_far',
        body: 'Deploys go out on Tuesdays after the standup',
        workspaceId: 'ws_1',
      },
    ]);
    const svc = new RecommendationService();
    const result = await svc.findContradictingActiveConventions({
      workspaceId: 'ws_1',
      category: ConventionCategory.TOOLING,
      body: 'Prefer named exports over default exports',
    });
    expect(result).toEqual([]);
  });

  it('excludes the rec’s own prior sibling (no spurious self-supersession)', async () => {
    findManyConventions.mockResolvedValue([
      {
        id: 'c_own_prior',
        body: 'Use pnpm for all installs',
        workspaceId: 'ws_1',
        recommendationId: 'rec_self',
      },
      {
        id: 'c_other',
        body: 'Use pnpm for all installs',
        workspaceId: 'ws_1',
        recommendationId: 'rec_other',
      },
    ]);
    const svc = new RecommendationService();
    const result = await svc.findContradictingActiveConventions({
      workspaceId: 'ws_1',
      category: ConventionCategory.TOOLING,
      body: 'Use pnpm for all install',
      excludeRecommendationId: 'rec_self',
    });
    // Same-rec prior row dropped; a genuinely-different rec's row still contradicts.
    expect(result.map((c) => c.id)).toEqual(['c_other']);
  });
});

describe('approveConvention (human path) - unchanged by the extraction', () => {
  it('writes autoApproved=false (the human-approved path is byte-for-byte)', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_h',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      originatorId: null,
      provenance: null,
      expiresAt: null,
      fact: null,
      skill: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_h', 'ws_1', 'user_admin');

    const createData = (
      calls.find((c) => c.method === 'convention.create')?.args?.[0] as {
        data?: Record<string, unknown>;
      }
    )?.data;
    expect(createData?.autoApproved).toBe(false);
    // A human approval is a full commitment, never provisional.
    expect(createData?.autoProvisional).toBe(false);
    // Attributed to the (human) approver, not an auto capturer.
    expect(createData?.createdById).toBe('user_admin');
  });

  // The human path shares applyApprovedConventionTx, so it is guarded too:
  // if a concurrent Approve/auto-promote resolves the rec between the out-of-tx
  // PENDING read and the atomic claim, the loser surfaces the same 404 as a
  // stale-row Approve (never a second ACTIVE Convention).
  it('surfaces 404 when the atomic claim loses the race (no double-promote)', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_h',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      originatorId: null,
      provenance: null,
      expiresAt: null,
      fact: null,
      skill: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    recClaimCount = 0; // lose the race: the atomic claim matches no PENDING row
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await expect(svc.approve('rec_h', 'ws_1', 'user_admin')).rejects.toThrow(
      /already resolved/
    );
    expect(calls.some((c) => c.method === 'convention.create')).toBe(false);
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});

// A FACT recommendation must write a Fact
// atom, not a Convention. autoPromoteLearning delegates to approveFact
// (the same core the human path uses), attributed to the capturing user.
describe('autoPromoteLearning: FACT routes to the Fact path', () => {
  const pendingFact = {
    id: 'rec_tm',
    type: 'FACT',
    status: 'PENDING',
    body: 'The Acme account requires SOC 2; the decision-maker is the CFO',
    category: null,
    workspaceId: 'ws_1',
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    originatorId: 'user_alice',
    provenance: null,
    expiresAt: null,
    fact: null,
    skill: null,
  };

  it('delegates to approveFact (a Fact, NOT a Convention) and surfaces its id', async () => {
    findFirstRecommendation.mockResolvedValue({ ...pendingFact });
    const svc = new RecommendationService();
    const approveSpy = jest
      .spyOn(svc as unknown as { approveFact: jest.Mock }, 'approveFact')
      .mockResolvedValue({
        recommendationId: 'rec_tm',
        factId: 'tm_new',
      });

    const result = await svc.autoPromoteLearning({
      recommendationId: 'rec_tm',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
      autoProvisional: true,
    });

    // The trial flag reaches the memory, as it reaches a
    // rule. MUTATION: drop the options argument and it goes red.
    expect(approveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'rec_tm', type: 'FACT' }),
      'user_alice',
      undefined,
      { autoProvisional: true }
    );
    // The id is surfaced as `conventionId` (the outcome field the caller reads).
    expect(result).toEqual({ conventionId: 'tm_new' });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('is idempotent - a non-PENDING FACT rec is a no-op', async () => {
    findFirstRecommendation.mockResolvedValue({
      ...pendingFact,
      status: 'APPROVED',
    });
    const svc = new RecommendationService();
    const approveSpy = jest
      .spyOn(svc as unknown as { approveFact: jest.Mock }, 'approveFact')
      .mockResolvedValue({
        recommendationId: 'rec_tm',
        factId: 'tm_new',
      });

    const result = await svc.autoPromoteLearning({
      recommendationId: 'rec_tm',
      workspaceId: 'ws_1',
      capturingUserId: 'user_alice',
    });

    expect(result).toBeNull();
    expect(approveSpy).not.toHaveBeenCalled();
  });
});
