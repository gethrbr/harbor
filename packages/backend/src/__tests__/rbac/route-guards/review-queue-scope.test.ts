jest.mock('@/lib/utils/logger');
jest.mock('@/lib/utils/db', () => ({ prisma: {} }));

const visibleSpaceIds = jest.fn();
jest.mock('@/lib/authz/knowledge-scope', () => ({
  visibleSpaceIds: (...a: unknown[]) => visibleSpaceIds(...a),
}));

const list = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getRecommendationService: () => ({ list: (...a: unknown[]) => list(...a) }),
  },
}));

import { ContextScopeLevel, RecommendationStatus } from '@prisma/client';

import { listProposals } from '@/services/proposal-review.service';

const WORKSPACE = 'ws_1';
const MEMBER = 'user_member';

beforeEach(() => {
  jest.clearAllMocks();
  list.mockResolvedValue([]);
});

it('passes the caller’s readable Spaces down to the query', async () => {
  visibleSpaceIds.mockResolvedValue(['proj_helix']);

  await listProposals(
    { workspaceId: WORKSPACE, userId: MEMBER },
    { status: RecommendationStatus.PENDING }
  );

  expect(visibleSpaceIds).toHaveBeenCalledWith(MEMBER, WORKSPACE);
  expect(list).toHaveBeenCalledWith(WORKSPACE, {
    status: RecommendationStatus.PENDING,
    readableSpaceIds: ['proj_helix'],
  });
});

it('sends an EMPTY array rather than omitting the filter', async () => {
  visibleSpaceIds.mockResolvedValue([]);

  await listProposals({ workspaceId: WORKSPACE, userId: MEMBER });

  expect(list).toHaveBeenCalledWith(WORKSPACE, { readableSpaceIds: [] });
});

describe('the where-clause the filter builds', () => {
  // Exercised through the real service so the Prisma shape is pinned, not the
  // controller's intent.
  const buildWhere = async (readableSpaceIds?: string[]) => {
    jest.resetModules();
    const findMany = jest.fn().mockResolvedValue([]);
    jest.doMock('@/lib/utils/db', () => ({
      prisma: { recommendation: { findMany } },
    }));
    const { RecommendationService } =
      await import('@/services/recommendation.service');
    // The service reads `prisma` from '@/lib/utils/db', mocked above.
    const svc = new RecommendationService();
    await svc.list(WORKSPACE, { readableSpaceIds });
    return findMany.mock.calls[0][0].where;
  };

  it('admits WORKSPACE, legacy-null, and only the reachable Spaces', async () => {
    const where = await buildWhere(['proj_helix']);

    expect(where.OR).toEqual([
      { scopeLevel: null },
      { scopeLevel: ContextScopeLevel.WORKSPACE },
      { spaceId: { in: ['proj_helix'] } },
    ]);
  });

  it('leaves the query unfiltered when no principal was supplied', async () => {
    const where = await buildWhere(undefined);

    // Internal callers with nobody to filter against must not be silently
    // narrowed to zero rows.
    expect(where.OR).toBeUndefined();
    expect(where.workspaceId).toBe(WORKSPACE);
  });
});
