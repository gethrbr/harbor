jest.mock('@/lib/utils/logger');

const findMany = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    stagedMemoryChunk: { findMany: (...a: unknown[]) => findMany(...a) },
  },
}));

jest.mock('@/lib/authz/knowledge-scope', () => ({
  visibleSpaceIds: () => Promise.resolve([]),
}));

const list = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getRecommendationService: () => ({ list: (...a: unknown[]) => list(...a) }),
  },
}));

import {
  listProposals,
  originSessionIds,
} from '@/services/proposal-review.service';

describe('originSessionIds', () => {
  it('names both keys a capture can be found by, once each', () => {
    expect(
      originSessionIds({ sourceSessionId: 'sess-a', agentSessionId: 'sess-b' })
    ).toEqual(['sess-a', 'sess-b']);
    expect(
      originSessionIds({ sourceSessionId: 'sess-a', agentSessionId: 'sess-a' })
    ).toEqual(['sess-a']);
  });

  it('is empty for a proposal with no capture behind it', () => {
    expect(originSessionIds(undefined)).toEqual([]);
    expect(
      originSessionIds({ sourceSessionId: null, agentSessionId: null })
    ).toEqual([]);
  });
});

describe('listProposals', () => {
  beforeEach(() => jest.clearAllMocks());

  it('carries the sessions each proposal was captured in, so a chat can find it', async () => {
    list.mockResolvedValue([
      { id: 'rec_1', sourceId: 'chunk_1', holdReason: null },
      { id: 'rec_2', sourceId: null, holdReason: null },
    ]);
    findMany.mockResolvedValue([
      {
        id: 'chunk_1',
        recommendationId: 'rec_1',
        sourceSessionId: 'sess-a',
        agentSessionId: null,
        evidence: null,
      },
    ]);

    const rows = await listProposals({ workspaceId: 'ws_1', userId: 'u_1' });

    expect(rows.map((row) => [row.id, row.sessionIds])).toEqual([
      ['rec_1', ['sess-a']],
      ['rec_2', []],
    ]);
  });
});
