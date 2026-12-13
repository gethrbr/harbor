/**
 * `bridgeSessionCaptures`: bind an agent session's captures to the id its
 * recall was logged under.
 *
 * The three refusals are the subject, not the happy path. A
 * `(workspace, shortId)` pair can be held by more than one chunk, so a ref can
 * be ambiguous; and one transport session can span many Claude Code sessions,
 * so a stamp that could be re-pointed
 * would silently move a capture between them.
 */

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
import {
  bridgeSessionCaptures,
  MAX_LEARNING_REFS,
} from '@/services/session-retrieval-log.service';

const WORKSPACE = 'ws_1';
const AGENT_SESSION = 'ec9154d3-0af1-4a1b-9c22-8a1f0f2b7d41';

interface Chunk {
  id: string;
  workspaceId: string;
  shortId: string | null;
  agentSessionId: string | null;
}

function makeFakePrisma(seed: Chunk[]) {
  const rows: Chunk[] = seed.map((row) => ({ ...row }));
  const findManyCalls: unknown[] = [];
  const updateManyCalls: unknown[] = [];

  const prisma = {
    stagedMemoryChunk: {
      findMany: jest.fn(async (args: { where: Record<string, unknown> }) => {
        findManyCalls.push(args);
        const where = args.where as {
          workspaceId: string;
          shortId: { in: string[] };
        };
        return rows
          .filter(
            (row) =>
              row.workspaceId === where.workspaceId &&
              row.shortId !== null &&
              where.shortId.in.includes(row.shortId)
          )
          .map((row) => ({
            id: row.id,
            shortId: row.shortId,
            agentSessionId: row.agentSessionId,
          }));
      }),
      updateMany: jest.fn(
        async (args: {
          where: Record<string, unknown>;
          data: { agentSessionId: string };
        }) => {
          updateManyCalls.push(args);
          const where = args.where as {
            id: { in: string[] };
            workspaceId: string;
            agentSessionId: null;
          };
          let count = 0;
          for (const row of rows) {
            if (!where.id.in.includes(row.id)) continue;
            if (row.workspaceId !== where.workspaceId) continue;
            // The write-once predicate, modelled faithfully: a row that already
            // carries a key is not updated. A fake that ignored it would make
            // every write-once assertion here vacuous.
            if (where.agentSessionId === null && row.agentSessionId !== null)
              continue;
            row.agentSessionId = args.data.agentSessionId;
            count += 1;
          }
          return { count };
        }
      ),
    },
  };

  const preferenceUpdates: unknown[] = [];
  const withPreferences = {
    ...prisma,
    personalPreference: {
      updateMany: jest.fn(async (args: unknown) => {
        preferenceUpdates.push(args);
        return { count: 1 };
      }),
    },
  };

  return {
    prisma: withPreferences,
    rows,
    findManyCalls,
    updateManyCalls,
    preferenceUpdates,
  };
}

const asPrisma = (p: unknown): PrismaClient => p as PrismaClient;

describe('bridgeSessionCaptures', () => {
  it('stamps a capture whose ref names exactly one chunk', async () => {
    const { prisma, rows } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: WORKSPACE,
        shortId: 'lrn_abcd',
        agentSessionId: null,
      },
    ]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_abcd'],
    });

    expect(result).toEqual({
      stamped: 1,
      ambiguous: 0,
      unknown: 0,
      alreadyStamped: 0,
      preferencesLinked: 0,
    });
    expect(rows[0].agentSessionId).toBe(AGENT_SESSION);
  });

  it('REFUSES an ambiguous ref rather than picking one', async () => {
    const { prisma, rows, updateManyCalls } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: WORKSPACE,
        shortId: 'lrn_dupe',
        agentSessionId: null,
      },
      {
        id: 'c2',
        workspaceId: WORKSPACE,
        shortId: 'lrn_dupe',
        agentSessionId: null,
      },
    ]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_dupe'],
    });

    expect(result.ambiguous).toBe(1);
    expect(result.stamped).toBe(0);
    expect(updateManyCalls).toHaveLength(0);
    expect(rows.every((row) => row.agentSessionId === null)).toBe(true);
  });

  it('counts a ref that names no chunk here, and writes nothing', async () => {
    const { prisma, updateManyCalls } = makeFakePrisma([]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_gone'],
    });

    expect(result.unknown).toBe(1);
    expect(updateManyCalls).toHaveLength(0);
  });

  it('never re-points a capture that is already bound (write-once)', async () => {
    const { prisma, rows } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: WORKSPACE,
        shortId: 'lrn_abcd',
        agentSessionId: 'the-first-session',
      },
    ]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_abcd'],
    });

    expect(result.alreadyStamped).toBe(1);
    expect(result.stamped).toBe(0);
    expect(rows[0].agentSessionId).toBe('the-first-session');
  });

  it('carries the write-once predicate in the WHERE, not in the read', async () => {
    // The same session is reported twice by design (SessionEnd, then the next
    // session's drain) and the two can race. Deciding write-once from the row we
    // read would let the loser overwrite the winner.
    const { prisma, updateManyCalls } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: WORKSPACE,
        shortId: 'lrn_abcd',
        agentSessionId: null,
      },
    ]);

    await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_abcd'],
    });

    expect(updateManyCalls[0]).toMatchObject({
      where: { workspaceId: WORKSPACE, agentSessionId: null },
    });
  });

  it('books a row lost to a concurrent report as alreadyStamped, so the counters still account for every ref', async () => {
    const { prisma } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: WORKSPACE,
        shortId: 'lrn_aaaa',
        agentSessionId: null,
      },
      {
        id: 'c2',
        workspaceId: WORKSPACE,
        shortId: 'lrn_bbbb',
        agentSessionId: null,
      },
    ]);
    // The read saw two NULLs; between read and write, another report claims one.
    prisma.stagedMemoryChunk.updateMany.mockImplementation(async () => ({
      count: 1,
    }));

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_aaaa', 'lrn_bbbb'],
    });

    expect(result.stamped).toBe(1);
    expect(result.alreadyStamped).toBe(1);
    expect(
      result.stamped + result.alreadyStamped + result.ambiguous + result.unknown
    ).toBe(2);
  });

  it('drops malformed refs before they reach the query', async () => {
    const { prisma, findManyCalls } = makeFakePrisma([]);

    await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: [
        'lrn_ok',
        '',
        'lrn_',
        'not-a-ref',
        'lrn_with-dash',
        `lrn_${'x'.repeat(40)}`,
      ],
    });

    expect(findManyCalls).toHaveLength(1);
    expect(
      (findManyCalls[0] as { where: { shortId: { in: string[] } } }).where
        .shortId.in
    ).toEqual(['lrn_ok']);
  });

  it('does not query at all when nothing survives validation', async () => {
    const { prisma, findManyCalls } = makeFakePrisma([]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['nope', ''],
    });

    expect(findManyCalls).toHaveLength(0);
    expect(result.stamped).toBe(0);
  });

  it('dedupes and caps the ref list', async () => {
    const { prisma, findManyCalls } = makeFakePrisma([]);
    const refs = [
      'lrn_same',
      'lrn_same',
      ...Array.from({ length: MAX_LEARNING_REFS + 20 }, (_, i) => `lrn_r${i}`),
    ];

    await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: refs,
    });

    const sent = (findManyCalls[0] as { where: { shortId: { in: string[] } } })
      .where.shortId.in;
    expect(sent).toHaveLength(MAX_LEARNING_REFS);
    expect(new Set(sent).size).toBe(sent.length);
  });

  it('cannot reach another workspace’s capture', async () => {
    const { prisma, rows } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: 'ws_other',
        shortId: 'lrn_abcd',
        agentSessionId: null,
      },
    ]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_abcd'],
    });

    expect(result.unknown).toBe(1);
    expect(rows[0].agentSessionId).toBeNull();
  });

  it("binds the caller's own preference named by a pref_ ref, write-once", async () => {
    const { prisma, findManyCalls, preferenceUpdates } = makeFakePrisma([]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      userId: 'u_me',
      sessionId: AGENT_SESSION,
      learningRefs: ['pref_cmabc123', 'pref_cmabc123', 'pref_bad-id', 'pref_'],
    });

    expect(result.preferencesLinked).toBe(1);
    expect(preferenceUpdates).toEqual([
      {
        where: {
          workspaceId: WORKSPACE,
          userId: 'u_me',
          id: { in: ['cmabc123'] },
          agentSessionId: null,
        },
        data: { agentSessionId: AGENT_SESSION },
      },
    ]);
    // A pref_ ref is never looked up as a capture.
    expect(findManyCalls).toHaveLength(0);
  });

  it('binds no preference without the reporting person', async () => {
    const { prisma, preferenceUpdates } = makeFakePrisma([]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      sessionId: AGENT_SESSION,
      learningRefs: ['pref_cmabc123'],
    });

    expect(result.preferencesLinked).toBe(0);
    expect(preferenceUpdates).toHaveLength(0);
  });

  it('binds captures and preferences from one report, each its own way', async () => {
    const { prisma, rows, preferenceUpdates } = makeFakePrisma([
      {
        id: 'c1',
        workspaceId: WORKSPACE,
        shortId: 'lrn_abcd',
        agentSessionId: null,
      },
    ]);

    const result = await bridgeSessionCaptures(asPrisma(prisma), {
      workspaceId: WORKSPACE,
      userId: 'u_me',
      sessionId: AGENT_SESSION,
      learningRefs: ['lrn_abcd', 'pref_cmabc123'],
    });

    expect(result).toEqual({
      stamped: 1,
      ambiguous: 0,
      unknown: 0,
      alreadyStamped: 0,
      preferencesLinked: 1,
    });
    expect(rows[0].agentSessionId).toBe(AGENT_SESSION);
    expect(preferenceUpdates).toHaveLength(1);
  });

  it('never throws when the preference bind fails', async () => {
    const { prisma } = makeFakePrisma([]);
    prisma.personalPreference.updateMany.mockImplementation(async () => {
      throw new Error('db is down');
    });

    await expect(
      bridgeSessionCaptures(asPrisma(prisma), {
        workspaceId: WORKSPACE,
        userId: 'u_me',
        sessionId: AGENT_SESSION,
        learningRefs: ['pref_cmabc123'],
      })
    ).resolves.toMatchObject({ preferencesLinked: 0 });
  });

  it('never throws: the report’s real job is reinforcement', async () => {
    const { prisma } = makeFakePrisma([]);
    prisma.stagedMemoryChunk.findMany.mockImplementation(async () => {
      throw new Error('db is down');
    });

    await expect(
      bridgeSessionCaptures(asPrisma(prisma), {
        workspaceId: WORKSPACE,
        sessionId: AGENT_SESSION,
        learningRefs: ['lrn_abcd'],
      })
    ).resolves.toEqual({
      stamped: 0,
      ambiguous: 0,
      unknown: 0,
      alreadyStamped: 0,
      preferencesLinked: 0,
    });
  });
});
