/**
 * One claim that a live rule or fact is wrong, filed as
 * a proposal paired with the incumbent. What must hold: the door is closed
 * only by what recall marks (an open CONTRADICTS pair), never by a neighbour
 * hold; the incumbent is read through the two-table bridge
 * (`conflict-incumbent.ts`), so a fact is an incumbent like a rule; and an
 * agent's claim is filed as an agent's, not a person's.
 */
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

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
  AGENT_CLAIM_FILING,
  fileDisputedPair,
} from '@/services/disputed-pair.service';

const WS = 'ws_1';
const SESSION = 'sess_1';
const CLAIM = 'Deploys moved to `ship prod`.';

interface OpenConflict {
  id: string;
  label: 'CONTRADICTS' | 'REFINES' | 'DUPLICATE';
  resolution: 'ROUTED' | 'PENDING' | 'RESOLVED';
}
interface ConflictWhere {
  label?: string;
  resolution: { in: string[] };
}

/** The columns `readActiveIncumbents` selects, for a rule or a fact. */
const live = (id: string, spaceId: string | null = null) => ({
  id,
  body: 'Production deploys run from the Jenkins job.',
  category: 'BACKEND',
  ownerId: 'u_owner',
  autoProvisional: false,
  source: 'MANUAL',
  createdAt: new Date('2026-10-01T00:00:00Z'),
  recommendationId: 'rec_live',
  scopeLevel: spaceId ? 'PROJECT' : 'WORKSPACE',
  spaceId,
  createdBy: { name: 'Dana', email: 'dana@acme.io' },
});

function fakePrisma(opts: {
  rule?: ReturnType<typeof live>;
  fact?: ReturnType<typeof live>;
  conflicts?: OpenConflict[];
}) {
  const conflicts = opts.conflicts ?? [];
  return {
    convention: {
      findMany: jest.fn().mockResolvedValue(opts.rule ? [opts.rule] : []),
    },
    fact: {
      findMany: jest.fn().mockResolvedValue(opts.fact ? [opts.fact] : []),
    },
    atomConflict: {
      // Answers the way the index would: by the label and resolutions asked.
      findFirst: jest.fn(({ where }: { where: ConflictWhere }) =>
        Promise.resolve(
          conflicts.find(
            (c) =>
              (where.label === undefined || c.label === where.label) &&
              where.resolution.in.includes(c.resolution)
          ) ?? null
        )
      ),
    },
    recommendation: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}

const file = (prisma: ReturnType<typeof fakePrisma>, atomId = 'ka_conv_c1') =>
  fileDisputedPair(prisma as unknown as PrismaClient, {
    workspaceId: WS,
    userId: 'u1',
    sessionId: SESSION,
    atomId,
    claim: CLAIM,
    ...AGENT_CLAIM_FILING,
    capturedBy: 'agent-wrong-flag',
  });

beforeEach(() => {
  jest.clearAllMocks();
  createProposal.mockResolvedValue({ id: 'rec_new' });
  recordAutoContradiction.mockResolvedValue({
    conflictId: 'conf_1',
    resolution: 'ROUTED',
  });
});

describe('fileDisputedPair: the door is closed only by an open dispute', () => {
  it('files a pair against a rule whose only open hold is a neighbour (REFINES)', async () => {
    const prisma = fakePrisma({
      rule: live('c1'),
      conflicts: [{ id: 'hold_1', label: 'REFINES', resolution: 'ROUTED' }],
    });

    const filed = await file(prisma);

    // The pair's id comes back, so a merged
    // PR's door can settle the pair it filed.
    expect(filed).toEqual({
      outcome: 'filed',
      challengerId: 'rec_new',
      conflictId: 'conf_1',
    });
    // The check asks for exactly what recall marks: an open CONTRADICTS pair.
    expect(prisma.atomConflict.findFirst.mock.calls[0][0].where).toMatchObject({
      workspaceId: WS,
      incumbentId: 'c1',
      entityType: 'CONVENTION',
      label: 'CONTRADICTS',
      resolution: { in: ['ROUTED', 'PENDING'] },
    });
  });

  it('files nothing more against a rule already under an open CONTRADICTS pair', async () => {
    const prisma = fakePrisma({
      rule: live('c1'),
      conflicts: [
        { id: 'hold_1', label: 'DUPLICATE', resolution: 'ROUTED' },
        { id: 'pair_1', label: 'CONTRADICTS', resolution: 'PENDING' },
      ],
    });

    expect(await file(prisma)).toEqual({ outcome: 'already_disputed' });
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('ignores a settled pair', async () => {
    const prisma = fakePrisma({
      rule: live('c1'),
      conflicts: [{ id: 'old', label: 'CONTRADICTS', resolution: 'RESOLVED' }],
    });
    expect((await file(prisma)).outcome).toBe('filed');
  });
});

describe('fileDisputedPair: the incumbent comes through the two-table bridge', () => {
  it('reads a rule as ACTIVE through readActiveIncumbents and files at its reach', async () => {
    const prisma = fakePrisma({ rule: live('c1', 'p_finance') });

    await file(prisma);

    expect(prisma.convention.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: ['c1'] },
      workspaceId: WS,
      status: 'ACTIVE',
    });
    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CONVENTION',
        body: CLAIM,
        category: 'BACKEND',
        scopeLevel: 'PROJECT',
        spaceId: 'p_finance',
        relatedAtomIds: ['ka_conv_c1'],
      })
    );
    expect(recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({
        incumbentAtomId: 'c1',
        incumbentEntityType: 'CONVENTION',
        detector: 'AGENT',
        notify: false,
      })
    );
  });

  it('reads a fact the same way', async () => {
    const prisma = fakePrisma({ fact: live('t1') });

    const filed = await file(prisma, 'ka_tmem_t1');

    expect(filed.outcome).toBe('filed');
    expect(prisma.fact.findMany.mock.calls[0][0].where).toMatchObject({
      id: { in: ['t1'] },
      status: 'ACTIVE',
    });
    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'FACT' })
    );
    expect(recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({ incumbentEntityType: 'FACT' })
    );
  });

  it('says no_row for a rule that is not live, and not_a_rule for a doc', async () => {
    expect((await file(fakePrisma({}))).outcome).toBe('no_row');
    const prisma = fakePrisma({ rule: live('c1') });
    expect((await file(prisma, 'ka_doc_readme')).outcome).toBe('not_a_rule');
    expect(prisma.convention.findMany).not.toHaveBeenCalled();
  });
});

describe('AGENT_CLAIM_FILING', () => {
  it("files an agent's claim as an agent's: AGENT detector, low confidence, no notice", () => {
    expect(AGENT_CLAIM_FILING).toEqual({
      detector: 'AGENT',
      confidence: 'LOW',
      notify: false,
    });
  });
});

describe('basisExtra', () => {
  it('keeps where the claim was made on the basis, and never lets it rename the origin or session', async () => {
    const prisma = fakePrisma({ rule: live('c1') });
    await fileDisputedPair(prisma as unknown as PrismaClient, {
      workspaceId: WS,
      userId: null,
      sessionId: SESSION,
      atomId: 'ka_conv_c1',
      claim: CLAIM,
      ...AGENT_CLAIM_FILING,
      capturedBy: 'review-wrong-reply',
      basisExtra: {
        url: 'https://github.com/acme/api/pull/7#discussion_r1',
        origin: 'forged',
        sessionId: 'forged',
      },
    });
    expect(recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({
        basisExtra: {
          url: 'https://github.com/acme/api/pull/7#discussion_r1',
          origin: 'review-wrong-reply',
          sessionId: SESSION,
        },
      })
    );
    // Without a person, nothing names an originator: no sweep can settle the pair.
    expect(createProposal.mock.calls[0][0]).not.toHaveProperty('originatorId');
  });
});
