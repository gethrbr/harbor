type FakeChunk = {
  id: string;
  workspaceId: string;
  sourceSessionId: string;
  kind: string | null;
  suggestMode: string | null;
  suggestedAt: Date | null;
  discardedAt: Date | null;
  discardMode: string | null;
  createdAt: Date;
};

const chunks: FakeChunk[] = [];

function matchesWhere(row: FakeChunk, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    const val = (row as Record<string, unknown>)[key];
    if (expected === null) {
      if (val !== null && val !== undefined) return false;
      continue;
    }
    if (typeof expected === 'object' && expected !== null) {
      const exp = expected as Record<string, unknown>;
      if ('gte' in exp) {
        if (!(val instanceof Date) || val < (exp.gte as Date)) return false;
        continue;
      }
      if ('in' in exp) {
        if (!(exp.in as unknown[]).includes(val)) return false;
        continue;
      }
      if ('not' in exp) {
        if (exp.not === null) {
          if (val === null || val === undefined) return false;
          continue;
        }
        if (val === exp.not) return false;
        continue;
      }
    }
    if (val !== expected) return false;
  }
  return true;
}

const stagedMemoryChunkApi = {
  groupBy: jest.fn(
    async ({ by, where }: { by: string[]; where: Record<string, unknown> }) => {
      const field = by[0];
      const rows = chunks.filter((c) => matchesWhere(c, where));
      const counts = new Map<unknown, number>();
      for (const row of rows) {
        const key = (row as Record<string, unknown>)[field];
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return [...counts.entries()].map(([value, count]) => ({
        [field]: value,
        _count: count,
      }));
    }
  ),
  count: jest.fn(
    async ({ where }: { where: Record<string, unknown> }) =>
      chunks.filter((c) => matchesWhere(c, where)).length
  ),
};

const fakePrisma = { stagedMemoryChunk: stagedMemoryChunkApi };

jest.mock('@/lib/utils/db', () => ({ prisma: fakePrisma }));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('@/lib/utils/metrics.util', () => ({
  counter: jest.fn(),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import { StagingService } from '@/services/staging.service';

const WS = 'ws_capture_stats';
const OTHER_WS = 'ws_other';
const NOW = new Date('2026-06-18T12:00:00.000Z');

let seq = 0;
function seed(partial: Partial<FakeChunk>): FakeChunk {
  seq++;
  const row: FakeChunk = {
    id: `chunk_${seq}`,
    workspaceId: WS,
    sourceSessionId: `sess_${seq}`,
    kind: 'CONVENTION',
    suggestMode: null,
    suggestedAt: null,
    discardedAt: null,
    discardMode: null,
    createdAt: new Date(NOW.getTime() - 1000),
    ...partial,
  };
  chunks.push(row);
  return row;
}

function reset(): void {
  chunks.length = 0;
  seq = 0;
  stagedMemoryChunkApi.groupBy.mockClear();
  stagedMemoryChunkApi.count.mockClear();
}

function seedCanonical(): void {
  seed({ sourceSessionId: 'A', suggestedAt: NOW, suggestMode: 'user_confirm' });
  seed({ sourceSessionId: 'A' });
  seed({
    sourceSessionId: 'B',
    kind: 'PATTERN',
    discardedAt: NOW,
    discardMode: 'user',
  });
  seed({
    sourceSessionId: 'B',
    kind: 'GOTCHA',
    discardedAt: NOW,
    discardMode: 'expired',
  });
  seed({
    sourceSessionId: 'C',
    kind: 'PREFERENCE',
    suggestedAt: NOW,
    suggestMode: 'task_done',
  });
  seed({
    sourceSessionId: 'C',
    suggestedAt: NOW,
    suggestMode: 'user_confirm',
    discardedAt: NOW,
    discardMode: 'revoked',
  });
  seed({ sourceSessionId: 'D', kind: null });
  seed({
    workspaceId: OTHER_WS,
    suggestedAt: NOW,
    suggestMode: 'user_confirm',
  });
  seed({ sourceSessionId: 'C', discardedAt: NOW, discardMode: 'repeat' });
  seed({
    sourceSessionId: 'D',
    kind: 'PATTERN',
    discardedAt: NOW,
    discardMode: 'suppressed',
  });
}

describe('StagingService.getCaptureStats', () => {
  beforeEach(reset);

  it('counts captures and slices by kind (legacy → LEGACY), workspace-isolated', async () => {
    seedCanonical();
    const stats = await new StagingService().getCaptureStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats.captured).toBe(9); // row 8 (OTHER_WS) excluded
    expect(stats.byKind).toEqual({
      CONVENTION: 4,
      PATTERN: 2,
      GOTCHA: 1,
      PREFERENCE: 1,
      LEGACY: 1,
    });
  });

  it('counts distinct sessions and captures/session', async () => {
    seedCanonical();
    const stats = await new StagingService().getCaptureStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats.sessions).toBe(4); // A, B, C, D
    expect(stats.capturesPerSession).toBe(2.25); // 9 / 4
  });

  it('partitions the lifecycle exactly: revoked-after-approve is dismissed, NOT approved', async () => {
    seedCanonical();
    const stats = await new StagingService().getCaptureStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats.approved).toBe(2); // rows 1 + 5 (row 6 was revoked → not approved)
    expect(stats.dismissed).toBe(3); // rows 3 (user) + 6 (revoked) + 10 (suppressed)
    expect(stats.expired).toBe(1); // row 4
    expect(stats.repeat).toBe(1); // row 9
    expect(stats.pending).toBe(2); // rows 2 + 7
    expect(stats.resolved).toBe(7);
    // The partition is exhaustive: the five terminal buckets sum to captured.
    expect(
      stats.approved +
        stats.dismissed +
        stats.expired +
        stats.repeat +
        stats.pending
    ).toBe(stats.captured);
  });

  it('separates human approvals from auto-posts and computes the approve-rate floor', async () => {
    seedCanonical();
    const stats = await new StagingService().getCaptureStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats.byApproveMode).toEqual({ human: 1, auto: 1 }); // row 1 human, row 5 auto
    expect(stats.approveRate).toBe(0.29);
  });

  it('returns approveRate=null when nothing has resolved yet', async () => {
    seed({}); // a single pending capture
    const stats = await new StagingService().getCaptureStats({
      workspaceId: WS,
      now: NOW,
    });

    expect(stats.captured).toBe(1);
    expect(stats.resolved).toBe(0);
    expect(stats.approveRate).toBeNull();
    expect(stats.capturesPerSession).toBe(1);
  });

  it('applies the windowMs createdAt filter', async () => {
    seed({ createdAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000) });
    seed({ createdAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000) });

    const stats = await new StagingService().getCaptureStats({
      workspaceId: WS,
      windowMs: 24 * 60 * 60 * 1000, // last 24h
      now: NOW,
    });

    expect(stats.captured).toBe(1);
    expect(stats.windowMs).toBe(24 * 60 * 60 * 1000);
  });
});
