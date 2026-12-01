/**
 * A revoke this session may not carry out disputes the
 * rule instead. What must hold: the live rule or fact the proposal became is
 * paired with the correction as an AGENT claim (the words are the agent's;
 * nothing attests a person said them), exactly once per session, with no
 * notice sent as a person's dispute; and when nothing is live to dispute, or
 * the filing fails, the caller gets `null` and gives the refusal it always
 * gave.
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

import { counter } from '@/lib/utils/metrics.util';
import {
  MAX_REVOKE_DISPUTE_CHARS,
  REVOKE_DISPUTE_CAPTURED_BY,
  disputeInsteadOfRevoke,
  storableDisputeClaim,
} from '@/services/revoke-dispute.service';

const WS = 'ws_1';
const SESSION = 'sess_1';
const CLAIM = 'We deploy payments with the release.yml GitHub Action now.';
const LIVE = {
  body: 'deploy payments with Jenkins.',
  category: 'BACKEND',
  ownerId: 'u_owner',
  autoProvisional: false,
  source: 'MANUAL',
  createdAt: new Date('2026-10-01T00:00:00Z'),
  recommendationId: 'rec_old',
  scopeLevel: 'WORKSPACE',
  spaceId: null,
  createdBy: { name: 'Dana', email: 'dana@acme.io' },
};

/**
 * The live row is looked up twice, both through `conflict-incumbent.ts`:
 * first by the proposal it came from (`findFirst`), then by its own id when
 * the pair is filed (`findMany`, the ACTIVE-incumbents read).
 */
function fakePrisma(live: { convention?: boolean; fact?: boolean } = {}) {
  return {
    convention: {
      findFirst: jest
        .fn()
        .mockResolvedValue(live.convention ? { id: 'c1' } : null),
      findMany: jest
        .fn()
        .mockResolvedValue(live.convention ? [{ id: 'c1', ...LIVE }] : []),
    },
    fact: {
      findFirst: jest.fn().mockResolvedValue(live.fact ? { id: 't1' } : null),
      findMany: jest
        .fn()
        .mockResolvedValue(live.fact ? [{ id: 't1', ...LIVE }] : []),
    },
    atomConflict: { findFirst: jest.fn().mockResolvedValue(null) },
    recommendation: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}

const dispute = (prisma: ReturnType<typeof fakePrisma>) =>
  disputeInsteadOfRevoke(prisma as unknown as PrismaClient, {
    workspaceId: WS,
    userId: 'u1',
    sessionId: SESSION,
    recommendationId: 'rec_old',
    claim: CLAIM,
  });

beforeEach(() => {
  jest.clearAllMocks();
  createProposal.mockResolvedValue({ id: 'rec_new' });
  recordAutoContradiction.mockResolvedValue({
    conflictId: 'conf_1',
    resolution: 'ROUTED',
  });
});

describe('disputeInsteadOfRevoke', () => {
  it('pairs the live rule the proposal became with the correction, as an agent’s claim', async () => {
    const prisma = fakePrisma({ convention: true });

    const outcome = await dispute(prisma);

    expect(outcome).toEqual({
      success: true,
      ok: true,
      disputed: true,
      incumbentAtomId: 'ka_conv_c1',
      challengerRecommendationId: 'rec_new',
    });
    expect(prisma.convention.findFirst.mock.calls[0][0].where).toEqual({
      workspaceId: WS,
      recommendationId: 'rec_old',
      status: 'ACTIVE',
    });
    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'CONVENTION',
        body: CLAIM,
        sourceId: SESSION,
        capturedBy: REVOKE_DISPUTE_CAPTURED_BY,
        confidence: 'LOW',
        originatorId: 'u1',
        relatedAtomIds: ['ka_conv_c1'],
      })
    );
    // The agent's words, filed as the `wrong:` flag is: never as a person's
    // dispute, and the owner is not told as if one had been made.
    expect(recordAutoContradiction).toHaveBeenCalledWith({
      workspaceId: WS,
      challengerRecommendationId: 'rec_new',
      incumbentAtomId: 'c1',
      incumbentEntityType: 'CONVENTION',
      detector: 'AGENT',
      notify: false,
      basisExtra: { origin: REVOKE_DISPUTE_CAPTURED_BY, sessionId: SESSION },
    });
  });

  it('disputes a fact the same way', async () => {
    const prisma = fakePrisma({ fact: true });

    const outcome = await dispute(prisma);

    expect(outcome?.incumbentAtomId).toBe('ka_tmem_t1');
    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'FACT' })
    );
    expect(recordAutoContradiction).toHaveBeenCalledWith(
      expect.objectContaining({ incumbentEntityType: 'FACT' })
    );
  });

  it('files nothing more for a rule already disputed, and says so', async () => {
    const prisma = fakePrisma({ convention: true });
    prisma.atomConflict.findFirst.mockResolvedValue({ id: 'conf_open' });

    const outcome = await dispute(prisma);

    expect(outcome).toEqual(
      expect.objectContaining({ disputed: true, alreadyDisputed: true })
    );
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('files once per session: a retried revoke finds its own proposal', async () => {
    const prisma = fakePrisma({ convention: true });
    prisma.recommendation.findFirst.mockResolvedValue({ id: 'rec_new' });

    const outcome = await dispute(prisma);

    expect(outcome?.alreadyDisputed).toBe(true);
    expect(prisma.recommendation.findFirst.mock.calls[0][0].where).toEqual({
      workspaceId: WS,
      capturedBy: REVOKE_DISPUTE_CAPTURED_BY,
      sourceId: SESSION,
      relatedAtomIds: { has: 'ka_conv_c1' },
    });
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('returns null when the proposal never went live, so the refusal stands', async () => {
    await expect(dispute(fakePrisma())).resolves.toBeNull();
    expect(createProposal).not.toHaveBeenCalled();
    expect(counter).toHaveBeenCalledWith('kg.revoke.dispute', {
      outcome: 'no_live_rule',
    });
  });

  it('returns null, and does not throw, when filing fails', async () => {
    createProposal.mockRejectedValueOnce(new Error('db down'));
    await expect(dispute(fakePrisma({ convention: true }))).resolves.toBeNull();
    expect(counter).toHaveBeenCalledWith('kg.revoke.dispute', {
      outcome: 'error',
    });
  });

  it('returns null when the body was suppressed and nothing collapsed into it', async () => {
    createProposal.mockResolvedValueOnce(null);
    await expect(dispute(fakePrisma({ convention: true }))).resolves.toBeNull();
    expect(recordAutoContradiction).not.toHaveBeenCalled();
  });
});

describe('storableDisputeClaim', () => {
  it('keeps one line with no email address and no credential, capped', () => {
    const claim = storableDisputeClaim(
      `  Ask dana@acme.io,\n the key is AKIAIOSFODNN7EXAMPLE now  `
    );
    expect(claim).not.toContain('\n');
    expect(claim).not.toContain('dana@acme.io');
    expect(claim).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(claim.startsWith('Ask ')).toBe(true);

    const long = storableDisputeClaim(
      'x'.repeat(MAX_REVOKE_DISPUTE_CHARS + 50)
    );
    expect(long).toHaveLength(MAX_REVOKE_DISPUTE_CHARS);
    expect(long.endsWith('…')).toBe(true);
  });

  it('is empty when only whitespace was sent', () => {
    expect(storableDisputeClaim(' \n\t ')).toBe('');
  });
});
