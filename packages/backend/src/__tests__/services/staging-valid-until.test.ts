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
  | 'suggestMode'
  | 'recommendationId'
  | 'shortId'
  | 'pendingScope'
  | 'domain'
  | 'originRepoUrl'
  | 'validUntil'
>;

let candidate: FakeChunk;

const stagedMemoryChunk = {
  // recordLearning's same-session dedupe: nothing recent, so it writes.
  findFirst: jest.fn(async () => null),
  create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'chunk_new',
    ...data,
  })),
  findMany: jest.fn(async () => [candidate]),
  updateMany: jest.fn(async () => ({ count: 1 })),
  update: jest.fn(async ({ data }: { data: Partial<FakeChunk> }) => {
    Object.assign(candidate, data);
    return candidate;
  }),
  findUnique: jest.fn(async () => candidate),
};
const user = {
  findUnique: jest.fn(async () => ({
    name: 'Dana',
    email: 'dana@example.com',
  })),
};
const fakePrisma = { stagedMemoryChunk, user };
jest.mock('@/lib/utils/db', () => ({ prisma: fakePrisma }));

const createProposal = jest.fn(
  async (): Promise<{ id: string } | null> => null
);
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getRecommendationService: () => ({ createProposal }),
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

const WS = 'ws_until';
const KEY_OWNER = 'user_key_owner';
const KEY_NAME = 'Cloud agents';
const THURSDAY = new Date('2026-10-08T23:59:59.999Z');

let previousDedupeFlag: string | undefined;
beforeAll(() => {
  // The live-atom anchor guard needs the KG service; it is not what this file
  // is about, and with it off recordLearning goes straight to the write.
  previousDedupeFlag = process.env.KG_CAPTURE_DEDUPE_ENABLED;
  process.env.KG_CAPTURE_DEDUPE_ENABLED = 'false';
});
afterAll(() => {
  if (previousDedupeFlag === undefined) {
    delete process.env.KG_CAPTURE_DEDUPE_ENABLED;
  } else {
    process.env.KG_CAPTURE_DEDUPE_ENABLED = previousDedupeFlag;
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  candidate = {
    id: 'chunk_1',
    workspaceId: WS,
    sourceSessionId: 'agent-api:jti_1:2026-09-25',
    kind: LearningKind.GOTCHA,
    userId: KEY_OWNER,
    content: 'Staging DB is read-only until Thursday 2026-10-08',
    suggestedAt: null,
    discardedAt: null,
    suggestMode: null,
    recommendationId: null,
    shortId: 'lrn_1',
    pendingScope: null,
    domain: null,
    originRepoUrl: null,
    validUntil: THURSDAY,
  };
  createProposal.mockResolvedValue({ id: 'rec_1' });
});

describe('StagingService.recordLearning - the end date lands on the chunk', () => {
  // A fresh session per case: the per-session rate limit is module state.
  let session = 0;
  const record = (validUntil?: Date | null) =>
    new StagingService().recordLearning({
      workspaceId: WS,
      sessionId: `valid-until-${++session}`,
      userId: KEY_OWNER,
      kind: LearningKind.CONVENTION,
      content: 'Staging DB is read-only until Thursday 2026-10-08',
      validUntil,
    });

  it('writes it to validUntil and leaves the staging TTL alone', async () => {
    await record(THURSDAY);

    const [{ data }] = stagedMemoryChunk.create.mock.calls[0] as unknown as [
      { data: { validUntil: Date | null; expiresAt: Date } },
    ];
    expect(data.validUntil).toEqual(THURSDAY);
    // The TTL is still ~30 days out, not the rule's Thursday.
    expect(data.expiresAt.getTime()).toBeGreaterThan(
      Date.now() + 20 * 24 * 60 * 60 * 1000
    );
  });

  // The falsifier: no date named writes NULL, never a default.
  it('writes NULL when no end date was named', async () => {
    await record();

    expect(stagedMemoryChunk.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ validUntil: null }),
      })
    );
  });
});

describe('StagingService.suggestSelected - the fan-out carries the end date', () => {
  const suggest = () =>
    new StagingService().suggestSelected({
      workspaceId: WS,
      sessionId: candidate.sourceSessionId,
      userId: KEY_OWNER,
      ids: [candidate.id],
      scopeByRow: { [candidate.id]: { level: 'workspace' } },
    });

  it("proposes it as the Recommendation's expiresAt", async () => {
    await suggest();

    expect(createProposal).toHaveBeenCalledTimes(1);
    expect(createProposal).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: THURSDAY })
    );
  });

  it('proposes a standing rule with no expiry', async () => {
    candidate.validUntil = null;

    await suggest();

    const [proposal] = createProposal.mock.calls[0] as unknown as [
      { expiresAt?: Date | null },
    ];
    expect(proposal.expiresAt ?? null).toBeNull();
  });
});
