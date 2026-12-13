/**
 * The meter's last 7 days, day by day. A fake Prisma and a mocked served
 * window stand in for the database.
 */
import type { PrismaClient } from '@prisma/client';

import {
  dayStart,
  getMemoryWeek,
  localDate,
} from '@/services/memory-week.service';
import { readServedWindow } from '@/services/served-window.service';

jest.mock('@/services/served-window.service', () => ({
  readServedWindow: jest.fn(),
}));

const servedMock = readServedWindow as jest.MockedFunction<
  typeof readServedWindow
>;

// 12:00 UTC on Dec 11 is 14:00 in UTC+2.
const NOW = new Date('2026-12-11T12:00:00.000Z');

function servedRow(
  sessionId: string | null,
  atomIds: string[],
  occurredAt: string,
  over: { surface?: string | null; blockChars?: number | null } = {}
) {
  return {
    sessionId,
    userId: 'u1',
    spaceId: null,
    surface: over.surface ?? 'claude-code',
    atomIds,
    ordinals: [],
    blockChars: over.blockChars === undefined ? 300 : over.blockChars,
    suppressedReason: null,
    rerankMode: null,
    rerankTopBefore: [],
    rerankTopAfter: [],
    rerankDisplaced: null,
    queryTokens: [],
    occurredAt: new Date(occurredAt),
  };
}

function fakeDb(data: {
  fires?: string[];
  chunks?: string[];
  preferences?: string[];
}) {
  const rows = (list: string[] | undefined, key: string) =>
    (list ?? []).map((iso) => ({ [key]: new Date(iso) }));
  return {
    guardrailFire: {
      findMany: jest.fn(() => Promise.resolve(rows(data.fires, 'firedAt'))),
    },
    stagedMemoryChunk: {
      findMany: jest.fn(() => Promise.resolve(rows(data.chunks, 'createdAt'))),
    },
    personalPreference: {
      findMany: jest.fn(() =>
        Promise.resolve(rows(data.preferences, 'createdAt'))
      ),
    },
  };
}

const asPrisma = (db: ReturnType<typeof fakeDb>): PrismaClient =>
  db as unknown as PrismaClient;

beforeEach(() => {
  servedMock.mockReset();
});

describe('day edges', () => {
  it("reads the viewer's calendar day, not UTC's", () => {
    // 23:30 UTC on Dec 10 is already Dec 11 in UTC+2.
    expect(localDate(new Date('2026-12-10T23:30:00Z'), 120)).toBe('2026-12-11');
    expect(localDate(new Date('2026-12-10T23:30:00Z'), 0)).toBe('2026-12-10');
    // Midnight Dec 5 in UTC+2 is 22:00 UTC on Dec 4.
    expect(dayStart(NOW, 120, 6).toISOString()).toBe(
      '2026-12-04T22:00:00.000Z'
    );
    expect(dayStart(NOW, -300, 0).toISOString()).toBe(
      '2026-12-11T05:00:00.000Z'
    );
  });
});

describe('getMemoryWeek', () => {
  it('counts each day: chats, rules, stops and what was learned', async () => {
    servedMock.mockResolvedValue({
      rows: [
        servedRow(
          's1',
          ['ka_conv_a', 'ka_conv_b', 'ka_mem_x'],
          '2026-12-11T08:00:00Z'
        ),
        servedRow('s1', ['ka_conv_a'], '2026-12-11T09:00:00Z'),
        servedRow('s2', ['ka_conv_a'], '2026-12-10T22:30:00Z'),
        // Nothing put in context, an Ask, no session, facts only: no chat, no rule.
        servedRow('s3', ['ka_conv_a'], '2026-12-09T10:00:00Z', {
          blockChars: 0,
        }),
        servedRow('s4', ['ka_conv_a'], '2026-12-09T10:00:00Z', {
          surface: 'web-ask',
        }),
        servedRow(null, ['ka_conv_a'], '2026-12-09T10:00:00Z'),
        servedRow('s5', ['ka_mem_x'], '2026-12-09T10:00:00Z'),
      ],
      truncated: false,
      oldestServedAt: null,
    } as unknown as Awaited<ReturnType<typeof readServedWindow>>);
    const db = fakeDb({
      fires: ['2026-12-11T10:00:00Z', '2026-12-08T10:00:00Z'],
      chunks: ['2026-12-11T10:00:00Z'],
      preferences: ['2026-12-05T10:00:00Z'],
    });

    const week = await getMemoryWeek(asPrisma(db), 'w1', {
      userId: 'u1',
      readableSpaceIds: ['sp1'],
      utcOffsetMinutes: 120,
      now: NOW,
    });

    expect(week.days.map((day) => day.date)).toEqual([
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
    ]);
    const today = week.days[6];
    // s2's serve at 22:30 UTC on Dec 10 is Dec 11 in UTC+2.
    expect(today).toEqual({
      date: '2026-12-11',
      chats: 2,
      rulesDelivered: 4,
      mistakesStopped: 1,
      correctionsLearned: 1,
    });
    expect(week.days[4]).toMatchObject({ chats: 0, rulesDelivered: 0 });
    expect(week.days[3]?.mistakesStopped).toBe(1);
    expect(week.days[0]?.correctionsLearned).toBe(1);

    expect(servedMock).toHaveBeenCalledWith(db, {
      workspaceId: 'w1',
      since: new Date('2026-12-04T22:00:00.000Z'),
      until: NOW,
      spaceIds: ['sp1'],
    });
    const fireWhere = (
      db.guardrailFire.findMany.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(fireWhere).toMatchObject({
      workspaceId: 'w1',
      exceptionReason: null,
      via: { not: 'leak' },
    });
    const chunkWhere = (
      db.stagedMemoryChunk.findMany.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(chunkWhere).toMatchObject({ workspaceId: 'w1', userId: 'u1' });
  });

  it('clamps an impossible offset', async () => {
    servedMock.mockResolvedValue({
      rows: [],
      truncated: true,
      oldestServedAt: null,
    } as unknown as Awaited<ReturnType<typeof readServedWindow>>);
    const week = await getMemoryWeek(asPrisma(fakeDb({})), 'w1', {
      userId: 'u1',
      readableSpaceIds: [],
      utcOffsetMinutes: 100_000,
      now: NOW,
    });
    expect(week.days).toHaveLength(7);
    expect(week.truncated).toBe(true);
    expect(week.days[6]?.date).toBe('2026-12-12');
  });
});
