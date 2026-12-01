const findManyLive = jest.fn();
const findManyArchive = jest.fn();

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    sessionRetrievalLog: { findMany: (...a: unknown[]) => findManyLive(...a) },
    retrievalQuerySample: {
      findMany: (...a: unknown[]) => findManyArchive(...a),
    },
    // Nothing dismissed here; the dismissal cases live in the routes suite and
    // against real Postgres in `unanswered-questions.pg.test.ts`.
    unansweredQuestionDismissal: { findMany: async () => [] },
  },
}));

import { prisma } from '@/lib/utils/db';
import {
  foldPlural,
  groupKey,
  isUnansweredRecall,
  readUnansweredQuestions,
} from '@/services/unanswered-questions.service';

const NOW = new Date('2026-09-20T12:00:00Z');

let serial = 0;
function row(
  over: Partial<{
    id: string;
    sessionId: string | null;
    spaceId: string | null;
    atomIds: string[];
    suppressedReason: string | null;
    queryTokens: string[];
    occurredAt: Date;
  }> = {}
) {
  serial += 1;
  return {
    id: `r${serial}`,
    sessionId: 's1',
    userId: null,
    spaceId: null,
    surface: 'cli-hook',
    atomIds: [],
    ordinals: [],
    blockChars: null,
    suppressedReason: null,
    rerankMode: null,
    rerankTopBefore: null,
    rerankTopAfter: null,
    rerankDisplaced: null,
    queryTokens: ['staging', 'rollback', 'deploy'],
    occurredAt: NOW,
    ...over,
  };
}

const read = (rows: ReturnType<typeof row>[]) => {
  findManyLive.mockResolvedValue(rows);
  findManyArchive.mockResolvedValue([]);
  return readUnansweredQuestions(prisma, { workspaceId: 'ws_1', now: NOW });
};

beforeEach(() => {
  serial = 0;
  findManyLive.mockReset();
  findManyArchive.mockReset();
});

describe('what counts as an unanswered question', () => {
  it('counts a recall that tried and found nothing', () => {
    expect(
      isUnansweredRecall({
        atomIds: [],
        suppressedReason: null,
        queryTokens: ['deploy'],
      })
    ).toBe(true);
  });

  it('does NOT count a recall that served something', () => {
    expect(
      isUnansweredRecall({
        atomIds: ['ka_1'],
        suppressedReason: null,
        queryTokens: ['deploy'],
      })
    ).toBe(false);
  });

  it('does NOT count a recall harbor declined on purpose', () => {
    // The turn gate working is not a gap in the brain. Folding these in would
    // punish the gate for doing its job.
    for (const reason of [
      'machine-turn',
      'few-terms',
      'no-semantic-signal',
      'low-signal',
    ]) {
      expect(
        isUnansweredRecall({
          atomIds: [],
          suppressedReason: reason,
          queryTokens: ['deploy'],
        })
      ).toBe(false);
    }
  });

  it('does NOT count a recall that asked in no words we kept', () => {
    expect(
      isUnansweredRecall({
        atomIds: [],
        suppressedReason: null,
        queryTokens: [],
      })
    ).toBe(false);
  });
});

describe('folding the simple plural, at read time only', () => {
  it('folds the plural the corpus actually splits on', () => {
    expect(foldPlural('migrations')).toBe('migration');
    expect(foldPlural('queries')).toBe('query');
    expect(foldPlural('statuses')).toBe('status');
  });

  it('leaves a word that merely ends in s alone', () => {
    expect(foldPlural('status')).toBe('status');
    expect(foldPlural('class')).toBe('class');
    expect(foldPlural('css')).toBe('css');
  });

  it('does not reach for a real stemmer', () => {
    expect(foldPlural('deploys')).toBe('deploy');
    expect(foldPlural('deployed')).toBe('deployed');
    expect(foldPlural('deployment')).toBe('deployment');
  });

  it('folds a singular ending in -se onto its own plural', () => {
    for (const [singular, plural] of [
      ['release', 'releases'],
      ['database', 'databases'],
      ['response', 'responses'],
      ['case', 'cases'],
      ['phase', 'phases'],
      ['license', 'licenses'],
      ['use', 'uses'],
      ['index', 'indexes'],
    ]) {
      expect([singular, foldPlural(singular)]).toEqual([
        singular,
        foldPlural(plural),
      ]);
    }
  });

  it('still folds the -es plural that follows a sibilant', () => {
    expect(foldPlural('classes')).toBe(foldPlural('class'));
    expect(foldPlural('statuses')).toBe(foldPlural('status'));
    expect(foldPlural('processes')).toBe(foldPlural('process'));
    expect(foldPlural('batches')).toBe(foldPlural('batch'));
    expect(foldPlural('boxes')).toBe(foldPlural('box'));
  });

  it('makes a question the same question whatever order it was asked in', () => {
    expect(groupKey(['rollback', 'migrations'])).toBe(
      groupKey(['migration', 'rollback'])
    );
  });
});

describe('the floors', () => {
  it('shows a question asked 3 times across 2 sessions', async () => {
    const result = await read([
      row({ sessionId: 's1' }),
      row({ sessionId: 's1' }),
      row({ sessionId: 's2' }),
    ]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].asks).toBe(3);
    expect(result.groups[0].sessions).toBe(2);
  });

  it('hides one agent looping inside a single session', async () => {
    const result = await read([
      row({ sessionId: 's1' }),
      row({ sessionId: 's1' }),
      row({ sessionId: 's1' }),
      row({ sessionId: 's1' }),
    ]);
    expect(result.groups).toEqual([]);
    // Still counted in the denominator, so the page can be honest about it.
    expect(result.emptyRecalls).toBe(4);
  });

  it('hides a question asked twice', async () => {
    const result = await read([
      row({ sessionId: 's1' }),
      row({ sessionId: 's2' }),
    ]);
    expect(result.groups).toEqual([]);
  });

  it('does not let an unkeyed recall satisfy the session floor by itself', async () => {
    const result = await read([
      row({ sessionId: 's1' }),
      row({ sessionId: null }),
      row({ sessionId: null }),
    ]);
    expect(result.groups).toEqual([]);
  });

  it('hides a question of fewer than 3 distinct words', async () => {
    for (const asked of [['fix'], ['next', 'steps'], ['acp', 'git']]) {
      const result = await read([
        row({ sessionId: 's1', queryTokens: asked }),
        row({ sessionId: 's2', queryTokens: asked }),
        row({ sessionId: 's3', queryTokens: asked }),
      ]);
      expect(result.groups).toEqual([]);
      // Still in the denominator: those searches happened and came back empty.
      // The page says what it is showing, not that nothing was asked.
      expect(result.emptyRecalls).toBe(3);
    }
  });

  it('counts the words AFTER folding, so a plural pair is one word', async () => {
    // `release releases rollback` is two distinct words, not three. Counting
    // the phrasing instead of the key would let a repeated word buy the bar.
    const asked = ['release', 'releases', 'rollback'];
    const result = await read([
      row({ sessionId: 's1', queryTokens: asked }),
      row({ sessionId: 's2', queryTokens: asked }),
      row({ sessionId: 's3', queryTokens: asked }),
    ]);
    expect(result.groups).toEqual([]);
  });
});

describe('harbor asking harbor', () => {
  const SELF_ECHO = [
    'capture',
    'pass',
    'call',
    'harbor',
    'record',
    'learning',
    'durable',
    'costly',
    'session',
    'bar',
    'zero',
    'normal',
    'outcome',
    'nothing',
    'qualifies',
    'finish',
  ];

  it('is not an unanswered question', () => {
    expect(
      isUnansweredRecall({
        atomIds: [],
        suppressedReason: null,
        queryTokens: SELF_ECHO,
      })
    ).toBe(false);
  });

  it('is kept off the list AND out of the denominator', async () => {
    const result = await read([
      row({ sessionId: 's1', queryTokens: SELF_ECHO }),
      row({ sessionId: 's2', queryTokens: SELF_ECHO }),
      row({ sessionId: 's3', queryTokens: SELF_ECHO }),
    ]);
    expect(result.groups).toEqual([]);
    expect(result.emptyRecalls).toBe(0);
  });

  it('leaves a real question that happens to mention capture alone', () => {
    // The control arm. The detector is anchored at the start of the turn, so a
    // person asking ABOUT the capture pass has asked a question.
    expect(
      isUnansweredRecall({
        atomIds: [],
        suppressedReason: null,
        queryTokens: ['why', 'does', 'capture', 'pass', 'record', 'nothing'],
      })
    ).toBe(true);
  });

  it('keeps a harness turn off the list the same way', async () => {
    // Same read-side belt, for the rows logged before the turn gate could set
    // `suppressedReason` on them.
    const result = await read([
      row({
        sessionId: 's1',
        queryTokens: ['task', 'notification', 'agent', 'finished'],
      }),
      row({
        sessionId: 's2',
        queryTokens: ['task', 'notification', 'agent', 'finished'],
      }),
      row({
        sessionId: 's3',
        queryTokens: ['task', 'notification', 'agent', 'finished'],
      }),
    ]);
    expect(result.groups).toEqual([]);
    expect(result.emptyRecalls).toBe(0);
  });
});

describe('grouping', () => {
  it('folds plurals together rather than splitting one question in two', async () => {
    const result = await read([
      row({ sessionId: 's1', queryTokens: ['migration', 'rollback', 'prod'] }),
      row({ sessionId: 's2', queryTokens: ['migrations', 'rollback', 'prod'] }),
      row({ sessionId: 's3', queryTokens: ['rollback', 'migrations', 'prod'] }),
    ]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].asks).toBe(3);
  });

  it('labels the group with the commonest PHRASING, spelling and all', async () => {
    const result = await read([
      row({ sessionId: 's1', queryTokens: ['migrations', 'rollback', 'prod'] }),
      row({ sessionId: 's2', queryTokens: ['migrations', 'rollback', 'prod'] }),
      row({ sessionId: 's3', queryTokens: ['migration', 'rollback', 'prod'] }),
    ]);
    expect(result.groups[0].terms).toEqual(['migrations', 'rollback', 'prod']);
  });

  it('shows the words in the order they were ASKED, not sorted', async () => {
    const asked = ['why', 'recall', 'returns', 'empty', 'bundles'];
    const result = await read([
      row({ sessionId: 's1', queryTokens: asked }),
      row({ sessionId: 's2', queryTokens: asked }),
      row({ sessionId: 's3', queryTokens: asked }),
    ]);
    expect(result.groups[0].terms).toEqual(asked);
    // And the key is still the sorted, folded set, the identity is unchanged.
    expect(result.groups[0].key).toBe('bundle empty recall return why');
  });

  it('picks the commonest phrasing when one question was asked two ways', async () => {
    const result = await read([
      row({ sessionId: 's1', queryTokens: ['rollback', 'staging', 'deploys'] }),
      row({ sessionId: 's2', queryTokens: ['rollback', 'staging', 'deploys'] }),
      row({ sessionId: 's3', queryTokens: ['deploy', 'staging', 'rollback'] }),
    ]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].asks).toBe(3);
    expect(result.groups[0].terms).toEqual(['rollback', 'staging', 'deploys']);
  });

  it('keeps two genuinely different questions apart', async () => {
    const result = await read([
      row({ sessionId: 's1', queryTokens: ['staging', 'rollback', 'deploy'] }),
      row({ sessionId: 's2', queryTokens: ['staging', 'rollback', 'deploy'] }),
      row({ sessionId: 's3', queryTokens: ['staging', 'rollback', 'deploy'] }),
      row({ sessionId: 's1', queryTokens: ['github', 'webhook', 'retry'] }),
      row({ sessionId: 's2', queryTokens: ['github', 'webhook', 'retry'] }),
      row({ sessionId: 's3', queryTokens: ['github', 'webhook', 'retry'] }),
    ]);
    expect(result.groups).toHaveLength(2);
  });

  it('orders by asks, most first', async () => {
    const result = await read([
      ...Array.from({ length: 3 }, (_, i) =>
        row({ sessionId: `s${i}`, queryTokens: ['github', 'webhook', 'retry'] })
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        row({
          sessionId: `s${i}`,
          queryTokens: ['staging', 'rollback', 'deploy'],
        })
      ),
    ]);
    expect(result.groups.map((g) => g.asks)).toEqual([5, 3]);
  });
});

describe('the read itself', () => {
  it('reads BOTH tables, because the live one erases itself at 7 days', async () => {
    findManyLive.mockResolvedValue([row({ sessionId: 's1' })]);
    findManyArchive.mockResolvedValue([
      row({ id: 'a1', sessionId: 's2' }),
      row({ id: 'a2', sessionId: 's3' }),
    ]);

    const result = await readUnansweredQuestions(prisma, {
      workspaceId: 'ws_1',
      now: NOW,
    });

    expect(findManyLive).toHaveBeenCalledTimes(1);
    expect(findManyArchive).toHaveBeenCalledTimes(1);
    // Three asks only because the archive was read. A live-only read would have
    // one, and would have silently made "30 days" mean seven.
    expect(result.groups[0].asks).toBe(3);
  });

  it('scopes the read to the workspace', async () => {
    await read([]);
    expect(findManyLive.mock.calls[0][0].where.workspaceId).toBe('ws_1');
    expect(findManyArchive.mock.calls[0][0].where.workspaceId).toBe('ws_1');
  });

  it('asks for 30 days by default', async () => {
    await read([]);
    const since = findManyLive.mock.calls[0][0].where.occurredAt.gte as Date;
    expect(Math.round((NOW.getTime() - since.getTime()) / 86_400_000)).toBe(30);
  });

  const whereOf = (call: jest.Mock) =>
    call.mock.calls[0][0].where as Record<string, unknown>;

  it('asks the database for the EMPTY rows only', async () => {
    await read([]);
    for (const table of [findManyLive, findManyArchive]) {
      expect(whereOf(table).atomIds).toEqual({ isEmpty: true });
    }
  });

  it('pushes the Space filter into the query, not only into JS', async () => {
    findManyLive.mockResolvedValue([]);
    findManyArchive.mockResolvedValue([]);
    await readUnansweredQuestions(prisma, {
      workspaceId: 'ws_1',
      now: NOW,
      readableSpaceIds: ['p_mine'],
    });
    for (const table of [findManyLive, findManyArchive]) {
      expect(whereOf(table).AND).toEqual([
        { OR: [{ spaceId: null }, { spaceId: { in: ['p_mine'] } }] },
      ]);
    }
  });

  it('sends an empty `in` rather than no clause when the reader reaches nothing', async () => {
    findManyLive.mockResolvedValue([]);
    findManyArchive.mockResolvedValue([]);
    await readUnansweredQuestions(prisma, {
      workspaceId: 'ws_1',
      now: NOW,
      readableSpaceIds: [],
    });
    expect(whereOf(findManyLive).AND).toEqual([
      { OR: [{ spaceId: null }, { spaceId: { in: [] } }] },
    ]);
  });

  it('sends no Space clause at all for an internal caller', async () => {
    await read([]);
    expect(whereOf(findManyLive).AND).toBeUndefined();
  });

  it('excludes a suppressed recall from the list AND from the denominator', async () => {
    const result = await read([
      row({ sessionId: 's1' }),
      row({ sessionId: 's2' }),
      row({ sessionId: 's3', suppressedReason: 'machine-turn' }),
      row({ sessionId: 's4', suppressedReason: 'few-terms' }),
    ]);
    expect(result.groups).toEqual([]);
    expect(result.emptyRecalls).toBe(2);
  });
});

describe('Space isolation (on the section beside the queue)', () => {
  const inSpace = (spaceId: string | null, tokens: string[]) => [
    row({ spaceId, queryTokens: tokens, sessionId: 'a' }),
    row({ spaceId, queryTokens: tokens, sessionId: 'b' }),
    row({ spaceId, queryTokens: tokens, sessionId: 'c' }),
  ];

  const readAs = (
    rows: ReturnType<typeof row>[],
    readableSpaceIds: string[] | undefined
  ) => {
    findManyLive.mockResolvedValue(rows);
    findManyArchive.mockResolvedValue([]);
    return readUnansweredQuestions(prisma, {
      workspaceId: 'ws_1',
      now: NOW,
      ...(readableSpaceIds ? { readableSpaceIds } : {}),
    });
  };

  it('hides a Space the reader does not reach', async () => {
    const result = await readAs(
      inSpace('p_client', ['payroll', 'acme', 'export']),
      ['p_mine']
    );
    expect(result.groups).toEqual([]);
    // The denominator must move with the rows. Counting a hidden recall would
    // tell the reader there are 3 empty searches they cannot see.
    expect(result.emptyRecalls).toBe(0);
  });

  it('shows a Space the reader does reach', async () => {
    const result = await readAs(
      inSpace('p_mine', ['payroll', 'acme', 'export']),
      ['p_mine']
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].asks).toBe(3);
  });

  it('keeps recalls with no Space, which are workspace-level', async () => {
    const result = await readAs(inSpace(null, ['deploy', 'freeze', 'window']), [
      'p_mine',
    ]);
    expect(result.groups).toHaveLength(1);
  });

  it('an EMPTY readable list hides every Space rather than acting as no filter', async () => {
    const result = await readAs(
      inSpace('p_client', ['payroll', 'acme', 'export']),
      []
    );
    expect(result.groups).toEqual([]);
  });

  it('reads everything when no list is passed at all, for an internal caller', async () => {
    const result = await readAs(
      inSpace('p_client', ['payroll', 'acme', 'export']),
      undefined
    );
    expect(result.groups).toHaveLength(1);
  });

  it('mixes: one reachable Space, one not, in the same read', async () => {
    const result = await readAs(
      [
        ...inSpace('p_mine', ['deploy', 'staging', 'window']),
        ...inSpace('p_client', ['payroll', 'acme', 'export']),
      ],
      ['p_mine']
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].terms).toEqual(['deploy', 'staging', 'window']);
  });
});

describe('the group cap says when it bit', () => {
  const manyGroups = (n: number) =>
    Array.from({ length: n }, (_, i) => [
      row({
        queryTokens: [`topic${i}`, 'missing', 'answer'],
        sessionId: `a${i}`,
      }),
      row({
        queryTokens: [`topic${i}`, 'missing', 'answer'],
        sessionId: `b${i}`,
      }),
      row({
        queryTokens: [`topic${i}`, 'missing', 'answer'],
        sessionId: `c${i}`,
      }),
    ]).flat();

  it('reports how many cleared the floors, not how many it returned', async () => {
    const result = await read(manyGroups(25));
    expect(result.groups).toHaveLength(20);
    expect(result.groupsFound).toBe(25);
  });

  it('agrees with the row count when nothing was cut', async () => {
    const result = await read(manyGroups(3));
    expect(result.groups).toHaveLength(3);
    expect(result.groupsFound).toBe(3);
  });
});
