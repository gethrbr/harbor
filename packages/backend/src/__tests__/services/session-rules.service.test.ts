/**
 * The rules one chat got, each marked broke, ok or unchecked. A fake Prisma
 * stands in for the database: these tests pin what each mark rests on.
 */
import type { PrismaClient } from '@prisma/client';

import {
  listSessionRules,
  looksLike,
  matchedWords,
  ruleOrigins,
} from '@/services/session-rules.service';

const T0 = new Date('2026-12-10T09:00:00.000Z');
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

interface ServedFake {
  id: string;
  atomIds: string[];
  occurredAt: Date;
  surface: string | null;
  blockChars: number | null;
  sessionId?: string | null;
  queryTokens?: string[];
}

interface FakeData {
  live?: ServedFake[];
  archived?: ServedFake[];
  conventions?: Array<{
    id: string;
    body: string;
    alwaysInject?: boolean;
    createdAt?: Date;
    recommendationId?: string | null;
  }>;
  /** Captures that became review items: what `ruleOrigins` reads. */
  origins?: Array<{
    recommendationId: string;
    agentSessionId: string | null;
    sourceSessionId: string;
    createdAt: Date;
  }>;
  guardrails?: Array<{
    id: string;
    conventionId: string;
    matcher: unknown;
    createdAt: Date;
  }>;
  fires?: Array<{
    guardrailId: string;
    mode: string;
    localMode: string | null;
    program: string;
    firedAt: Date;
  }>;
  chunks?: Array<{ content: string; evidence: unknown; createdAt: Date }>;
  citations?: Array<{
    citedAtomIds: string[];
    noiseAtomIds: string[];
    wrongFlags: unknown;
  }>;
}

function fakeDb(data: FakeData) {
  return {
    sessionRetrievalLog: {
      findMany: jest.fn(() => Promise.resolve(data.live ?? [])),
    },
    retrievalQuerySample: {
      findMany: jest.fn(() => Promise.resolve(data.archived ?? [])),
    },
    convention: {
      findMany: jest.fn(() =>
        Promise.resolve(
          (data.conventions ?? []).map((row) => ({
            alwaysInject: false,
            createdAt: at(-60 * 24),
            ...row,
          }))
        )
      ),
    },
    guardrail: {
      findMany: jest.fn(() => Promise.resolve(data.guardrails ?? [])),
    },
    guardrailFire: {
      findMany: jest.fn(() => Promise.resolve(data.fires ?? [])),
    },
    stagedMemoryChunk: {
      findMany: jest.fn((args: { where: Record<string, unknown> }) =>
        Promise.resolve(
          'recommendationId' in args.where
            ? (data.origins ?? [])
            : (data.chunks ?? [])
        )
      ),
    },
    sessionCitation: {
      findMany: jest.fn(() => Promise.resolve(data.citations ?? [])),
    },
  };
}

const asPrisma = (db: ReturnType<typeof fakeDb>): PrismaClient =>
  db as unknown as PrismaClient;

const CALLER = { workspaceId: 'w1', userId: 'u1', readableSpaceIds: ['sp1'] };

const served = (
  id: string,
  atomIds: string[],
  minutes: number,
  over: Partial<ServedFake> = {}
): ServedFake => ({
  id,
  atomIds,
  occurredAt: at(minutes),
  surface: 'claude-code',
  blockChars: 400,
  ...over,
});

describe('looksLike', () => {
  it('needs most of the shorter text and at least three shared words', () => {
    expect(
      looksLike(
        'Never run prisma migrate reset on the dev database',
        'you ran prisma migrate reset again, it wipes the database'
      )
    ).toBe(true);
    expect(looksLike('Use pnpm workspaces', 'use pnpm please')).toBe(false);
    expect(
      looksLike('Never run prisma migrate reset', 'buttons should be grey')
    ).toBe(false);
  });
});

describe('listSessionRules', () => {
  it('asks nothing for no sessions', async () => {
    const db = fakeDb({});
    expect(await listSessionRules(asPrisma(db), CALLER, [])).toEqual({
      rules: [],
      truncated: false,
    });
    expect(db.sessionRetrievalLog.findMany).not.toHaveBeenCalled();
  });

  it("reads only the caller's sessions, live and archived, once per row", async () => {
    const row = served('r1', ['ka_conv_c1'], 0);
    const db = fakeDb({
      live: [row],
      archived: [row],
      conventions: [{ id: 'c1', body: 'Use pnpm' }],
    });
    const result = await listSessionRules(asPrisma(db), CALLER, ['s1']);

    expect(result.rules).toHaveLength(1);
    expect(result.rules[0]?.timesSent).toBe(1);
    const where = (
      db.sessionRetrievalLog.findMany.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where).toMatchObject({
      workspaceId: 'w1',
      sessionId: { in: ['s1'] },
    });
    expect(where.AND).toEqual([
      { OR: [{ userId: 'u1' }, { userId: null }] },
      { OR: [{ spaceId: null }, { spaceId: { in: ['sp1'] } }] },
    ]);
  });

  it('counts conventions only, skips empty serves and Ask, most sent first', async () => {
    const db = fakeDb({
      live: [
        served('r1', ['ka_conv_c1', 'ka_mem_f1'], 0),
        served('r2', ['ka_conv_c2', 'ka_conv_c1'], 10),
        served('r3', ['ka_conv_c2'], 20, { blockChars: 0 }),
        served('r4', ['ka_conv_c2'], 30, { surface: 'web-ask' }),
      ],
      conventions: [
        { id: 'c1', body: 'Use pnpm' },
        { id: 'c2', body: 'Keep commits small' },
      ],
    });
    const { rules } = await listSessionRules(asPrisma(db), CALLER, ['s1']);

    expect(rules.map((rule) => [rule.conventionId, rule.timesSent])).toEqual([
      ['c1', 2],
      ['c2', 1],
    ]);
    expect(rules[0]?.firstSentAt).toBe(at(0).toISOString());
  });

  it('marks a rule with no check as unchecked, never ok', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1'], 0)],
      conventions: [{ id: 'c1', body: 'Write tests first' }],
      citations: [
        { citedAtomIds: ['ka_conv_c1'], noiseAtomIds: [], wrongFlags: null },
      ],
    });
    const [rule] = (await listSessionRules(asPrisma(db), CALLER, ['s1'])).rules;

    // The agent saying it applied the rule is reported, never the mark.
    expect(rule).toMatchObject({
      status: 'unchecked',
      checkedBy: null,
      agentSaid: 'applied',
      guardKeys: [],
    });
    expect(db.guardrailFire.findMany).not.toHaveBeenCalled();
  });

  it('marks ok when a guardrail made from the rule watched the chat and never fired', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1'], 0)],
      conventions: [{ id: 'c1', body: 'Never force push' }],
      guardrails: [
        {
          id: 'g1',
          conventionId: 'c1',
          matcher: { id: 'git-force-push', program: 'git' },
          createdAt: at(-10),
        },
      ],
    });
    const [rule] = (await listSessionRules(asPrisma(db), CALLER, ['s1'])).rules;

    expect(rule).toMatchObject({ status: 'ok', checkedBy: 'guard' });
    expect(rule?.guardKeys).toEqual(['g1', 'git-force-push']);
  });

  it('leaves a guardrail made after the chat out of the check', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1'], 0)],
      conventions: [{ id: 'c1', body: 'Never force push' }],
      guardrails: [
        { id: 'g1', conventionId: 'c1', matcher: {}, createdAt: at(60) },
      ],
    });
    const [rule] = (await listSessionRules(asPrisma(db), CALLER, ['s1'])).rules;
    expect(rule?.status).toBe('unchecked');
  });

  it('marks broke on a guard fire in the chat, by the mode on the machine', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1'], 0)],
      conventions: [{ id: 'c1', body: 'Never force push' }],
      guardrails: [
        { id: 'g1', conventionId: 'c1', matcher: {}, createdAt: at(-10) },
      ],
      fires: [
        {
          guardrailId: 'g1',
          mode: 'BLOCK',
          localMode: 'HOLD',
          program: 'git',
          firedAt: at(5),
        },
      ],
    });
    const [rule] = (await listSessionRules(asPrisma(db), CALLER, ['s1'])).rules;

    expect(rule?.status).toBe('broke');
    expect(rule?.signals).toEqual([
      { kind: 'guard', at: at(5).toISOString(), mode: 'HOLD', program: 'git' },
    ]);
    const where = (
      db.guardrailFire.findMany.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where).toMatchObject({
      sessionId: { in: ['s1'] },
      guardrailId: { in: ['g1'] },
      exceptionReason: null,
      via: { not: 'leak' },
    });
  });

  it('marks broke on a later correction that names the rule or reads like it', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1', 'ka_conv_c2', 'ka_conv_c3'], 0)],
      conventions: [
        {
          id: 'c1',
          body: 'Never run prisma migrate reset on the dev database',
        },
        { id: 'c2', body: 'Buttons use the grey surface colour' },
        { id: 'c3', body: 'Answer in one short paragraph' },
      ],
      chunks: [
        {
          content: 'Do not run prisma migrate reset, it wipes the database',
          evidence: null,
          createdAt: at(30),
        },
        {
          content: 'Wrong colour again',
          evidence: { atomIds: ['ka_conv_c2'] },
          createdAt: at(40),
        },
      ],
    });
    const { rules } = await listSessionRules(asPrisma(db), CALLER, ['s1']);
    const byId = new Map(rules.map((rule) => [rule.conventionId, rule]));

    expect(byId.get('c1')?.status).toBe('broke');
    expect(byId.get('c1')?.signals[0]).toMatchObject({
      kind: 'correction',
      named: false,
    });
    expect(byId.get('c2')?.signals[0]).toMatchObject({
      kind: 'correction',
      named: true,
      text: 'Wrong colour again',
    });
    expect(byId.get('c3')?.status).toBe('unchecked');
  });

  it('never counts the correction that made the rule, or one before it was sent', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1'], 60)],
      conventions: [
        {
          id: 'c1',
          body: 'Never run prisma migrate reset on the dev database',
          // Made from the capture below, after it was written.
          createdAt: at(31),
        },
      ],
      chunks: [
        {
          content: 'Never run prisma migrate reset on the dev database',
          evidence: null,
          createdAt: at(30),
        },
      ],
    });
    const [rule] = (await listSessionRules(asPrisma(db), CALLER, ['s1'])).rules;
    expect(rule?.status).toBe('unchecked');
  });

  it('reads the agent saying a rule did not apply or is out of date', async () => {
    const db = fakeDb({
      live: [served('r1', ['ka_conv_c1', 'ka_conv_c2'], 0)],
      conventions: [
        { id: 'c1', body: 'One' },
        { id: 'c2', body: 'Two' },
      ],
      citations: [
        {
          citedAtomIds: [],
          noiseAtomIds: ['ka_conv_c1'],
          wrongFlags: [{ atomId: 'ka_conv_c2', reason: 'renamed' }],
        },
      ],
    });
    const { rules } = await listSessionRules(asPrisma(db), CALLER, ['s1']);
    expect(rules.map((rule) => rule.agentSaid)).toEqual([
      'not-relevant',
      'out-of-date',
    ]);
  });
});

describe('why a rule was sent and where it was learned', () => {
  it('names the words of the ask a rule shares, at most three, in order', () => {
    expect(
      matchedWords('Never edit an applied prisma migration', [
        'fix',
        'migration',
        'prisma',
        'migration',
      ])
    ).toEqual(['migration', 'prisma']);
    expect(matchedWords('Use pnpm', ['buttons'])).toEqual([]);
    // A number or a two-letter scrap the rule happens to carry is no reason.
    expect(
      matchedWords('Since 2026-12-14, see docs/SWAY.md for Sway', [
        '2026',
        '12',
        'md',
        'sway',
      ])
    ).toEqual(['sway']);
  });

  it('says which sessions got each rule and the words its first serve matched', async () => {
    const db = fakeDb({
      live: [
        served('r1', ['ka_conv_c1', 'ka_conv_c2'], 0, {
          sessionId: 's1',
          queryTokens: ['migration', 'table'],
        }),
        served('r2', ['ka_conv_c1'], 5, {
          sessionId: 's2',
          queryTokens: ['button'],
        }),
      ],
      conventions: [
        { id: 'c1', body: 'Never edit an applied migration' },
        { id: 'c2', body: 'Answer in one line', alwaysInject: true },
      ],
    });
    const { rules } = await listSessionRules(asPrisma(db), CALLER, [
      's1',
      's2',
    ]);
    const c1 = rules.find((rule) => rule.conventionId === 'c1');
    const c2 = rules.find((rule) => rule.conventionId === 'c2');
    expect(c1?.sessions).toEqual(['s1', 's2']);
    expect(c1?.matched).toEqual(['migration']);
    expect(c2?.sessions).toEqual(['s1']);
    // Always on: sent for being on, not for its words.
    expect(c2?.matched).toEqual([]);
    expect(c1?.learnedIn).toBeNull();
  });

  it('gives each session its own first-sent time, so a switched chat lists the rule at both sends', async () => {
    const db = fakeDb({
      live: [
        served('r1', ['ka_conv_c1'], 0, { sessionId: 's1' }),
        served('r2', ['ka_conv_c1'], 3, { sessionId: 's1' }),
        served('r3', ['ka_conv_c1'], 9, { sessionId: 's2' }),
        served('r4', ['ka_conv_c1'], 5, { sessionId: 's2' }),
      ],
      conventions: [{ id: 'c1', body: 'Never edit an applied migration' }],
    });
    const [rule] = (await listSessionRules(asPrisma(db), CALLER, ['s1', 's2']))
      .rules;

    expect(rule?.firstSentAt).toBe(at(0).toISOString());
    expect(rule?.firstSentAtBySession).toEqual({
      s1: at(0).toISOString(),
      s2: at(5).toISOString(),
    });
  });

  it('carries the chat a rule was learned in, the agent session first', async () => {
    const db = fakeDb({
      live: [
        served('r1', ['ka_conv_c1', 'ka_conv_c2'], 0, { sessionId: 's9' }),
      ],
      conventions: [
        {
          id: 'c1',
          body: 'Never edit an applied migration',
          recommendationId: 'rec1',
        },
        { id: 'c2', body: 'Use pnpm', recommendationId: null },
      ],
      origins: [
        {
          recommendationId: 'rec1',
          agentSessionId: 'claude-session',
          sourceSessionId: 'mcp-key',
          createdAt: at(-60),
        },
      ],
    });
    const { rules } = await listSessionRules(asPrisma(db), CALLER, ['s9']);
    expect(rules.find((r) => r.conventionId === 'c1')?.learnedIn).toEqual({
      sessionId: 'claude-session',
      at: at(-60).toISOString(),
    });
    expect(rules.find((r) => r.conventionId === 'c2')?.learnedIn).toBeNull();
    const where = (
      db.stagedMemoryChunk.findMany.mock.calls.find(
        (call) => 'recommendationId' in (call[0] as { where: object }).where
      )?.[0] as { where: Record<string, unknown> }
    ).where;
    // Only the caller's own captures name an origin.
    expect(where.userId).toBe('u1');
  });

  it('ruleOrigins reads the rules itself, falls back to the MCP key, keeps the first capture', async () => {
    const db = fakeDb({
      conventions: [{ id: 'c1', body: 'x', recommendationId: 'rec1' }],
      origins: [
        {
          recommendationId: 'rec1',
          agentSessionId: null,
          sourceSessionId: 'mcp-key',
          createdAt: at(-30),
        },
        {
          recommendationId: 'rec1',
          agentSessionId: 'later',
          sourceSessionId: 'other',
          createdAt: at(-10),
        },
      ],
    });
    const origins = await ruleOrigins(asPrisma(db), CALLER, ['c1']);
    expect(origins.get('c1')).toEqual({
      sessionId: 'mcp-key',
      at: at(-30).toISOString(),
    });
    expect(await ruleOrigins(asPrisma(db), CALLER, [])).toEqual(new Map());
  });
});
