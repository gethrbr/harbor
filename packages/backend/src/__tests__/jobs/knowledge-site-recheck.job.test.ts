// The daily imported-site re-check:
// which sites it reads, and that one site failing does not stop the rest. What
// a re-check does to a site's pages is tested on the service
// (`knowledge-source.reading.test.ts`, "recheckSite").

const findManyMock = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: { knowledgeSource: { findMany: findManyMock } },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const recheckSiteMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeSourceService: () => ({ recheckSite: recheckSiteMock }),
  },
}));

import { runKnowledgeSiteRecheckJob } from '@/jobs/knowledge-site-recheck.job';

const result = (overrides = {}) => ({
  checked: 2,
  unchanged: 1,
  changed: 1,
  gone: 0,
  failed: 0,
  added: 1,
  deferred: false,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('runKnowledgeSiteRecheckJob', () => {
  it('reads each site that still has a page in use, once', async () => {
    findManyMock.mockResolvedValue([
      { workspaceId: 'ws_1', siteUrl: 'https://acme.dev/docs' },
      { workspaceId: 'ws_2', siteUrl: 'https://beta.dev/help' },
    ]);
    recheckSiteMock.mockResolvedValue(result());

    const summary = await runKnowledgeSiteRecheckJob();

    expect(findManyMock).toHaveBeenCalledWith({
      where: { siteUrl: { not: null }, status: { not: 'PAUSED' } },
      distinct: ['workspaceId', 'siteUrl'],
      select: { workspaceId: true, siteUrl: true },
    });
    expect(recheckSiteMock.mock.calls).toEqual([
      ['ws_1', 'https://acme.dev/docs'],
      ['ws_2', 'https://beta.dev/help'],
    ]);
    expect(summary).toMatchObject({
      sites: 2,
      checked: 4,
      changed: 2,
      added: 2,
      deferred: 0,
      errored: 0,
    });
  });

  it('keeps going after a site fails, and counts a deferred workspace apart', async () => {
    findManyMock.mockResolvedValue([
      { workspaceId: 'ws_1', siteUrl: 'https://acme.dev/docs' },
      { workspaceId: 'ws_2', siteUrl: 'https://beta.dev/help' },
      { workspaceId: 'ws_3', siteUrl: 'https://gamma.dev/kb' },
    ]);
    recheckSiteMock
      .mockRejectedValueOnce(new Error('database went away'))
      .mockResolvedValueOnce(result({ deferred: true, checked: 0 }))
      .mockResolvedValueOnce(result());

    const summary = await runKnowledgeSiteRecheckJob();

    expect(recheckSiteMock).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({
      sites: 3,
      errored: 1,
      deferred: 1,
      checked: 2,
    });
  });
});
