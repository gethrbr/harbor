/**
 * An agent's `wrong:` flag files a disputed pair.
 *
 * What must hold: a flag with a line becomes a proposal plus a ROUTED-bound
 * pair against the live fact, filed as `AGENT` without a notice; and the same
 * flag sent again by a later, cumulative report of the same session files
 * nothing more.
 */
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/lib/utils/metrics.util', () => ({ counter: jest.fn() }));

const createProposal = jest.fn();
const recordAutoContradiction = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getRecommendationService: () => ({
      createProposal,
      recordAutoContradiction,
    }),
  },
}));

import type { PrismaClient } from '@prisma/client';

import {
  AGENT_WRONG_FLAG_CAPTURED_BY,
  MAX_WRONG_FLAG_PAIRS_PER_REPORT,
  fileAgentWrongFlags,
} from '@/services/agent-wrong-flag.service';

const WS = 'ws_1';
const SESSION = 'sess_1';

/** The incumbent is read through `conflict-incumbent.ts`'s ACTIVE read. */
const INCUMBENT = {
  body: 'Production deploys run from the Jenkins job.',
  ownerId: 'u_owner',
  autoProvisional: false,
  source: 'MANUAL',
  createdAt: new Date('2026-10-01T00:00:00Z'),
  recommendationId: null,
  createdBy: { name: 'Dana', email: 'dana@acme.io' },
};

/** Every id asked for is live, in one Space for a rule and the workspace for a fact. */
type IdsAsked = { where: { id: { in: string[] } } };

function fakePrisma() {
  return {
    convention: {
      findMany: jest.fn(({ where }: IdsAsked) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            ...INCUMBENT,
            id,
            category: 'BACKEND',
            scopeLevel: 'PROJECT',
            spaceId: 'p1',
          }))
        )
      ),
    },
    fact: {
      findMany: jest.fn(({ where }: IdsAsked) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            ...INCUMBENT,
            id,
            category: 'OTHER',
            scopeLevel: 'WORKSPACE',
            spaceId: null,
          }))
        )
      ),
    },
    atomConflict: { findFirst: jest.fn().mockResolvedValue(null) },
    recommendation: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}

function file(
  prisma: ReturnType<typeof fakePrisma>,
  flags: Array<{ atomId: string; reason: string }>
): Promise<number> {
  return fileAgentWrongFlags(prisma as unknown as PrismaClient, {
    workspaceId: WS,
    userId: 'u1',
    sessionId: SESSION,
    flags,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  createProposal.mockResolvedValue({ id: 'rec_1' });
  recordAutoContradiction.mockResolvedValue({
    conflictId: 'conf_1',
    resolution: 'ROUTED',
  });
});

describe('fileAgentWrongFlags', () => {
  it('files the agent line as a proposal and pairs it with the rule', async () => {
    const prisma = fakePrisma();
    const filed = await file(prisma, [
      { atomId: 'ka_conv_c1', reason: 'deploys moved to ship prod' },
    ]);

    expect(filed).toBe(1);
    expect(prisma.convention.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: ['c1'] },
      workspaceId: WS,
      status: 'ACTIVE',
    });
    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CONVENTION',
        body: 'deploys moved to ship prod',
        workspaceId: WS,
        sourceId: SESSION,
        capturedBy: AGENT_WRONG_FLAG_CAPTURED_BY,
        originatorId: 'u1',
        // The rule's own reach: keep-new cannot widen a space rule.
        scopeLevel: 'PROJECT',
        spaceId: 'p1',
        relatedAtomIds: ['ka_conv_c1'],
      })
    );
    expect(recordAutoContradiction).toHaveBeenCalledWith({
      workspaceId: WS,
      challengerRecommendationId: 'rec_1',
      incumbentAtomId: 'c1',
      incumbentEntityType: 'CONVENTION',
      detector: 'AGENT',
      notify: false,
      basisExtra: { origin: AGENT_WRONG_FLAG_CAPTURED_BY, sessionId: SESSION },
    });
  });

  it('pairs a fact as a fact incumbent', async () => {
    const prisma = fakePrisma();
    await file(prisma, [{ atomId: 'ka_tmem_t1', reason: 'the logo moved' }]);

    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'FACT',
        relatedAtomIds: ['ka_tmem_t1'],
      })
    );
    expect(recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({
        incumbentAtomId: 't1',
        incumbentEntityType: 'FACT',
      })
    );
  });

  it('files nothing more for a flag this session already filed', async () => {
    const prisma = fakePrisma();
    prisma.recommendation.findFirst.mockResolvedValueOnce({ id: 'rec_old' });

    expect(
      await file(prisma, [{ atomId: 'ka_conv_c1', reason: 'still wrong' }])
    ).toBe(0);
    expect(prisma.recommendation.findFirst.mock.calls[0][0].where).toEqual({
      workspaceId: WS,
      capturedBy: AGENT_WRONG_FLAG_CAPTURED_BY,
      sourceId: SESSION,
      relatedAtomIds: { has: 'ka_conv_c1' },
    });
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('files nothing for a rule that is already disputed', async () => {
    const prisma = fakePrisma();
    prisma.atomConflict.findFirst.mockResolvedValueOnce({ id: 'conf_open' });

    expect(
      await file(prisma, [{ atomId: 'ka_conv_c1', reason: 'out of date' }])
    ).toBe(0);
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('skips a bare number, a doc, and a rule that has gone', async () => {
    const prisma = fakePrisma();
    prisma.convention.findMany.mockResolvedValueOnce([]);

    expect(
      await file(prisma, [
        { atomId: 'ka_conv_c1', reason: '' },
        { atomId: 'ka_doc_d1', reason: 'old doc' },
        { atomId: 'ka_conv_gone', reason: 'gone' },
      ])
    ).toBe(0);
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('pairs against the row a duplicate proposal collapsed into', async () => {
    const prisma = fakePrisma();
    createProposal.mockResolvedValueOnce(null);
    prisma.recommendation.findFirst
      .mockResolvedValueOnce(null) // not filed by this session
      .mockResolvedValueOnce({ id: 'rec_twin' }); // the collapse target

    expect(
      await file(prisma, [{ atomId: 'ka_conv_c1', reason: 'same words' }])
    ).toBe(1);
    expect(recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({ challengerRecommendationId: 'rec_twin' })
    );
  });

  it('keeps going past a flag that throws, and never throws itself', async () => {
    const prisma = fakePrisma();
    createProposal.mockRejectedValueOnce(new Error('db down'));

    expect(
      await file(prisma, [
        { atomId: 'ka_conv_c1', reason: 'one' },
        { atomId: 'ka_tmem_t1', reason: 'two' },
      ])
    ).toBe(1);
  });

  it(`files at most ${MAX_WRONG_FLAG_PAIRS_PER_REPORT} per report`, async () => {
    const prisma = fakePrisma();
    const flags = Array.from({ length: 8 }, (_, i) => ({
      atomId: `ka_conv_c${i}`,
      reason: `reason ${i}`,
    }));

    expect(await file(prisma, flags)).toBe(MAX_WRONG_FLAG_PAIRS_PER_REPORT);
  });
});
