import { LearningKind, type StagedMemoryChunk } from '@prisma/client';

type FakeChunk = Pick<
  StagedMemoryChunk,
  | 'id'
  | 'workspaceId'
  | 'sourceSessionId'
  | 'kind'
  | 'userId'
  | 'content'
  | 'suggestedAt'
  | 'discardedAt'
  | 'discardMode'
  | 'suggestMode'
  | 'recommendationId'
  | 'shortId'
  | 'pendingScope'
>;

let candidate: FakeChunk;

const stagedMemoryChunk = {
  findMany: jest.fn(async () => [candidate]),
  updateMany: jest.fn(async () => {
    candidate.suggestedAt = new Date();
    candidate.suggestMode = 'user_confirm';
    return { count: 1 };
  }),
  update: jest.fn(async ({ data }: { data: Partial<FakeChunk> }) => {
    Object.assign(candidate, data);
    return candidate;
  }),
  findUnique: jest.fn(async () => candidate),
};
const user = {
  findUnique: jest.fn(async () => ({
    name: 'Ada Lovelace',
    email: 'ada@example.com',
  })),
};
const fakePrisma = { stagedMemoryChunk, user };
jest.mock('@/lib/utils/db', () => ({ prisma: fakePrisma }));

const createProposal = jest.fn(async () => null);
const findActivePendingProposalByBody = jest.fn(
  async (): Promise<{ id: string } | null> => null
);
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getRecommendationService: () => ({
      createProposal,
      findActivePendingProposalByBody,
    }),
  },
}));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { StagingService } from '@/services/staging.service';

const WS = 'ws_fanout';
const SESSION = 'chat-1';
const USER = 'user_1';

beforeEach(() => {
  candidate = {
    id: 'chunk_1',
    workspaceId: WS,
    sourceSessionId: SESSION,
    kind: LearningKind.CONVENTION,
    userId: USER,
    content: 'Use pnpm, never npm, in this repo.',
    suggestedAt: null,
    discardedAt: null,
    discardMode: null,
    suggestMode: null,
    recommendationId: null,
    shortId: 'lrn_1',
    pendingScope: null,
  };
  jest.clearAllMocks();
  createProposal.mockResolvedValue(null);
  findActivePendingProposalByBody.mockResolvedValue(null);
});

const suggest = () =>
  new StagingService().suggestSelected({
    workspaceId: WS,
    sessionId: SESSION,
    userId: USER,
    ids: ['chunk_1'],
    scopeByRow: { chunk_1: { level: 'workspace' } },
  });

describe('StagingService.suggestSelected - every target returned null', () => {
  it('a suppressed body discards the row and says why, instead of bricking it', async () => {
    const result = await suggest();

    expect(createProposal).toHaveBeenCalledTimes(1);
    expect(findActivePendingProposalByBody).toHaveBeenCalledWith({
      workspaceId: WS,
      type: 'CONVENTION',
      body: 'Use pnpm, never npm, in this repo.',
    });
    expect(candidate.discardedAt).toBeInstanceOf(Date);
    expect(candidate.discardMode).toBe('suppressed');
    expect(candidate.recommendationId).toBeNull();
    expect(result.suggested).toEqual([]);
    expect(result.recommendationIds).toEqual([]);
  });

  it('a collapse into a PENDING duplicate links the row to the survivor', async () => {
    findActivePendingProposalByBody.mockResolvedValue({ id: 'rec_survivor' });

    const result = await suggest();

    expect(candidate.discardedAt).toBeNull();
    expect(candidate.recommendationId).toBe('rec_survivor');
    expect(result.suggested).toHaveLength(1);
  });

  it('a row that did get a proposal is untouched by the recovery', async () => {
    createProposal.mockResolvedValue({ id: 'rec_1' } as never);

    const result = await suggest();

    expect(findActivePendingProposalByBody).not.toHaveBeenCalled();
    expect(candidate.recommendationId).toBe('rec_1');
    expect(candidate.discardedAt).toBeNull();
    expect(result.recommendationIds).toEqual(['rec_1']);
  });
});
