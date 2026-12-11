/**
 * Supersession between two live rules against a real Postgres: a newly
 * approved rule is checked against the live rules it may replace, and each
 * pair the classifier confirms is filed for the owner (or settled).
 *
 * The classifier (`detectSupersededIncumbents`) is the model boundary, so it is
 * stubbed per case; the conflict rows, the adjudication and the dedup are
 * real. The newest-wins settle has its own suite.
 */

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('@/services/conflict-newest-wins.service', () => ({
  settleFiledPair: jest.fn(),
}));

import {
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  RecommendationConfidence,
  RecommendationType,
} from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { settleFiledPair } from '@/services/conflict-newest-wins.service';
import { serviceRegistry } from '@/services/service-registry';
import { SupersessionService } from '@/services/supersession.service';

const settle = settleFiledPair as jest.Mock;
const service = new SupersessionService();

type Detect = ReturnType<
  typeof serviceRegistry.getContradictionService
>['detectSupersededIncumbents'];

let detect: jest.SpyInstance<ReturnType<Detect>, Parameters<Detect>>;
let workspaceId: string;
let userId: string;

beforeEach(async () => {
  settle.mockReset().mockResolvedValue(true);
  detect = jest.spyOn(
    serviceRegistry.getContradictionService(),
    'detectSupersededIncumbents'
  );
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `sup-${tag}@example.test`, name: 'Sol Super' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `sup-${tag}`, ownerId: user.id },
  });
  workspaceId = ws.id;
  userId = user.id;
});

afterEach(async () => {
  detect.mockRestore();
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function liveRule(
  body: string,
  overrides: Partial<{
    ownerId: string | null;
    source: ConventionSource;
    autoProvisional: boolean;
    status: ConventionStatus;
    recommendationId: string;
  }> = {}
): Promise<string> {
  const row = await prisma.convention.create({
    data: {
      body,
      category: ConventionCategory.STYLE,
      status: overrides.status ?? ConventionStatus.ACTIVE,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      workspaceId,
      createdById: userId,
      ownerId: overrides.ownerId ?? null,
      source: overrides.source ?? ConventionSource.MANUAL,
      autoProvisional: overrides.autoProvisional ?? false,
      recommendationId: overrides.recommendationId,
    },
  });
  return row.id;
}

describe('recordSupersessionCandidates', () => {
  it('files a routed pair for each confirmed incumbent and asks newest-wins to settle it', async () => {
    const incumbent = await liveRule('Use tabs for indentation.');
    const rec = await prisma.recommendation.create({
      data: {
        workspaceId,
        type: RecommendationType.CONVENTION,
        body: 'Use two spaces for indentation.',
        confidence: RecommendationConfidence.HIGH,
        uniqueUserCount: 2,
      },
    });
    const challenger = await liveRule('Use two spaces for indentation.', {
      recommendationId: rec.id,
    });
    detect.mockResolvedValue({
      incumbents: [
        {
          id: incumbent,
          body: 'Use tabs for indentation.',
          score: 0.92,
          confidence: 0.8,
          label: 'CONTRADICTS',
        },
      ],
      examined: [{ conventionId: incumbent, contradicted: true }],
    });

    const written = await service.recordSupersessionCandidates({
      workspaceId,
      challengerConventionId: challenger,
    });
    expect(written).toHaveLength(1);
    expect(written[0].incumbentId).toBe(incumbent);
    expect(detect).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId,
        body: 'Use two spaces for indentation.',
        excludeIds: [challenger],
      })
    );

    const conflict = await prisma.atomConflict.findUniqueOrThrow({
      where: { id: written[0].conflictId },
    });
    expect(conflict).toMatchObject({
      incumbentId: incumbent,
      challengerId: challenger,
      challengerRecommendationId: null,
      resolution: ConflictResolution.ROUTED,
      label: 'CONTRADICTS',
      score: 0.92,
    });
    expect(conflict.basis).toMatchObject({
      supersession: true,
      humanApproved: false,
      classifierConfidence: 0.8,
    });
    expect(settle).toHaveBeenCalledWith(workspaceId, written[0].conflictId);

    // Filing again while the pair is open writes nothing new.
    const again = await service.recordSupersessionCandidates({
      workspaceId,
      challengerConventionId: challenger,
    });
    expect(again).toEqual([]);
  });

  it('keeps an owner-locked incumbent out of the settle', async () => {
    const incumbent = await liveRule('Releases are cut on Mondays.', {
      ownerId: userId,
    });
    const challenger = await liveRule('Releases are cut on Thursdays.');
    detect.mockResolvedValue({
      incumbents: [
        {
          id: incumbent,
          body: 'Releases are cut on Mondays.',
          score: 0.9,
          confidence: null,
          label: 'CONTRADICTS',
        },
      ],
      examined: [],
    });
    const written = await service.recordSupersessionCandidates({
      workspaceId,
      challengerConventionId: challenger,
    });
    expect(written).toHaveLength(1);
    const conflict = await prisma.atomConflict.findUniqueOrThrow({
      where: { id: written[0].conflictId },
    });
    expect(conflict.decidedBy).toBe('LADDER_CERTIFIED');
  });

  it('returns nothing for a challenger that is not live', async () => {
    const archived = await liveRule('Old rule.', {
      status: ConventionStatus.ARCHIVED,
    });
    await expect(
      service.recordSupersessionCandidates({
        workspaceId,
        challengerConventionId: archived,
      })
    ).resolves.toEqual([]);
    expect(detect).not.toHaveBeenCalled();
  });

  it('returns nothing when the classifier confirms no pair', async () => {
    const challenger = await liveRule('A fresh rule.');
    detect.mockResolvedValue({ incumbents: [], examined: [] });
    await expect(
      service.recordSupersessionCandidates({
        workspaceId,
        challengerConventionId: challenger,
      })
    ).resolves.toEqual([]);
  });

  it('skips an incumbent that went away before the write', async () => {
    const gone = await liveRule('Gone rule.', {
      status: ConventionStatus.ARCHIVED,
    });
    const challenger = await liveRule('New rule.');
    detect.mockResolvedValue({
      incumbents: [
        {
          id: gone,
          body: 'Gone rule.',
          score: 1,
          confidence: 1,
          label: 'DUPLICATE',
        },
      ],
      examined: [],
    });
    await expect(
      service.recordSupersessionCandidates({
        workspaceId,
        challengerConventionId: challenger,
      })
    ).resolves.toEqual([]);
  });

  it('logs and goes on when a settle fails', async () => {
    const incumbent = await liveRule('Use npm.');
    const challenger = await liveRule('Use pnpm, never npm.');
    detect.mockResolvedValue({
      incumbents: [
        {
          id: incumbent,
          body: 'Use npm.',
          score: 0.9,
          confidence: 0.9,
          label: 'CONTRADICTS',
        },
      ],
      examined: [],
    });
    settle.mockRejectedValue(new Error('settle broke'));
    const written = await service.recordSupersessionCandidates({
      workspaceId,
      challengerConventionId: challenger,
    });
    expect(written).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      '[supersession] a confirmed pair did not settle; routed',
      expect.objectContaining({ error: 'settle broke' })
    );
  });
});

describe('findLivePairs and queueLivePairs', () => {
  it('finds pairs of every label and queues the ones it is given', async () => {
    const one = await liveRule('Run lint first.');
    const two = await liveRule('Run tests first.');
    const challenger = await liveRule('Run lint and tests first.');
    detect.mockResolvedValue({
      incumbents: [
        {
          id: one,
          body: 'Run lint first.',
          score: 0.7,
          confidence: 0.6,
          label: 'REFINES',
        },
        {
          id: two,
          body: 'Run tests first.',
          score: 0.8,
          confidence: null,
          label: 'DUPLICATE',
        },
      ],
      examined: [],
    });
    const pairs = await service.findLivePairs({
      workspaceId,
      challengerConventionId: challenger,
      excludeIds: ['skip-me'],
    });
    expect(detect).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: ['CONTRADICTS', 'DUPLICATE', 'REFINES'],
        excludeIds: [challenger, 'skip-me'],
      })
    );
    expect(pairs).toEqual([
      {
        incumbentId: one,
        incumbentBody: 'Run lint first.',
        label: 'REFINES',
        score: 0.7,
        confidence: 0.6,
      },
      {
        incumbentId: two,
        incumbentBody: 'Run tests first.',
        label: 'DUPLICATE',
        score: 0.8,
        confidence: null,
      },
    ]);

    const queued = await service.queueLivePairs({
      workspaceId,
      challengerConventionId: challenger,
      pairs,
    });
    expect(queued.map((row) => row.incumbentId).sort()).toEqual(
      [one, two].sort()
    );
    // Queuing does not settle: a person reads these.
    expect(settle).not.toHaveBeenCalled();
  });

  it('finds and queues nothing for a challenger that is not live, or no pairs', async () => {
    await expect(
      service.findLivePairs({ workspaceId, challengerConventionId: 'missing' })
    ).resolves.toEqual([]);
    await expect(
      service.queueLivePairs({
        workspaceId,
        challengerConventionId: 'missing',
        pairs: [],
      })
    ).resolves.toEqual([]);
    const challenger = await liveRule('Live.');
    await expect(
      service.queueLivePairs({
        workspaceId,
        challengerConventionId: challenger,
        pairs: [],
      })
    ).resolves.toEqual([]);
  });
});
