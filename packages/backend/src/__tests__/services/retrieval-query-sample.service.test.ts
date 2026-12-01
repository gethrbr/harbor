jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import type { PrismaClient } from '@prisma/client';

import {
  RETRIEVAL_QUERY_SAMPLE_RETENTION_DAYS,
  archiveRetrievalQuerySamples,
  pruneRetrievalQuerySamples,
} from '@/services/retrieval-query-sample.service';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeRow(id: string, occurredAt: Date) {
  return {
    id,
    workspaceId: 'ws_1',
    spaceId: null,
    userId: 'u_1',
    sessionId: 'sess_1',
    source: 'SESSION_BUNDLE',
    surface: 'cli-hook',
    queryTokens: ['prisma', 'migration'],
    atomIds: ['ka_conv_a', 'ka_conv_b'],
    ordinals: [1, 2],
    ranks: [-1, 0],
    blockChars: 5_231,
    suppressedReason: 'no-semantic-signal',
    rerankMode: 'shadow',
    rerankTopBefore: 'ka_conv_a',
    rerankTopAfter: 'ka_conv_b',
    rerankDisplaced: 2,
    rerankDropped: ['ka_conv_b'],
    occurredAt,
  };
}

interface FakePrisma {
  sessionRetrievalLog: { findMany: jest.Mock };
  retrievalQuerySample: { createMany: jest.Mock; deleteMany: jest.Mock };
}

function fakePrisma(rows: ReturnType<typeof makeRow>[]): FakePrisma {
  const stored = new Map<string, ReturnType<typeof makeRow>>();
  return {
    sessionRetrievalLog: { findMany: jest.fn().mockResolvedValue(rows) },
    retrievalQuerySample: {
      createMany: jest.fn(
        async ({
          data,
          skipDuplicates,
        }: {
          data: ReturnType<typeof makeRow>[];
          skipDuplicates?: boolean;
        }) => {
          let count = 0;
          for (const row of data) {
            if (stored.has(row.id)) {
              if (!skipDuplicates) throw new Error('duplicate key');
              continue;
            }
            stored.set(row.id, row);
            count += 1;
          }
          return { count };
        }
      ),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  };
}

describe('archiveRetrievalQuerySamples', () => {
  it('copies rows and reports what it actually inserted', async () => {
    const rows = [makeRow('r1', new Date()), makeRow('r2', new Date())];
    const prisma = fakePrisma(rows);

    const result = await archiveRetrievalQuerySamples(
      prisma as unknown as PrismaClient
    );

    expect(result).toEqual({ scanned: 2, archived: 2 });
    expect(prisma.retrievalQuerySample.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true })
    );
  });

  it('is idempotent: a second run archives nothing new', async () => {
    const rows = [makeRow('r1', new Date()), makeRow('r2', new Date())];
    const prisma = fakePrisma(rows);

    await archiveRetrievalQuerySamples(prisma as unknown as PrismaClient);
    const second = await archiveRetrievalQuerySamples(
      prisma as unknown as PrismaClient
    );

    expect(second).toEqual({ scanned: 2, archived: 0 });
  });

  it('archives rows with NO queryTokens too: the empty bundle is the finding', async () => {
    // The rows worth explaining are exactly the ones that served
    // nothing. Filtering them here would rebuild the survivorship bias the
    // sample exists to remove.
    const untokenized = { ...makeRow('r3', new Date()), queryTokens: [] };
    const prisma = fakePrisma([untokenized]);

    const result = await archiveRetrievalQuerySamples(
      prisma as unknown as PrismaClient
    );

    expect(result.archived).toBe(1);
    expect(prisma.sessionRetrievalLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          occurredAt: expect.objectContaining({ gte: expect.any(Date) }),
        }),
      })
    );
  });

  it('carries `ranks` across: the only place a bundle ranking survives the prune', async () => {
    const prisma = fakePrisma([makeRow('r1', new Date())]);
    await archiveRetrievalQuerySamples(prisma as unknown as PrismaClient);

    const [{ data }] = prisma.retrievalQuerySample.createMany.mock.calls[0] as [
      { data: ReturnType<typeof makeRow>[] },
    ];
    expect(data[0]?.ranks).toEqual([-1, 0]);
  });

  it('carries `blockChars` across: otherwise the cost stat is a 7-day number', async () => {
    const prisma = fakePrisma([makeRow('r1', new Date())]);
    await archiveRetrievalQuerySamples(prisma as unknown as PrismaClient);

    const [{ data }] = prisma.retrievalQuerySample.createMany.mock.calls[0] as [
      { data: ReturnType<typeof makeRow>[] },
    ];
    expect(data[0]?.blockChars).toBe(5_231);
    expect(prisma.sessionRetrievalLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ blockChars: true }),
      })
    );
  });

  it('carries `suppressedReason` across, or deliberate silence becomes a 7-day fact', async () => {
    const prisma = fakePrisma([makeRow('r1', new Date())]);
    await archiveRetrievalQuerySamples(prisma as unknown as PrismaClient);

    const [{ data }] = prisma.retrievalQuerySample.createMany.mock.calls[0] as [
      { data: ReturnType<typeof makeRow>[] },
    ];
    expect(data[0]?.suppressedReason).toBe('no-semantic-signal');
    expect(prisma.sessionRetrievalLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ suppressedReason: true }),
      })
    );
  });

  it('carries the rerank verdict across, or the shadow arm is a 7-day arm', async () => {
    const prisma = fakePrisma([makeRow('r1', new Date())]);
    await archiveRetrievalQuerySamples(prisma as unknown as PrismaClient);

    const [{ data }] = prisma.retrievalQuerySample.createMany.mock.calls[0] as [
      { data: ReturnType<typeof makeRow>[] },
    ];
    expect(data[0]).toMatchObject({
      rerankMode: 'shadow',
      rerankTopBefore: 'ka_conv_a',
      rerankTopAfter: 'ka_conv_b',
      rerankDisplaced: 2,
      rerankDropped: ['ka_conv_b'],
    });
    expect(prisma.sessionRetrievalLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          rerankMode: true,
          rerankTopBefore: true,
          rerankTopAfter: true,
          rerankDisplaced: true,
          rerankDropped: true,
        }),
      })
    );
  });

  it('writes nothing when the window is empty', async () => {
    const prisma = fakePrisma([]);
    const result = await archiveRetrievalQuerySamples(
      prisma as unknown as PrismaClient
    );
    expect(result).toEqual({ scanned: 0, archived: 0 });
    expect(prisma.retrievalQuerySample.createMany).not.toHaveBeenCalled();
  });
});

describe('pruneRetrievalQuerySamples', () => {
  it('cuts on `occurredAt`, not `archivedAt`', async () => {
    const prisma = fakePrisma([]);
    await pruneRetrievalQuerySamples(prisma as unknown as PrismaClient);

    const [arg] = prisma.retrievalQuerySample.deleteMany.mock.calls[0] as [
      { where: { occurredAt: { lt: Date } } },
    ];
    expect(arg.where).toHaveProperty('occurredAt');
    expect(arg.where).not.toHaveProperty('archivedAt');

    const cutoff = arg.where.occurredAt.lt.getTime();
    const expected =
      Date.now() - RETRIEVAL_QUERY_SAMPLE_RETENTION_DAYS * DAY_MS;
    expect(Math.abs(cutoff - expected)).toBeLessThan(5_000);
  });

  it('states a horizon at all: a durable copy with no expiry repeals a policy', () => {
    expect(RETRIEVAL_QUERY_SAMPLE_RETENTION_DAYS).toBeGreaterThan(7);
    expect(Number.isFinite(RETRIEVAL_QUERY_SAMPLE_RETENTION_DAYS)).toBe(true);
  });

  it('never throws: a failed prune must not take the nightly job down', async () => {
    const prisma = fakePrisma([]);
    prisma.retrievalQuerySample.deleteMany.mockRejectedValueOnce(
      new Error('connection reset')
    );
    await expect(
      pruneRetrievalQuerySamples(prisma as unknown as PrismaClient)
    ).resolves.toBe(0);
  });
});
