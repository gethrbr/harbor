/**
 * A learning is stored with no secret in it.
 *
 * Atoms were redacted when they were written, but the staged row before them
 * was not: a key an agent recorded sat in `staged_memory_chunks` as typed, and
 * an approved learning carried it into fact and onto machines. Both
 * writes now store what the redactor leaves, the evidence beside it included.
 */
import { LearningKind } from '@prisma/client';

const stagedMemoryChunk = {
  // recordLearning's same-session dedupe: nothing recent, so it writes.
  findFirst: jest.fn(async () => null),
  create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'chunk_new',
    ...data,
  })),
  findMany: jest.fn(async () => []),
  updateMany: jest.fn(async () => ({ count: 1 })),
  update: jest.fn(async () => ({})),
  findUnique: jest.fn(async () => null),
};
const user = { findUnique: jest.fn(async () => null) };
jest.mock('@/lib/utils/db', () => ({ prisma: { stagedMemoryChunk, user } }));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getRecommendationService: () => ({
      createProposal: jest.fn(async () => null),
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

/** Assembled at run time: a literal key would trip the commit's secret scan. */
const BODY = 'Ab1_Cd2-'.repeat(6);
const KEY = `sk-proj-${BODY}`;

let previousDedupeFlag: string | undefined;
beforeAll(() => {
  // The live-atom anchor guard needs the KG service, and is not the subject.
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
beforeEach(() => jest.clearAllMocks());

function written(): Record<string, unknown> {
  const [{ data }] = stagedMemoryChunk.create.mock.calls[0] as unknown as [
    { data: Record<string, unknown> },
  ];
  return data;
}

describe('a learning is stored with no secret in it', () => {
  it('recordLearning redacts the content and the evidence', async () => {
    await new StagingService().recordLearning({
      workspaceId: 'ws_1',
      sessionId: 'redact-1',
      userId: 'user_1',
      kind: LearningKind.GOTCHA,
      content: `The staging OpenAI key is ${KEY}; calls fail without it`,
      evidence: {
        files: ['.env.staging'],
        snippets: [`OPENAI_API_KEY ${KEY}`],
        statedBy: `use ${KEY} for staging`,
      },
    });

    const data = written();
    expect(JSON.stringify(data)).not.toContain(BODY.slice(0, 8));
    expect(data.content).toBe(
      'The staging OpenAI key is [REDACTED]; calls fail without it'
    );
    expect(data.evidence).toEqual({
      files: ['.env.staging'],
      snippets: ['OPENAI_API_KEY [REDACTED]'],
      statedBy: 'use [REDACTED] for staging',
    });
  });

  it('recordLearning leaves a learning with no secret exactly as it was', async () => {
    const content = 'Run prisma generate after editing schema.prisma';
    await new StagingService().recordLearning({
      workspaceId: 'ws_1',
      sessionId: 'redact-2',
      userId: 'user_1',
      kind: LearningKind.GOTCHA,
      content,
    });

    const data = written();
    expect(data.content).toBe(content);
    expect(data.evidence).toBeNull();
  });
});
