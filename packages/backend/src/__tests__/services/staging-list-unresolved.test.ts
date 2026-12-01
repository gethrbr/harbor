jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import type { StagedMemoryChunk } from '@prisma/client';

import {
  CONNECTOR_SESSION_PREFIX,
  connectorSessionId,
} from '@/lib/constants/source-session';

type FakeChunk = Pick<
  StagedMemoryChunk,
  | 'id'
  | 'workspaceId'
  | 'sourceSessionId'
  | 'content'
  | 'createdAt'
  | 'suggestedAt'
  | 'discardedAt'
  | 'expiresAt'
>;

const NOW = new Date('2026-09-16T04:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const chunks: FakeChunk[] = [];

type Where = Record<string, unknown>;

function matchesLeaf(val: unknown, expected: unknown): boolean {
  if (expected === null) return val === null || val === undefined;
  if (typeof expected === 'object' && expected !== null) {
    const exp = expected as Record<string, unknown>;
    if ('gt' in exp) return val instanceof Date && val > (exp.gt as Date);
    if ('startsWith' in exp)
      return (
        typeof val === 'string' && val.startsWith(exp.startsWith as string)
      );
    throw new Error(`fake where: unsupported operator ${JSON.stringify(exp)}`);
  }
  return val === expected;
}

function matchesWhere(row: FakeChunk, where: Where): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'NOT') {
      if (matchesWhere(row, expected as Where)) return false;
      continue;
    }
    if (!matchesLeaf((row as Record<string, unknown>)[key], expected))
      return false;
  }
  return true;
}

const findMany = jest.fn(
  async ({
    where,
    orderBy,
  }: {
    where: Where;
    orderBy?: { createdAt?: 'asc' | 'desc' };
  }) => {
    const rows = chunks.filter((c) => matchesWhere(c, where));
    if (orderBy?.createdAt === 'asc') {
      rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    }
    return rows;
  }
);

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    stagedMemoryChunk: {
      findMany: (args: Parameters<typeof findMany>[0]) => findMany(args),
    },
  },
}));

import { StagingService } from '@/services/staging.service';

function chunk(partial: Partial<FakeChunk> & { id: string }): FakeChunk {
  return {
    workspaceId: 'ws_1',
    sourceSessionId: 'sess_agent_1',
    content: 'Use pnpm, never npm, in this repo.',
    createdAt: new Date(NOW.getTime() - 2 * DAY_MS),
    suggestedAt: null,
    discardedAt: null,
    expiresAt: new Date(NOW.getTime() + 20 * DAY_MS),
    ...partial,
  };
}

beforeEach(() => {
  chunks.length = 0;
  findMany.mockClear();
});

describe('StagingService.listUnresolved - what the corroboration job may decide on', () => {
  it('returns an undecided agent chunk and not a connector chunk with the same shape', async () => {
    chunks.push(
      chunk({ id: 'c_agent' }),
      chunk({
        id: 'c_slack',
        sourceSessionId: connectorSessionId('slack', 'C0A1:171234.5678'),
      }),
      chunk({
        id: 'c_notion',
        sourceSessionId: `${CONNECTOR_SESSION_PREFIX}notion:page_9:sec_2`,
      })
    );

    const rows = await new StagingService().listUnresolved(NOW);

    expect(rows.map((r) => r.id)).toEqual(['c_agent']);
  });

  it('still excludes suggested, discarded and expired agent chunks', async () => {
    chunks.push(
      chunk({ id: 'c_open' }),
      chunk({ id: 'c_suggested', suggestedAt: NOW }),
      chunk({ id: 'c_discarded', discardedAt: NOW }),
      chunk({ id: 'c_expired', expiresAt: new Date(NOW.getTime() - 1) })
    );

    const rows = await new StagingService().listUnresolved(NOW);

    expect(rows.map((r) => r.id)).toEqual(['c_open']);
  });

  it('sends the exclusion as a predicate, so Postgres decides it, not a post-filter', async () => {
    await new StagingService().listUnresolved(NOW);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]![0].where).toMatchObject({
      suggestedAt: null,
      discardedAt: null,
      NOT: { sourceSessionId: { startsWith: 'connector:' } },
    });
  });

  it('the gate and the exclusion spell the prefix the same way', () => {
    expect(connectorSessionId('github', 'pr_12')).toBe(
      'connector:github:pr_12'
    );
    expect(
      connectorSessionId('github', 'pr_12').startsWith(CONNECTOR_SESSION_PREFIX)
    ).toBe(true);
  });
});
