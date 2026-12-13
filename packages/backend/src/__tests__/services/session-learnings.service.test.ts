/**
 * What Harbor learned from one chat's agent sessions (`harbor thread`). The
 * read is keyed on the caller and the session ids together; each learning
 * says whether it is staged, live or dismissed, and where it landed.
 */
import {
  type LearningRevoker,
  learningStatus,
  linkSessionLearnings,
  listSessionLearnings,
  SESSION_LEARNINGS_MAX,
  undoSessionLearning,
} from '@/services/session-learnings.service';
import {
  sessionLearningsLinkBodySchema,
  sessionLearningsQuerySchema,
  sessionLearningUndoParamsSchema,
} from '@/lib/validations/session-learnings.validation';

const at = (minute: number): Date =>
  new Date(`2026-12-10T09:${String(minute).padStart(2, '0')}:00.000Z`);

interface ChunkRow {
  id: string;
  shortId: string | null;
  content: string;
  kind: string | null;
  createdAt: Date;
  sourceSessionId: string;
  agentSessionId: string | null;
  evidence: unknown;
  discardedAt: Date | null;
  recommendationId: string | null;
}

const chunk = (over: Partial<ChunkRow>): ChunkRow => ({
  id: 'c1',
  shortId: 'lrn_0001',
  content: 'Use pnpm, never npm.',
  kind: 'CONVENTION',
  createdAt: at(1),
  sourceSessionId: 's1',
  agentSessionId: null,
  evidence: null,
  discardedAt: null,
  recommendationId: null,
  ...over,
});

interface PreferenceRow {
  id: string;
  content: string;
  createdAt: Date;
  sourceSessionId: string | null;
  agentSessionId?: string | null;
}

function fakeDb(
  chunks: ChunkRow[],
  recommendations: unknown[] = [],
  preferences: PreferenceRow[] = []
) {
  const db = {
    stagedMemoryChunk: { findMany: jest.fn().mockResolvedValue(chunks) },
    recommendation: { findMany: jest.fn().mockResolvedValue(recommendations) },
    personalPreference: { findMany: jest.fn().mockResolvedValue(preferences) },
  };
  return db;
}

type Db = Parameters<typeof listSessionLearnings>[0];
const owner = { workspaceId: 'ws_1', userId: 'u_me' };

describe('listSessionLearnings', () => {
  it('answers an empty list for no session ids, and asks nothing', async () => {
    const db = fakeDb([]);
    await expect(
      listSessionLearnings(db as unknown as Db, owner, [])
    ).resolves.toEqual([]);
    expect(db.stagedMemoryChunk.findMany).not.toHaveBeenCalled();
    expect(db.personalPreference.findMany).not.toHaveBeenCalled();
  });

  it('answers an empty list when the session learned nothing, asking for no review items', async () => {
    const db = fakeDb([]);
    await expect(
      listSessionLearnings(db as unknown as Db, owner, ['s1'])
    ).resolves.toEqual([]);
    expect(db.recommendation.findMany).not.toHaveBeenCalled();
  });

  it("reads only the caller's own captures from these sessions, by either session key", async () => {
    const db = fakeDb([]);
    await listSessionLearnings(db as unknown as Db, owner, ['s1', 's2']);
    const args = db.stagedMemoryChunk.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      workspaceId: 'ws_1',
      userId: 'u_me',
      OR: [
        { sourceSessionId: { in: ['s1', 's2'] } },
        { agentSessionId: { in: ['s1', 's2'] } },
      ],
    });
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
  });

  it('says staged, live and dismissed, with the words and where each landed', async () => {
    const db = fakeDb(
      [
        chunk({
          id: 'c_staged',
          evidence: { statedBy: 'no, use pnpm here, never npm' },
        }),
        chunk({
          id: 'c_pending',
          recommendationId: 'r_pending',
          createdAt: at(2),
        }),
        chunk({ id: 'c_live', recommendationId: 'r_live', createdAt: at(3) }),
        chunk({
          id: 'c_fact',
          kind: 'FACT',
          recommendationId: 'r_fact',
          createdAt: at(4),
        }),
        chunk({
          id: 'c_revoked',
          discardedAt: at(6),
          createdAt: at(5),
        }),
        chunk({
          id: 'c_dismissed',
          recommendationId: 'r_no',
          createdAt: at(6),
        }),
        chunk({
          id: 'c_archived',
          recommendationId: 'r_archived',
          createdAt: at(7),
        }),
        // An MCP capture, joined to the agent's session by the bridge.
        chunk({
          id: 'c_mcp',
          sourceSessionId: 'mcp_x',
          agentSessionId: 's1',
          createdAt: at(8),
        }),
      ],
      [
        { id: 'r_pending', status: 'PENDING', corrections: [], fact: null },
        {
          id: 'r_live',
          status: 'APPROVED',
          corrections: [
            { id: 'cv_old', status: 'ARCHIVED' },
            { id: 'cv_1', status: 'ACTIVE' },
          ],
          fact: null,
        },
        {
          id: 'r_fact',
          status: 'APPROVED',
          corrections: [],
          fact: { id: 'f_1', status: 'ACTIVE' },
        },
        { id: 'r_no', status: 'DISMISSED', corrections: [], fact: null },
        {
          id: 'r_archived',
          status: 'APPROVED',
          corrections: [{ id: 'cv_2', status: 'ARCHIVED' }],
          fact: null,
        },
      ]
    );

    const out = await listSessionLearnings(db as unknown as Db, owner, ['s1']);

    expect(
      out.map((l) => [l.id, l.status, l.rule?.id ?? null, l.sessionId])
    ).toEqual([
      ['c_staged', 'staged', null, 's1'],
      ['c_pending', 'staged', null, 's1'],
      ['c_live', 'live', 'cv_1', 's1'],
      ['c_fact', 'live', 'f_1', 's1'],
      ['c_revoked', 'dismissed', null, 's1'],
      ['c_dismissed', 'dismissed', null, 's1'],
      ['c_archived', 'dismissed', 'cv_2', 's1'],
      ['c_mcp', 'staged', null, 's1'],
    ]);
    expect(out[0]).toEqual({
      id: 'c_staged',
      shortId: 'lrn_0001',
      text: 'Use pnpm, never npm.',
      kind: 'CONVENTION',
      status: 'staged',
      createdAt: '2026-12-10T09:01:00.000Z',
      sessionId: 's1',
      said: 'no, use pnpm here, never npm',
      recommendationId: null,
      rule: null,
    });
    expect(out[3]?.rule).toEqual({ type: 'fact', id: 'f_1' });
    // The review items are read once, scoped to the workspace, deduplicated.
    expect(db.recommendation.findMany).toHaveBeenCalledTimes(1);
    const recArgs = db.recommendation.findMany.mock.calls[0][0];
    expect(recArgs.where.workspaceId).toBe('ws_1');
    expect([...recArgs.where.id.in].sort()).toEqual(
      ['r_archived', 'r_fact', 'r_live', 'r_no', 'r_pending'].sort()
    );
  });
});

describe('listSessionLearnings with preferences', () => {
  it("reads only the caller's own preferences linked to these sessions, by either session key", async () => {
    const db = fakeDb([]);
    await listSessionLearnings(db as unknown as Db, owner, ['s1', 's2']);
    const args = db.personalPreference.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      workspaceId: 'ws_1',
      userId: 'u_me',
      OR: [
        { sourceSessionId: { in: ['s1', 's2'] } },
        { agentSessionId: { in: ['s1', 's2'] } },
      ],
    });
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
  });

  it('lists a preference as a live PREFERENCE, merged with the captures oldest first', async () => {
    const db = fakeDb(
      [
        chunk({ id: 'c_early', createdAt: at(1) }),
        chunk({ id: 'c_late', createdAt: at(5) }),
      ],
      [],
      [
        {
          id: 'pp_1',
          content: 'When listing several items, put each on its own bullet.',
          createdAt: at(3),
          sourceSessionId: 's1',
        },
      ]
    );

    const out = await listSessionLearnings(db as unknown as Db, owner, ['s1']);

    expect(out.map((l) => l.id)).toEqual(['c_early', 'pp_1', 'c_late']);
    expect(out[1]).toEqual({
      id: 'pp_1',
      shortId: null,
      text: 'When listing several items, put each on its own bullet.',
      kind: 'PREFERENCE',
      status: 'live',
      createdAt: '2026-12-10T09:03:00.000Z',
      sessionId: 's1',
      said: null,
      recommendationId: null,
      rule: null,
    });
  });

  it("lists an MCP-saved preference under the agent's own session id", async () => {
    const db = fakeDb(
      [],
      [],
      [
        {
          id: 'pp_mcp',
          content: 'Tabs.',
          createdAt: at(2),
          sourceSessionId: 'mcp_x',
          agentSessionId: 'claude-1',
        },
      ]
    );
    const out = await listSessionLearnings(db as unknown as Db, owner, [
      'claude-1',
    ]);
    expect(out.map((l) => [l.id, l.sessionId])).toEqual([
      ['pp_mcp', 'claude-1'],
    ]);
  });

  it('lists a preference when the session staged nothing', async () => {
    const db = fakeDb(
      [],
      [],
      [
        {
          id: 'pp_1',
          content: 'Tabs.',
          createdAt: at(2),
          sourceSessionId: 's1',
        },
      ]
    );
    const out = await listSessionLearnings(db as unknown as Db, owner, ['s1']);
    expect(out.map((l) => [l.id, l.kind, l.status])).toEqual([
      ['pp_1', 'PREFERENCE', 'live'],
    ]);
    expect(db.recommendation.findMany).not.toHaveBeenCalled();
  });

  it('keeps the oldest when captures and preferences together pass the cap', async () => {
    const chunks = Array.from({ length: SESSION_LEARNINGS_MAX }, (_, i) =>
      chunk({ id: `c${i}`, createdAt: new Date(Date.UTC(2026, 11, 10, 10, i)) })
    );
    const db = fakeDb(
      chunks,
      [],
      [
        {
          id: 'pp_first',
          content: 'Tabs.',
          createdAt: at(0),
          sourceSessionId: 's1',
        },
      ]
    );
    const out = await listSessionLearnings(db as unknown as Db, owner, ['s1']);
    expect(out).toHaveLength(SESSION_LEARNINGS_MAX);
    expect(out[0]?.id).toBe('pp_first');
    expect(out.at(-1)?.id).toBe(`c${SESSION_LEARNINGS_MAX - 2}`);
  });
});

describe('learningStatus', () => {
  const open = { discardedAt: null, recommendationId: 'r1' };

  it('reads a discarded chunk as dismissed whatever its review item says', () => {
    expect(
      learningStatus(
        { discardedAt: at(1), recommendationId: 'r1' },
        {
          status: 'APPROVED',
          conventions: [{ id: 'cv', status: 'ACTIVE' }],
          fact: null,
        }
      ).status
    ).toBe('dismissed');
  });

  it('reads a draft rule as staged, and an approved item with no rule left as dismissed', () => {
    expect(
      learningStatus(open, {
        status: 'APPROVED',
        conventions: [],
        fact: { id: 'f', status: 'DRAFT' },
      }).status
    ).toBe('staged');
    expect(
      learningStatus(open, { status: 'APPROVED', conventions: [], fact: null })
    ).toEqual({ status: 'dismissed', rule: null });
  });

  it('reads a suggested chunk whose item is not found as staged', () => {
    expect(learningStatus(open, undefined)).toEqual({
      status: 'staged',
      rule: null,
    });
  });
});

describe('sessionLearningsQuerySchema', () => {
  it('splits, trims and deduplicates the ids', () => {
    expect(
      sessionLearningsQuerySchema.parse({ sessionIds: ' s1, s2,,s1 ' })
    ).toEqual({ sessionIds: ['s1', 's2'] });
  });

  it('refuses none, too many, and too long', () => {
    expect(sessionLearningsQuerySchema.safeParse({}).success).toBe(false);
    expect(
      sessionLearningsQuerySchema.safeParse({ sessionIds: ' , ' }).success
    ).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, i) => `s${i}`).join(',');
    expect(
      sessionLearningsQuerySchema.safeParse({ sessionIds: eleven }).success
    ).toBe(false);
    expect(
      sessionLearningsQuerySchema.safeParse({ sessionIds: 'x'.repeat(121) })
        .success
    ).toBe(false);
    expect(
      sessionLearningsQuerySchema.safeParse({ sessionIds: ['a', 'b'] }).success
    ).toBe(false);
  });
});

describe('undoSessionLearning', () => {
  const owner = { workspaceId: 'ws_1', userId: 'u_me' };

  function setup(
    row: { id: string; sourceSessionId: string } | null,
    answer: Awaited<ReturnType<LearningRevoker['revokeLearning']>>,
    preferenceForgotten = false
  ): {
    findFirst: jest.Mock;
    revoke: jest.Mock;
    forget: jest.Mock;
    run: () => ReturnType<typeof undoSessionLearning>;
  } {
    const findFirst = jest.fn().mockResolvedValue(row);
    const revoke = jest.fn().mockResolvedValue(answer);
    const forget = jest.fn().mockResolvedValue(preferenceForgotten);
    const db = { stagedMemoryChunk: { findFirst } } as unknown as Parameters<
      typeof undoSessionLearning
    >[0];
    return {
      findFirst,
      revoke,
      forget,
      run: () =>
        undoSessionLearning(
          db,
          { revokeLearning: revoke },
          forget,
          owner,
          'c1'
        ),
    };
  }

  it("looks only among the caller's own rows and revokes as the author, in the row's session", async () => {
    const { findFirst, revoke, run } = setup(
      { id: 'c1', sourceSessionId: 'mcp_9' },
      { ok: true, reversed: true }
    );
    await expect(run()).resolves.toEqual({ ok: true, reversed: true });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c1', workspaceId: 'ws_1', userId: 'u_me' },
      })
    );
    expect(revoke).toHaveBeenCalledWith({
      workspaceId: 'ws_1',
      sessionId: 'mcp_9',
      userId: 'u_me',
      id: 'c1',
      authorUndo: true,
    });
  });

  it("answers not_found for someone else's learning without revoking anything", async () => {
    const { revoke, forget, run } = setup(null, { ok: true });
    await expect(run()).resolves.toEqual({ ok: false, error: 'not_found' });
    expect(revoke).not.toHaveBeenCalled();
    // Looked for among the caller's own preferences too, and none matched.
    expect(forget).toHaveBeenCalledWith(owner, 'c1');
  });

  it("deletes the caller's own preference when the id is no staged capture", async () => {
    const { revoke, forget, run } = setup(null, { ok: true }, true);
    await expect(run()).resolves.toEqual({ ok: true });
    expect(forget).toHaveBeenCalledWith(
      { workspaceId: 'ws_1', userId: 'u_me' },
      'c1'
    );
    expect(revoke).not.toHaveBeenCalled();
  });

  it('never touches a preference when the id is a staged capture', async () => {
    const { forget, run } = setup(
      { id: 'c1', sourceSessionId: 's1' },
      { ok: true }
    );
    await run();
    expect(forget).not.toHaveBeenCalled();
  });

  it("passes on a reviewer's approval as already_promoted, saying who put it live", async () => {
    const { run } = setup(
      { id: 'c1', sourceSessionId: 's1' },
      { ok: false, error: 'already_promoted', autoApproved: false }
    );
    await expect(run()).resolves.toEqual({
      ok: false,
      error: 'already_promoted',
      autoApproved: false,
    });
  });

  it('says a second press found it already undone', async () => {
    const { run } = setup(
      { id: 'c1', sourceSessionId: 's1' },
      { ok: true, alreadyRevoked: true }
    );
    await expect(run()).resolves.toEqual({ ok: true, alreadyRevoked: true });
  });
});

describe('a save named by the id the agent was shown', () => {
  const owner = { workspaceId: 'ws_1', userId: 'u_me' };
  const now = new Date('2026-12-11T12:00:00.000Z');
  const dayAgo = new Date('2026-12-10T12:00:00.000Z');

  function fakeLinkDb(
    rowsByRef: Record<string, { id: string; sourceSessionId: string }[]>
  ) {
    return {
      stagedMemoryChunk: {
        findMany: jest.fn(({ where }: { where: { shortId: string } }) =>
          Promise.resolve(rowsByRef[where.shortId] ?? [])
        ),
        updateMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve({ count: where.id.in.length })
        ),
      },
      personalPreference: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
  }
  type LinkDb = Parameters<typeof linkSessionLearnings>[0];

  it("ties the caller's own recent, untied capture and preference to the chat", async () => {
    const db = fakeLinkDb({
      lrn_002d: [{ id: 'c1', sourceSessionId: 'mcp_9' }],
    });
    await expect(
      linkSessionLearnings(
        db as unknown as LinkDb,
        owner,
        'chat-1',
        ['lrn_002d', 'pref_ab12', 'lrn_002d'],
        now
      )
    ).resolves.toEqual({ linked: 2 });
    expect(db.stagedMemoryChunk.findMany).toHaveBeenCalledTimes(1);
    expect(db.stagedMemoryChunk.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: 'ws_1',
          userId: 'u_me',
          shortId: 'lrn_002d',
          createdAt: { gte: dayAgo },
          agentSessionId: null,
        },
      })
    );
    expect(db.stagedMemoryChunk.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['c1'] },
        workspaceId: 'ws_1',
        userId: 'u_me',
        agentSessionId: null,
      },
      data: { agentSessionId: 'chat-1' },
    });
    expect(db.personalPreference.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['ab12'] },
        workspaceId: 'ws_1',
        userId: 'u_me',
        agentSessionId: null,
      },
      data: { agentSessionId: 'chat-1' },
    });
  });

  it('ties nothing when two of their captures answer to one id, or none does', async () => {
    const db = fakeLinkDb({
      lrn_aaaa: [
        { id: 'c1', sourceSessionId: 'a' },
        { id: 'c2', sourceSessionId: 'b' },
      ],
    });
    await expect(
      linkSessionLearnings(
        db as unknown as LinkDb,
        owner,
        'chat-1',
        ['lrn_aaaa', 'lrn_bbbb', 'not-a-ref'],
        now
      )
    ).resolves.toEqual({ linked: 0 });
    expect(db.stagedMemoryChunk.updateMany).not.toHaveBeenCalled();
    expect(db.personalPreference.updateMany).not.toHaveBeenCalled();
  });

  it('undoes a capture by its lrn_ id, in the session that recorded it', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'c1', sourceSessionId: 'mcp_9' }]);
    const revoke = jest.fn().mockResolvedValue({ ok: true });
    const forget = jest.fn();
    const db = { stagedMemoryChunk: { findMany } } as unknown as Parameters<
      typeof undoSessionLearning
    >[0];
    await expect(
      undoSessionLearning(
        db,
        { revokeLearning: revoke },
        forget,
        owner,
        'lrn_002d',
        now
      )
    ).resolves.toEqual({
      ok: true,
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: 'ws_1',
          userId: 'u_me',
          shortId: 'lrn_002d',
          createdAt: { gte: dayAgo },
        },
      })
    );
    expect(revoke).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c1',
        sessionId: 'mcp_9',
        authorUndo: true,
      })
    );
    expect(forget).not.toHaveBeenCalled();
  });

  it('answers not_found for an lrn_ id two of their captures share, and forgets a preference by its pref_ id', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { id: 'c1', sourceSessionId: 'a' },
      { id: 'c2', sourceSessionId: 'b' },
    ]);
    const revoke = jest.fn();
    const forget = jest.fn().mockResolvedValue(true);
    const db = { stagedMemoryChunk: { findMany } } as unknown as Parameters<
      typeof undoSessionLearning
    >[0];
    await expect(
      undoSessionLearning(
        db,
        { revokeLearning: revoke },
        forget,
        owner,
        'lrn_002d',
        now
      )
    ).resolves.toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(revoke).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    await expect(
      undoSessionLearning(
        db,
        { revokeLearning: revoke },
        forget,
        owner,
        'pref_ab12',
        now
      )
    ).resolves.toEqual({
      ok: true,
    });
    expect(forget).toHaveBeenCalledWith(owner, 'ab12');
  });

  it('takes a saved id in Undo and in a link, and refuses anything else', () => {
    expect(
      sessionLearningUndoParamsSchema.safeParse({
        workspaceId: 'clh3am8ti000008l57xyzabcd',
        learningId: 'lrn_002d',
      }).success
    ).toBe(true);
    expect(
      sessionLearningUndoParamsSchema.safeParse({
        workspaceId: 'clh3am8ti000008l57xyzabcd',
        learningId: 'lrn-002d; drop',
      }).success
    ).toBe(false);
    expect(
      sessionLearningsLinkBodySchema.safeParse({
        sessionId: 'chat-1',
        refs: ['lrn_002d', 'pref_ab12'],
      }).success
    ).toBe(true);
    expect(
      sessionLearningsLinkBodySchema.safeParse({
        sessionId: 'chat-1',
        refs: [],
      }).success
    ).toBe(false);
    expect(
      sessionLearningsLinkBodySchema.safeParse({
        sessionId: ' ',
        refs: ['lrn_002d'],
      }).success
    ).toBe(false);
    expect(
      sessionLearningsLinkBodySchema.safeParse({
        sessionId: 'chat-1',
        refs: ['ka_conv_1'],
      }).success
    ).toBe(false);
  });
});
