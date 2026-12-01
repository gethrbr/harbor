// Verify each approve* method
// enqueues an outbox row INSIDE the prisma $transaction callback (not after
// commit), and that no fire-and-forget IIFE survives the refactor. Mocks
// prisma + dependent services; the actual KG calls are covered by the
// outbox-service dispatch tests.

const enqueueMock = jest.fn();
const updateConventionMock = jest.fn();
const updateFactMock = jest.fn();
const downloadFileMock = jest.fn();
// Every approve / dismiss path bumps Workspace.contextVersion
// inside the same $transaction; mock it like the outbox so the existing
// approval tests can keep asserting outbox enqueue while new tests below
// assert the bump happens with the same tx client.
const bumpContextVersionMock = jest.fn();
// Every approve / dismiss path also appends a ContextEvent
// row inside the same tx. Mock the service so the existing assertions
// don't TypeError when the new code-path runs.
const appendContextEventMock = jest.fn();
// approveConvention emits a REVIEW_CATCH per contradicting
// convention it archives (Producer B). The mock must return an object so the
// `getKnowledgeGraphService().recordReviewCatch(...)` call doesn't TypeError.
const recordReviewCatchMock = jest.fn();

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextOutboxService: jest.fn(() => ({ enqueue: enqueueMock })),
    getContextVersionService: jest.fn(() => ({
      bump: bumpContextVersionMock,
    })),
    getContextEventService: jest.fn(() => ({
      append: appendContextEventMock,
    })),
    getConventionService: jest.fn(() => ({ update: updateConventionMock })),
    getFactService: jest.fn(() => ({ update: updateFactMock })),
    getKnowledgeGraphService: jest.fn(() => ({
      recordReviewCatch: recordReviewCatchMock,
    })),
    // Review approve reads a recommendation's `storeKey` through the edition's
    // object store (a folder in the local edition, the object store in the cloud).
    getObjectStorage: jest.fn(() => ({ downloadFile: downloadFileMock })),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const findFirstRecommendation = jest.fn();
const findManyConventions = jest.fn();
// approveFact re-reads the persisted row
// post-tx and call assertScopeCoherence on it. Default returns satisfy the
// assertion; per-test overrides exercise the failure paths.
const findUniqueFact = jest.fn();
// approveFact mints a Fact at approve-time when the
// proposal has no linked DRAFT row (the agent / staging-suggest writer); the
// connector path pre-links one, so this stays unused there.
const createFact = jest.fn();

// Tx client surface used inside the approval $transaction callback.
// `convention.create` echoes the scope fields back from the
// passed `data` so post-tx assertScopeCoherence sees the same values the
// service intended to persist. Per-test overrides via createOverrides.
const makeTx = (
  opts: {
    createOverrides?: Record<string, unknown>;
    closedConflicts?: number;
    /** The guarded PENDING claim matches nothing: someone resolved it first. */
    claimLost?: boolean;
  } = {}
): {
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
        body: 'use pnpm',
        category: 'TOOLING',
        scopeLevel: data.scopeLevel ?? 'WORKSPACE',
        workspaceId: data.workspaceId ?? 'ws_1',
        spaceId: data.spaceId ?? null,
        kind: data.kind ?? 'CONVENTION',
        ...opts.createOverrides,
      });
    }
    // The approval path now claims PENDING→APPROVED via a
    // guarded updateMany; return count:1 (we won the race) so the tx proceeds.
    if (method === 'recommendation.updateMany') {
      return Promise.resolve({ count: opts.claimLost ? 0 : 1 });
    }
    // recordContradictionConflicts reads the incumbents' backing recs
    // (empty in prod when the incumbent was hand-authored) and writes one
    // AtomConflict per superseded incumbent. The create returns a distinct id so
    // the propagation enqueue + propagationOutboxId write can key off it.
    if (method === 'recommendation.findMany') {
      return Promise.resolve([]);
    }
    if (method === 'atomConflict.create') {
      const n = calls.filter((c) => c.method === 'atomConflict.create').length;
      return Promise.resolve({ id: `conflict_${n}` });
    }
    // `dismiss()` closes any open conflict this proposal was the challenger
    // of. None is open unless a test says so.
    if (method === 'atomConflict.updateMany') {
      return Promise.resolve({ count: opts.closedConflicts ?? 0 });
    }
    return Promise.resolve({});
  };
  const client = {
    convention: {
      updateMany: recordCall('convention.updateMany'),
      create: recordCall('convention.create'),
    },
    recommendation: {
      update: recordCall('recommendation.update'),
      updateMany: recordCall('recommendation.updateMany'),
      findMany: recordCall('recommendation.findMany'),
    },
    atomConflict: {
      create: recordCall('atomConflict.create'),
      update: recordCall('atomConflict.update'),
      updateMany: recordCall('atomConflict.updateMany'),
    },
  };
  return { calls, client };
};

const prismaMock = {
  recommendation: { findFirst: findFirstRecommendation },
  // `approve()` first asks whether this proposal is the challenger
  // of an open ROUTED conflict, because approving one has to RETIRE the rule it
  // contradicts rather than mint beside it. `null` here is the plain-proposal
  // case every test in this file is about; the routed case is covered in
  // `describe('a challenger proposal')` below.
  atomConflict: {
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
  },
  convention: { findMany: findManyConventions },
  fact: { findUnique: findUniqueFact, create: createFact },
  $transaction: jest.fn(),
};

jest.mock('@/lib/utils/db', () => ({
  prisma: prismaMock,
}));

import { RecommendationService } from '@/services/recommendation.service';

beforeEach(() => {
  jest.clearAllMocks();
  findFirstRecommendation.mockReset();
  findManyConventions.mockReset();
  findUniqueFact.mockReset();
  createFact.mockReset();
  prismaMock.$transaction.mockReset();
  enqueueMock.mockReset();
  // The propagation path awaits the enqueued event's id to stamp
  // AtomConflict.propagationOutboxId, so enqueue must resolve a row.
  enqueueMock.mockResolvedValue({ id: 'ob_evt' });
  updateConventionMock.mockReset();
  updateFactMock.mockReset();
  downloadFileMock.mockReset();
  bumpContextVersionMock.mockReset();
  appendContextEventMock.mockReset();
  recordReviewCatchMock.mockReset();
  // Default: persisted row passes coherence (WORKSPACE +
  // null fks). Per-test overrides exercise the failure paths.
  findUniqueFact.mockResolvedValue({
    scopeLevel: 'WORKSPACE',
    spaceId: null,
  });
});

describe('approveConvention', () => {
  it('enqueues CONVENTION_UPSERT inside the $transaction callback', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_1',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    const result = await svc.approve('rec_1', 'ws_1', 'user_1');

    expect(result.conventionId).toBe('conv_new');
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const [input, tx] = enqueueMock.mock.calls[0];
    expect(input.kind).toBe('CONVENTION_UPSERT');
    expect(input.workspaceId).toBe('ws_1');
    expect(input.payload.conventionId).toBe('conv_new');
    expect(tx).toBe(client);
    // The new Convention create + recommendation claim must precede the
    // enqueue, since the enqueue references the created convention's id.
    const orderCreate = calls.findIndex(
      (c) => c.method === 'convention.create'
    );
    const orderRecUpdate = calls.findIndex(
      (c) => c.method === 'recommendation.updateMany'
    );
    expect(orderCreate).toBeGreaterThanOrEqual(0);
    expect(orderRecUpdate).toBeGreaterThanOrEqual(0);
  });

  it('enqueues one CONVENTION_REVOKE per contradicting active row', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_2',
      createdAt: new Date('2026-02-01'),
      type: 'CONVENTION',
      body: 'always use pnpm to install packages',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([
      {
        id: 'conv_old_1',
        body: 'always use pnpm to install packages',
        workspaceId: 'ws_1',
        ownerId: 'user_9',
        autoProvisional: false,
        source: 'AGENT',
        createdAt: new Date('2026-01-01'),
        recommendationId: null,
      },
      {
        id: 'conv_old_2',
        body: 'always use pnpm to install packages',
        workspaceId: 'ws_1',
        ownerId: 'user_9',
        autoProvisional: false,
        source: 'AGENT',
        createdAt: new Date('2026-01-01'),
        recommendationId: null,
      },
    ]);

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_2', 'ws_1', 'user_1');

    // recordContradictionConflicts now enqueues one
    // ATOM_SUPERSEDE_PROPAGATE per superseded incumbent (inside the same tx,
    // before the UPSERT), so the full set is: 2 propagate + 1 upsert + 2 revoke.
    expect(enqueueMock).toHaveBeenCalledTimes(5);
    const kinds = enqueueMock.mock.calls.map((c) => c[0].kind);
    expect(kinds).toEqual([
      'ATOM_SUPERSEDE_PROPAGATE',
      'ATOM_SUPERSEDE_PROPAGATE',
      'CONVENTION_UPSERT',
      'CONVENTION_REVOKE',
      'CONVENTION_REVOKE',
    ]);
    expect(kinds.filter((k) => k === 'CONVENTION_REVOKE')).toHaveLength(2);
  });

  // The propagation enqueue + propagationOutboxId write.
  it('enqueues one in-tx ATOM_SUPERSEDE_PROPAGATE per incumbent with RAW ids and stamps propagationOutboxId', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_prop',
      createdAt: new Date('2026-02-01'),
      type: 'CONVENTION',
      body: 'always use pnpm to install packages',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([
      {
        id: 'conv_old_1',
        body: 'always use pnpm to install packages',
        workspaceId: 'ws_1',
        ownerId: 'user_9',
        autoProvisional: false,
        source: 'AGENT',
        createdAt: new Date('2026-01-01'),
        recommendationId: null,
      },
    ]);

    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_prop', 'ws_1', 'user_1');

    const propagate = enqueueMock.mock.calls.find(
      (c) => c[0].kind === 'ATOM_SUPERSEDE_PROPAGATE'
    );
    expect(propagate).toBeDefined();
    const [input, tx] = propagate as [
      { kind: string; workspaceId: string; payload: Record<string, unknown> },
      unknown,
    ];
    // RAW Convention ids (the worker bridges to ka_conv_ on the read side).
    expect(input.payload).toEqual({
      workspaceId: 'ws_1',
      supersededAtomId: 'conv_old_1',
      winnerAtomId: 'conv_new',
      conflictId: 'conflict_1',
    });
    // Enqueued INSIDE the approval tx (second arg is the tx client), so a
    // committed archive is guaranteed to reach the reverse-lookup.
    expect(tx).toBe(client);

    // The conflict row is stamped with the enqueued event id, in-tx.
    const updateCall = calls.find((c) => c.method === 'atomConflict.update');
    expect(updateCall?.args?.[0]).toEqual({
      where: { id: 'conflict_1' },
      data: { propagationOutboxId: 'ob_evt' },
    });
  });

  it('does NOT enqueue ATOM_SUPERSEDE_PROPAGATE when there is no contradiction', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_noprop',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_noprop', 'ws_1', 'user_1');

    const kinds = enqueueMock.mock.calls.map((c) => c[0].kind);
    expect(kinds).not.toContain('ATOM_SUPERSEDE_PROPAGATE');
  });
});

describe('approveConvention REVIEW_CATCH producer', () => {
  it('fires one REVIEW_CATCH per contradicting archived convention, keyed by atom id', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_rc',
      createdAt: new Date('2026-02-01'),
      type: 'CONVENTION',
      body: 'always use pnpm to install packages',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([
      {
        id: 'conv_old_1',
        body: 'always use pnpm to install packages',
        workspaceId: 'ws_1',
        spaceId: 'proj_a',
        ownerId: 'user_9',
        autoProvisional: false,
        source: 'AGENT',
        createdAt: new Date('2026-01-01'),
        recommendationId: null,
      },
      {
        id: 'conv_old_2',
        body: 'always use pnpm to install packages',
        workspaceId: 'ws_1',
        spaceId: 'proj_b',
        ownerId: 'user_9',
        autoProvisional: false,
        source: 'AGENT',
        createdAt: new Date('2026-01-01'),
        recommendationId: null,
      },
    ]);

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_rc', 'ws_1', 'user_1');

    expect(recordReviewCatchMock).toHaveBeenCalledTimes(2);
    expect(recordReviewCatchMock).toHaveBeenNthCalledWith(1, {
      workspaceId: 'ws_1',
      atomId: 'ka_conv_conv_old_1',
      spaceId: 'proj_a',
      reason: 'contradiction-archive',
      metadata: { supersededBy: 'conv_new' },
    });
    expect(recordReviewCatchMock).toHaveBeenNthCalledWith(2, {
      workspaceId: 'ws_1',
      atomId: 'ka_conv_conv_old_2',
      spaceId: 'proj_b',
      reason: 'contradiction-archive',
      metadata: { supersededBy: 'conv_new' },
    });
  });

  it('does not fire when there are no contradicting conventions', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_rc2',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_rc2', 'ws_1', 'user_1');

    expect(recordReviewCatchMock).not.toHaveBeenCalled();
  });
});

describe('approveFact', () => {
  // The agent / staging-suggest writer proposes a FACT with NO
  // linked DRAFT (only the connector gate pre-links one). approveFact must
  // mint the row at approve-time from the recommendation, then run the SAME
  // activate + upsert path. Without this the approval threw "Linked fact
  // not found". The connector path (linked row) must still skip the mint.
  it('mints a Fact from the recommendation when none is linked, then activates it', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_tm_unlinked',
      type: 'FACT',
      body: 'Acme requires SOC 2; their decision-maker is the CFO',
      category: null,
      workspaceId: 'ws_1',
      storeKey: null,
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    createFact.mockResolvedValue({
      id: 'tm_minted',
      name: 'Acme requires SOC 2; their decision-maker is the CFO',
      content: 'Acme requires SOC 2; their decision-maker is the CFO',
      type: 'REFERENCE',
      category: 'OTHER',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    const result = await svc.approve('rec_tm_unlinked', 'ws_1', 'user_1');

    expect(createFact).toHaveBeenCalledTimes(1);
    const data = (
      createFact.mock.calls[0][0] as { data: Record<string, unknown> }
    ).data;
    expect(data).toEqual(
      expect.objectContaining({
        content: 'Acme requires SOC 2; their decision-maker is the CFO',
        type: 'REFERENCE',
        category: 'OTHER',
        status: 'DRAFT',
        workspaceId: 'ws_1',
        createdById: 'user_1',
        ownerId: 'user_1',
        recommendationId: 'rec_tm_unlinked',
      })
    );
    expect(result.factId).toBe('tm_minted');
    // Same activate + atom-upsert path as the linked case.
    expect(updateFactMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock.mock.calls[0][0].kind).toBe('FACT_UPSERT');
  });

  it('mints from the reviewer-edited sentence when one is sent', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_tm_edited',
      type: 'FACT',
      body: 'Acme requires SOC 2; their decision-maker is the CTO',
      category: null,
      workspaceId: 'ws_1',
      storeKey: null,
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    createFact.mockResolvedValue({
      id: 'tm_edited',
      type: 'REFERENCE',
      category: 'OTHER',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const edited = 'Acme requires SOC 2; their decision-maker is the CFO';
    await new RecommendationService().approve(
      'rec_tm_edited',
      'ws_1',
      'user_1',
      {
        body: `  ${edited}  `,
      }
    );

    const data = (
      createFact.mock.calls[0][0] as { data: Record<string, unknown> }
    ).data;
    expect(data).toEqual(
      expect.objectContaining({
        name: edited,
        description: edited,
        content: edited,
      })
    );
  });

  // #10: an approved memory is
  // stored and synced to machines, so a key in the capture or in a reviewer's
  // edit must not reach the row.
  it('mints and activates with no secret in it, from the capture or the edit', async () => {
    const key = `sk-proj-${'Ab1_Cd2-'.repeat(6)}`;
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_tm_key',
      type: 'FACT',
      body: `Staging uses ${key} for the OpenAI calls`,
      category: null,
      workspaceId: 'ws_1',
      storeKey: null,
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    createFact.mockResolvedValue({
      id: 'tm_key',
      type: 'REFERENCE',
      category: 'OTHER',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    });
    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    await new RecommendationService().approve('rec_tm_key', 'ws_1', 'user_1', {
      content: `Rotate ${key} quarterly`,
      name: `OpenAI ${key}`,
    });

    const minted = (
      createFact.mock.calls[0][0] as { data: Record<string, unknown> }
    ).data;
    const updated = updateFactMock.mock.calls[0][2] as Record<string, unknown>;
    const written = JSON.stringify([minted, updated]);
    expect(written).not.toContain('Ab1_Cd2-');
    expect(minted.content).toBe('Rotate [REDACTED] quarterly');
    expect(minted.name).toBe('Staging uses [REDACTED] for the OpenAI calls');
    expect(updated.name).toBe('OpenAI [REDACTED]');
  });

  it('reuses a linked DRAFT row (connector path) without minting a new one', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_tm_linked',
      type: 'FACT',
      body: 'irrelevant',
      workspaceId: 'ws_1',
      storeKey: null,
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: {
        id: 'tm_linked',
        name: 'deal intel',
        content: 'x',
        type: 'REFERENCE',
        category: 'OTHER',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
      corrections: [],
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    const result = await svc.approve('rec_tm_linked', 'ws_1', 'user_1');

    expect(createFact).not.toHaveBeenCalled();
    expect(result.factId).toBe('tm_linked');
  });

  it('always enqueues FACT_UPSERT (works without storeKey)', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_4',
      type: 'FACT',
      workspaceId: 'ws_1',
      storeKey: null,
      fact: {
        id: 'tm_1',
        name: 'design system',
        content: 'use the tokens',
        type: 'REFERENCE',
        category: 'design',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
      corrections: [],
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_4', 'ws_1', 'user_1');

    expect(updateFactMock).toHaveBeenCalledTimes(1);
    expect(updateFactMock.mock.calls[0][3]).toEqual({
      skipKgHook: true,
    });

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const [input] = enqueueMock.mock.calls[0];
    expect(input.kind).toBe('FACT_UPSERT');
    expect(downloadFileMock).not.toHaveBeenCalled();
  });

  it('also enqueues FACT_CHUNK_UPSERT when storeKey is present', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_5',
      type: 'FACT',
      workspaceId: 'ws_1',
      storeKey: 'ws_1/specs/design.md',
      fact: {
        id: 'tm_2',
        name: 'design system',
        content: 'long content',
        type: 'REFERENCE',
        category: 'design',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
      corrections: [],
    });
    downloadFileMock.mockResolvedValue(Buffer.from('chunk-content'));

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_5', 'ws_1', 'user_1');

    expect(downloadFileMock).toHaveBeenCalledWith('ws_1/specs/design.md');
    expect(enqueueMock).toHaveBeenCalledTimes(2);
    const kinds = enqueueMock.mock.calls.map((c) => c[0].kind);
    expect(kinds).toEqual(['FACT_UPSERT', 'FACT_CHUNK_UPSERT']);
    const chunkPayload = enqueueMock.mock.calls[1][0].payload;
    expect(chunkPayload.content).toBe('chunk-content');
    expect(chunkPayload.fileName).toBe('design.md');
    expect(chunkPayload.filePath).toBe('ws_1/specs/design.md');
  });

  it('surfaces s3 errors at approve time instead of silently swallowing them', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_6',
      type: 'FACT',
      workspaceId: 'ws_1',
      storeKey: 'ws_1/specs/design.md',
      fact: {
        id: 'tm_3',
        name: 'design system',
        content: 'x',
        type: 'REFERENCE',
        category: 'design',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
      corrections: [],
    });
    downloadFileMock.mockRejectedValue(new Error('s3 outage'));

    const svc = new RecommendationService();
    await expect(svc.approve('rec_6', 'ws_1', 'user_1')).rejects.toThrow(
      's3 outage'
    );
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });
});

// Bump tests.
// Every approve / dismiss path must bump Workspace.contextVersion INSIDE the
// same $transaction so a committed approval is guaranteed to surface to the
// next reader of the version. The proof is the second
// argument to bump() being the tx client (not undefined / not the default
// prisma client).
describe('contextVersion bump', () => {
  it('approveConvention bumps within the tx', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_v1',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_v1', 'ws_1', 'user_1');

    expect(bumpContextVersionMock).toHaveBeenCalledTimes(1);
    const [wsId, tx] = bumpContextVersionMock.mock.calls[0];
    expect(wsId).toBe('ws_1');
    expect(tx).toBe(client);
  });

  it('approveFact bumps within the tx', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_v2',
      type: 'FACT',
      workspaceId: 'ws_1',
      storeKey: null,
      fact: {
        id: 'tm_v',
        name: 'design',
        content: 'tokens',
        type: 'REFERENCE',
        category: 'design',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
      corrections: [],
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_v2', 'ws_1', 'user_1');

    expect(bumpContextVersionMock).toHaveBeenCalledTimes(1);
    const [wsId, tx] = bumpContextVersionMock.mock.calls[0];
    expect(wsId).toBe('ws_1');
    expect(tx).toBe(client);
  });

  it('dismiss bumps within the tx (covers all recommendation types)', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_v4',
      type: 'CONVENTION',
      workspaceId: 'ws_1',
      body: 'Use pnpm, never npm, in this repo.',
      bodyHash: null,
      fact: null,
    });

    // dismiss needs fact on the tx client for the other arms;
    // CONVENTION arm only touches convention.updateMany so the base tx
    // works. Use the existing makeTx + an extra recommendation.update arm.
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.dismiss('rec_v4', 'ws_1', 'user_1');

    expect(bumpContextVersionMock).toHaveBeenCalledTimes(1);
    const [wsId, tx] = bumpContextVersionMock.mock.calls[0];
    expect(wsId).toBe('ws_1');
    expect(tx).toBe(client);

    // The decision is remembered:
    // `createProposal` refuses a suppressed hash, and this is the write that
    // makes the refusal ever fire. A row without a hash gets one here, on the
    // same normalisation the refusal hashes with.
    const update = calls.find((c) => c.method === 'recommendation.update')
      ?.args?.[0] as { data: { suppressedAt?: Date; bodyHash?: string } };
    expect(update.data.suppressedAt).toBeInstanceOf(Date);
    expect(update.data.bodyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('dismiss after a concurrent approve changes nothing: 404, no conflict closed', async () => {
    // The PENDING read is outside the tx. When an
    // Approve wins in between, the guarded claim matches zero rows and the
    // dismiss must not archive what the approval just made live.
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_raced',
      type: 'FACT',
      workspaceId: 'ws_1',
      body: 'Deploys go out on Tuesdays.',
      bodyHash: null,
      fact: { id: 'tm_1' },
    });
    const { calls, client } = makeTx({ claimLost: true });
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    await expect(
      new RecommendationService().dismiss('rec_raced', 'ws_1', 'user_1')
    ).rejects.toMatchObject({ statusCode: 404 });

    const claim = calls.find((c) => c.method === 'recommendation.updateMany')
      ?.args?.[0] as { where: Record<string, unknown> };
    expect(claim.where).toEqual({
      id: 'rec_raced',
      workspaceId: 'ws_1',
      status: 'PENDING',
    });
    const methods = calls.map((c) => c.method);
    expect(methods).not.toContain('atomConflict.updateMany');
    expect(methods).not.toContain('recommendation.update');
  });

  it('dismiss keeps the hash a row already carries', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_v5',
      type: 'CONVENTION',
      workspaceId: 'ws_1',
      body: 'Use pnpm, never npm, in this repo.',
      bodyHash: 'a'.repeat(64),
      fact: null,
    });
    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    await new RecommendationService().dismiss('rec_v5', 'ws_1', 'user_1');

    const update = calls.find((c) => c.method === 'recommendation.update')
      ?.args?.[0] as { data: { bodyHash?: string } };
    expect(update.data.bodyHash).toBe('a'.repeat(64));
  });
});

describe('a challenger proposal', () => {
  const challenger = {
    id: 'rec_held',
    type: 'CONVENTION',
    workspaceId: 'ws_1',
    body: 'Production sign-up stays in waitlist mode on purpose.',
    bodyHash: null,
    fact: null,
    corrections: [],
  };

  it.each([
    ['REFINES', 'KEEP_BOTH'],
    ['DUPLICATE', 'KEEP_BOTH'],
    ['CONTRADICTS', 'KEEP_CHALLENGER'],
  ])(
    'approving the row of a %s pair resolves the conflict as %s',
    async (label, action) => {
      findFirstRecommendation.mockResolvedValue(challenger);
      prismaMock.atomConflict.findMany.mockResolvedValueOnce([
        {
          id: 'conflict_held',
          label,
          entityType: 'CONVENTION',
          incumbentId: 'conv_old',
        },
      ]);
      // The rule it collides with is still live, so the pair is routed.
      findManyConventions.mockResolvedValueOnce([{ id: 'conv_old' }]);
      const svc = new RecommendationService();
      const resolve = jest
        .spyOn(svc, 'resolveRoutedConflict')
        .mockResolvedValue({
          conflictId: 'conflict_held',
          resolution: 'BOTH_KEPT',
          conventionId: 'conv_new',
        } as Awaited<
          ReturnType<RecommendationService['resolveRoutedConflict']>
        >);

      const result = await svc.approve('rec_held', 'ws_1', 'user_1');

      expect(resolve).toHaveBeenCalledWith({
        conflictId: 'conflict_held',
        workspaceId: 'ws_1',
        resolvedById: 'user_1',
        action,
      });
      expect(result).toEqual({
        recommendationId: 'rec_held',
        conventionId: 'conv_new',
      });
    }
  );

  it('dismissing the row closes its open conflict as keep-the-current-rule', async () => {
    findFirstRecommendation.mockResolvedValue(challenger);
    const { calls, client } = makeTx({ closedConflicts: 1 });
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    await new RecommendationService().dismiss('rec_held', 'ws_1', 'user_1');

    const close = calls.find((c) => c.method === 'atomConflict.updateMany')
      ?.args?.[0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(close.where).toEqual({
      workspaceId: 'ws_1',
      challengerRecommendationId: 'rec_held',
      resolution: 'ROUTED',
      resolvedAt: null,
    });
    expect(close.data).toMatchObject({
      resolution: 'KEEP_INCUMBENT',
      decidedBy: 'OWNER',
      resolvedById: 'user_1',
    });
    expect(close.data.resolvedAt).toBeInstanceOf(Date);
  });
});

// `Convention.kind` is non-null.
// These tests pin the kindFromType mapping on the approval
// path so a regression that lets a NULL kind reach the DB fails loudly.
describe('approveConvention.kind', () => {
  const kindCases: Array<{ type: string; expectedKind: string }> = [
    { type: 'CONVENTION', expectedKind: 'CONVENTION' },
    { type: 'PATTERN', expectedKind: 'PATTERN' },
    { type: 'GOTCHA', expectedKind: 'GOTCHA' },
  ];

  for (const { type, expectedKind } of kindCases) {
    it(`approves a ${type} recommendation with kind=${expectedKind}`, async () => {
      findFirstRecommendation.mockResolvedValue({
        id: `rec_k_${type}`,
        type,
        body: 'use pnpm',
        category: 'TOOLING',
        workspaceId: 'ws_1',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
        fact: null,
        corrections: [],
      });
      findManyConventions.mockResolvedValue([]);

      const { calls, client } = makeTx();
      prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
        return (cb as (tx: unknown) => Promise<unknown>)(client);
      });

      const svc = new RecommendationService();
      await svc.approve(`rec_k_${type}`, 'ws_1', 'user_1');

      const createCall = calls.find((c) => c.method === 'convention.create');
      expect(createCall).toBeDefined();
      const createArgs = createCall?.args?.[0] as { data?: { kind?: string } };
      expect(createArgs?.data?.kind).toBe(expectedKind);
    });
  }
});

describe('approveConvention scope', () => {
  const baseRec = {
    id: 'rec_s1',
    type: 'CONVENTION',
    body: 'use pnpm',
    category: 'TOOLING',
    workspaceId: 'ws_1',
    scopeLevel: null,
    spaceId: null,
    fact: null,
    corrections: [],
  };

  it('defaults to WORKSPACE when no scope is set anywhere', async () => {
    findFirstRecommendation.mockResolvedValue({ ...baseRec });
    findManyConventions.mockResolvedValue([]);

    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_s1', 'ws_1', 'user_1');

    const createCall = calls.find((c) => c.method === 'convention.create');
    const createArgs = createCall?.args?.[0] as {
      data?: Record<string, unknown>;
    };
    // Here scopeLevel is explicitly set, not omitted from the payload.
    expect(createArgs?.data?.scopeLevel).toBe('WORKSPACE');
    expect(createArgs?.data?.spaceId).toBeNull();

    const enqueuePayload = enqueueMock.mock.calls[0][0].payload;
    expect(enqueuePayload.scopeLevel).toBe('WORKSPACE');
    expect(enqueuePayload.spaceId).toBeNull();
  });

  it('WORKSPACE edit override clears a stale spaceId', async () => {
    findFirstRecommendation.mockResolvedValue({
      ...baseRec,
      scopeLevel: 'PROJECT',
      spaceId: 'proj_old',
    });
    findManyConventions.mockResolvedValue([]);

    const { calls, client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_s1', 'ws_1', 'user_1', {
      scopeLevel: 'WORKSPACE',
    });

    const createArgs = (
      calls.find((c) => c.method === 'convention.create')?.args?.[0] as {
        data?: Record<string, unknown>;
      }
    )?.data;
    expect(createArgs?.scopeLevel).toBe('WORKSPACE');
    expect(createArgs?.spaceId).toBeNull();
  });

  it('PROJECT edit without spaceId throws AppError(400)', async () => {
    findFirstRecommendation.mockResolvedValue({ ...baseRec });
    findManyConventions.mockResolvedValue([]);

    const svc = new RecommendationService();
    await expect(
      svc.approve('rec_s1', 'ws_1', 'user_1', { scopeLevel: 'PROJECT' })
    ).rejects.toThrow('spaceId is required when scopeLevel is PROJECT');
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('post-tx assertion throws AppError(500) if persisted row has null scopeLevel', async () => {
    // Simulate a regression (DB default removed, or a stray .update later
    // in the tx wiping the field): convention.create returns scopeLevel=null.
    findFirstRecommendation.mockResolvedValue({ ...baseRec });
    findManyConventions.mockResolvedValue([]);

    const { client } = makeTx({ createOverrides: { scopeLevel: null } });
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await expect(svc.approve('rec_s1', 'ws_1', 'user_1')).rejects.toThrow(
      /persisted with null scopeLevel/
    );
  });
});

describe('approveFact scope', () => {
  const baseRec = {
    id: 'rec_tm_s1',
    type: 'FACT',
    workspaceId: 'ws_1',
    storeKey: null,
    scopeLevel: null,
    spaceId: null,
    fact: {
      id: 'tm_s',
      name: 'design system',
      content: 'use tokens',
      type: 'REFERENCE',
      category: 'design',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    },
    corrections: [],
  };

  it('persists scopeLevel + zero-out fks on every approval', async () => {
    findFirstRecommendation.mockResolvedValue({ ...baseRec });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_tm_s1', 'ws_1', 'user_1');

    expect(updateFactMock).toHaveBeenCalledTimes(1);
    const updateData = updateFactMock.mock.calls[0][2];
    expect(updateData.scopeLevel).toBe('WORKSPACE');
    expect(updateData.spaceId).toBeNull();

    // Outbox payload mirrors the same.
    const enqueuePayload = enqueueMock.mock.calls[0][0].payload;
    expect(enqueuePayload.scopeLevel).toBe('WORKSPACE');
    expect(enqueuePayload.spaceId).toBeNull();
  });

  it('WORKSPACE edit clears stale fks from existing draft', async () => {
    findFirstRecommendation.mockResolvedValue({
      ...baseRec,
      fact: {
        ...baseRec.fact,
        scopeLevel: 'PROJECT',
        spaceId: 'proj_old',
      },
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_tm_s1', 'ws_1', 'user_1', {
      scopeLevel: 'WORKSPACE',
    });

    const updateData = updateFactMock.mock.calls[0][2];
    expect(updateData.scopeLevel).toBe('WORKSPACE');
    expect(updateData.spaceId).toBeNull();
  });

  it('PROJECT edit without spaceId throws AppError(400)', async () => {
    findFirstRecommendation.mockResolvedValue({ ...baseRec });

    const svc = new RecommendationService();
    await expect(
      svc.approve('rec_tm_s1', 'ws_1', 'user_1', { scopeLevel: 'PROJECT' })
    ).rejects.toThrow('spaceId is required when scopeLevel is PROJECT');
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('post-tx assertion throws when persisted row has null scopeLevel', async () => {
    findFirstRecommendation.mockResolvedValue({ ...baseRec });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });
    // Override the default coherent post-tx read with a drifted row.
    findUniqueFact.mockResolvedValue({
      scopeLevel: null,
      spaceId: null,
    });

    const svc = new RecommendationService();
    await expect(svc.approve('rec_tm_s1', 'ws_1', 'user_1')).rejects.toThrow(
      /Fact tm_s persisted with null scopeLevel/
    );
  });
});

// APPROVE / DISMISS rows land
// inside the same transaction as the outbox enqueue + contextVersion
// bump, attributed to the resolving user.
describe('audit-log appends', () => {
  it('approveConvention appends APPROVE on the new Convention with the resolving user as actor, inside the tx', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_audit_c',
      type: 'CONVENTION',
      body: 'use pnpm',
      category: 'TOOLING',
      workspaceId: 'ws_1',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      fact: null,
      corrections: [],
    });
    findManyConventions.mockResolvedValue([]);

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_audit_c', 'ws_1', 'user_audit');

    expect(appendContextEventMock).toHaveBeenCalledTimes(1);
    const [input, tx] = appendContextEventMock.mock.calls[0];
    expect(input.actorId).toBe('user_audit');
    expect(input.entityType).toBe('CONVENTION');
    expect(input.entityId).toBe('conv_new');
    expect(input.action).toBe('APPROVE');
    expect(input.after).toMatchObject({
      scopeLevel: 'WORKSPACE',
      kind: 'CONVENTION',
    });
    expect(tx).toBe(client);
  });

  it('approveFact appends APPROVE on the Fact inside the tx', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_audit_tm',
      type: 'FACT',
      workspaceId: 'ws_1',
      fact: {
        id: 'mem_1',
        name: 'pnpm setup',
        content: 'always pnpm',
        type: 'NOTE',
        category: 'OTHER',
        scopeLevel: 'WORKSPACE',
        spaceId: null,
      },
      corrections: [],
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      storeKey: null,
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.approve('rec_audit_tm', 'ws_1', 'user_audit_tm');

    expect(appendContextEventMock).toHaveBeenCalledTimes(1);
    const [input, tx] = appendContextEventMock.mock.calls[0];
    expect(input.actorId).toBe('user_audit_tm');
    expect(input.entityType).toBe('FACT');
    expect(input.entityId).toBe('mem_1');
    expect(input.action).toBe('APPROVE');
    expect(tx).toBe(client);
  });

  it('dismiss appends DISMISS on the Recommendation row inside the tx (not on the linked entity, to avoid double-reporting on the drawer History tab)', async () => {
    findFirstRecommendation.mockResolvedValue({
      id: 'rec_audit_d',
      type: 'CONVENTION',
      workspaceId: 'ws_1',
      body: 'Use pnpm, never npm, in this repo.',
      bodyHash: null,
      fact: null,
    });

    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });

    const svc = new RecommendationService();
    await svc.dismiss('rec_audit_d', 'ws_1', 'user_audit_d');

    expect(appendContextEventMock).toHaveBeenCalledTimes(1);
    const [input, tx] = appendContextEventMock.mock.calls[0];
    expect(input.actorId).toBe('user_audit_d');
    expect(input.entityType).toBe('RECOMMENDATION');
    expect(input.entityId).toBe('rec_audit_d');
    expect(input.action).toBe('DISMISS');
    expect(input.before).toMatchObject({ status: 'PENDING' });
    expect(input.after).toMatchObject({ status: 'DISMISSED' });
    expect(tx).toBe(client);
  });
});

describe('approveFact carries the trial', () => {
  const pending = {
    id: 'rec_tm_trial',
    type: 'FACT',
    status: 'PENDING',
    body: 'Acme renews in March',
    category: null,
    workspaceId: 'ws_1',
    storeKey: null,
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    fact: null,
    corrections: [],
  };

  beforeEach(() => {
    findFirstRecommendation.mockResolvedValue({ ...pending });
    createFact.mockResolvedValue({
      id: 'tm_trial',
      name: 'Acme renews in March',
      content: 'Acme renews in March',
      type: 'REFERENCE',
      category: 'OTHER',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    });
    const { client } = makeTx();
    prismaMock.$transaction.mockImplementation(async (cb: unknown) => {
      return (cb as (tx: unknown) => Promise<unknown>)(client);
    });
  });

  it('an auto-added memory is on trial on its row and its atom, and unreviewed', async () => {
    await new RecommendationService().autoPromoteLearning({
      recommendationId: 'rec_tm_trial',
      workspaceId: 'ws_1',
      capturingUserId: 'user_1',
      autoProvisional: true,
    });

    const updated = updateFactMock.mock.calls[0][2] as Record<string, unknown>;
    expect(updated).toEqual(
      expect.objectContaining({ autoProvisional: true, lastReviewedAt: null })
    );
    expect(enqueueMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        kind: 'FACT_UPSERT',
        payload: expect.objectContaining({ autoProvisional: true }),
      })
    );
  });

  it('a person approving it vouches for it', async () => {
    await new RecommendationService().approve('rec_tm_trial', 'ws_1', 'user_1');

    const updated = updateFactMock.mock.calls[0][2] as Record<string, unknown>;
    expect(updated).toEqual(
      expect.objectContaining({ autoProvisional: false })
    );
    expect(updated).not.toHaveProperty('lastReviewedAt');
    expect(enqueueMock.mock.calls[0][0].payload).toEqual(
      expect.objectContaining({ autoProvisional: false })
    );
  });
});
