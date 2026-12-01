/**
 * The space home's bands: `count` and `list` must share one predicate. A count
 * that disagrees with the page it points at is worse than no count, and pinning
 * the shared `where` makes that structural rather than a promise.
 */

const conventionMock = { findMany: jest.fn(), count: jest.fn() };
const factMock = { findMany: jest.fn(), count: jest.fn() };

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    convention: conventionMock,
    fact: factMock,
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ConventionService } from '@/services/convention.service';
import { FactService } from '@/services/fact.service';

const WS = 'ws_k6';
const SPACE = 'proj_engineering';

beforeEach(() => {
  jest.clearAllMocks();
  conventionMock.findMany.mockResolvedValue([]);
  conventionMock.count.mockResolvedValue(0);
  factMock.findMany.mockResolvedValue([]);
  factMock.count.mockResolvedValue(0);
});

describe('ConventionService: count and list share one where', () => {
  it('counts the same rows it lists for a space', async () => {
    const filters = { spaceId: SPACE, status: 'ACTIVE' as never };

    await new ConventionService().list(WS, filters);
    await new ConventionService().count(WS, filters);

    expect(conventionMock.count.mock.calls[0][0].where).toEqual(
      conventionMock.findMany.mock.calls[0][0].where
    );
  });

  it('inherits nothing from the space when asked for the workspace rung', async () => {
    await new ConventionService().count(WS, {
      scopeLevel: 'WORKSPACE' as never,
      status: 'ACTIVE' as never,
    });

    const where = conventionMock.count.mock.calls[0][0].where;
    expect(where).toEqual(expect.objectContaining({ scopeLevel: 'WORKSPACE' }));
    expect(where).not.toHaveProperty('spaceId');
  });
});

describe('FactService: count and list share one where', () => {
  it('counts the same rows it lists for a space', async () => {
    const filters = { spaceId: SPACE, status: 'ACTIVE' as never };

    await new FactService().list(WS, filters);
    await new FactService().count(WS, filters);

    expect(factMock.count.mock.calls[0][0].where).toEqual(
      factMock.findMany.mock.calls[0][0].where
    );
  });
});
