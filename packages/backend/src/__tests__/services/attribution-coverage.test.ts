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

import type { PrismaClient } from '@prisma/client';
import { attributionSurface } from '@/lib/utils/attribution-surface';
import { appendSessionRetrieval } from '@/services/session-retrieval-log.service';

interface Row {
  workspaceId: string;
  sessionId: string | null;
  surface: string | null;
  source: string;
  atomIds: string[];
  ordinals: number[];
  queryTokens: string[];
  occurredAt: Date;
}

function makeFakePrisma() {
  const rows: Row[] = [];
  const prisma = {
    sessionRetrievalLog: {
      create: jest.fn(async ({ data }: { data: Partial<Row> }) => {
        const row: Row = {
          workspaceId: data.workspaceId!,
          sessionId: data.sessionId ?? null,
          surface: data.surface ?? null,
          source: data.source ?? 'GET_KNOWLEDGE',
          atomIds: data.atomIds ?? [],
          ordinals: data.ordinals ?? [],
          queryTokens: data.queryTokens ?? [],
          occurredAt: new Date(),
        };
        rows.push(row);
        return row;
      }),
    },
  };
  return { prisma: prisma as unknown as PrismaClient, rows };
}

describe('appendSessionRetrieval: the unkeyed serve', () => {
  it('records an unattributable recall instead of dropping it', async () => {
    const { prisma, rows } = makeFakePrisma();
    await appendSessionRetrieval(prisma, {
      workspaceId: 'ws-1',
      sessionId: null,
      surface: 'cursor',
      source: 'GET_KNOWLEDGE',
      atomIds: ['ka_1', 'ka_2'],
      queryTokens: ['auth', 'token'],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sessionId).toBeNull();
    expect(rows[0]!.surface).toBe('cursor');
    expect(rows[0]!.atomIds).toEqual(['ka_1', 'ka_2']);
  });

  it('refuses to store ordinals on an unkeyed serve', async () => {
    const { prisma, rows } = makeFakePrisma();
    await appendSessionRetrieval(prisma, {
      workspaceId: 'ws-1',
      sessionId: null,
      surface: 'cursor',
      source: 'GET_KNOWLEDGE',
      atomIds: ['ka_1'],
      ordinals: [1],
      queryTokens: ['auth'],
    });
    expect(rows[0]!.ordinals).toEqual([]);
  });

  it('still stores ordinals on a keyed serve', async () => {
    const { prisma, rows } = makeFakePrisma();
    await appendSessionRetrieval(prisma, {
      workspaceId: 'ws-1',
      sessionId: 'mcp-sess-1',
      surface: 'claude-code',
      source: 'GET_KNOWLEDGE',
      atomIds: ['ka_1'],
      ordinals: [1],
      queryTokens: ['auth'],
    });
    expect(rows[0]!.sessionId).toBe('mcp-sess-1');
    expect(rows[0]!.ordinals).toEqual([1]);
  });

  it('still no-ops on a genuinely empty touch', async () => {
    const { prisma, rows } = makeFakePrisma();
    await appendSessionRetrieval(prisma, {
      workspaceId: 'ws-1',
      sessionId: null,
      surface: 'cursor',
      source: 'GET_KNOWLEDGE',
      atomIds: [],
    });
    expect(rows).toHaveLength(0);
  });
});

describe('attributionSurface', () => {
  it('prefers the client name and normalises it to lower-kebab', () => {
    expect(
      attributionSurface({
        clientName: 'Claude Code',
      })
    ).toBe('claude-code');
  });

  it('says `unknown` rather than borrowing another surface name', () => {
    expect(attributionSurface({ clientName: null })).toBe('unknown');
    expect(attributionSurface({})).toBe('unknown');
  });
});
