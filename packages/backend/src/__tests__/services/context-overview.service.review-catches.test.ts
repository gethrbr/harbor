// REVIEW_CATCH count aggregator.

const kgEventGroupByMock = jest.fn();

const mockPrismaState = {
  kGEvent: { groupBy: kgEventGroupByMock },
};

jest.mock('@/lib/utils/db', () => ({ prisma: mockPrismaState }));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { KGEventType } from '@prisma/client';

import { ContextOverviewService } from '@/services/context-overview.service';

beforeEach(() => {
  jest.clearAllMocks();
  kgEventGroupByMock.mockReset();
});

describe('ContextOverviewService.getReviewCatchCounts', () => {
  it('returns empty maps when no events match', async () => {
    kgEventGroupByMock.mockResolvedValue([]);
    const svc = new ContextOverviewService();
    const result = await svc.getReviewCatchCounts('ws_1', '7d');
    expect(result).toEqual({
      window: '7d',
      conventions: {},
    });
  });

  it('keeps convention prefixes and drops every other shape', async () => {
    kgEventGroupByMock.mockResolvedValue([
      { atomId: 'ka_conv_c1', _count: { _all: 3 } },
      { atomId: 'ka_conv_c2', _count: { _all: 1 } },
      // A retired skill atom → dropped.
      { atomId: 'ka_skill_s1', _count: { _all: 5 } },
      { atomId: 'ka_mem_abc123_0', _count: { _all: 9 } },
      // Empty suffix → dropped (defense against malformed atomIds).
      { atomId: 'ka_conv_', _count: { _all: 7 } },
      // Unknown prefix → dropped.
      { atomId: 'ka_unknown_x', _count: { _all: 2 } },
    ]);

    const svc = new ContextOverviewService();
    const result = await svc.getReviewCatchCounts('ws_1', '7d');
    expect(result).toEqual({ window: '7d', conventions: { c1: 3, c2: 1 } });
  });

  it('uses REVIEW_CATCH type filter and a 7d window by default', async () => {
    kgEventGroupByMock.mockResolvedValue([]);
    const svc = new ContextOverviewService();
    const before = Date.now();
    await svc.getReviewCatchCounts('ws_1');
    const args = kgEventGroupByMock.mock.calls[0][0] as {
      where: {
        workspaceId: string;
        type: KGEventType;
        occurredAt: { gte: Date };
      };
    };
    expect(args.where.workspaceId).toBe('ws_1');
    expect(args.where.type).toBe(KGEventType.REVIEW_CATCH);
    const sinceMs = args.where.occurredAt.gte.getTime();
    const expectedSince = before - 7 * 24 * 60 * 60 * 1000;
    // Allow 50ms drift between Date.now() captures.
    expect(Math.abs(sinceMs - expectedSince)).toBeLessThan(50);
  });

  it('honors the 30d window option', async () => {
    kgEventGroupByMock.mockResolvedValue([]);
    const svc = new ContextOverviewService();
    const before = Date.now();
    const result = await svc.getReviewCatchCounts('ws_1', '30d');
    expect(result.window).toBe('30d');
    const args = kgEventGroupByMock.mock.calls[0][0] as {
      where: { occurredAt: { gte: Date } };
    };
    const sinceMs = args.where.occurredAt.gte.getTime();
    const expectedSince = before - 30 * 24 * 60 * 60 * 1000;
    expect(Math.abs(sinceMs - expectedSince)).toBeLessThan(50);
  });
});
