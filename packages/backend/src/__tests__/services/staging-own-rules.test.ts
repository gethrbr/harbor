type Row = Record<string, unknown>;

function ilikeContains(value: string, pattern: string): boolean {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      source += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '%') source += '.*';
    else if (ch === '_') source += '.';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(source, 'is').test(value);
}

/** Just enough of Prisma's `where` for the shapes `findOwnRules` sends. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((arm) => matches(row, arm));
    if (key === 'AND') return (cond as Row[]).every((arm) => matches(row, arm));
    const value = row[key];
    if (cond === null) return value === null || value === undefined;
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('contains' in c) {
        return (
          typeof value === 'string' && ilikeContains(value, String(c.contains))
        );
      }
      if ('in' in c) return (c.in as unknown[]).includes(value);
      if ('hasSome' in c) {
        return (
          Array.isArray(value) &&
          value.some((v) => (c.hasSome as unknown[]).includes(v))
        );
      }
      return value !== null && value !== undefined && matches(value as Row, c);
    }
    return value === cond;
  });
}

function table(rows: () => Row[]) {
  return {
    findMany: jest.fn(
      async (args: { where: Row; take?: number; orderBy?: unknown }) => {
        const hit = rows()
          .filter((r) => matches(r, args.where))
          .sort(
            (a, b) =>
              (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime()
          );
        return args.take ? hit.slice(0, args.take) : hit;
      }
    ),
  };
}

let chunks: Row[] = [];
let conventions: Row[] = [];
let memories: Row[] = [];

const fakePrisma = {
  stagedMemoryChunk: table(() => chunks),
  convention: table(() => conventions),
  fact: table(() => memories),
};

jest.mock('@/lib/utils/db', () => ({ prisma: fakePrisma }));
jest.mock('@/services/service-registry', () => ({ serviceRegistry: {} }));
// The Spaces the caller reads: General, not Payments.
jest.mock('@/lib/authz/knowledge-scope', () => ({
  ...jest.requireActual('@/lib/authz/knowledge-scope'),
  visibleSpaceIds: jest.fn(async () => ['proj_general']),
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

const WS = 'ws_1';
const ALICE = 'user_alice';
const BOB = 'user_bob';

function chunk(overrides: Row): Row {
  return {
    id: 'chunk_x',
    workspaceId: WS,
    sourceSessionId: 'sess_old',
    shortId: 'lrn_1',
    kind: 'CONVENTION',
    userId: ALICE,
    recommendationId: null,
    discardedAt: null,
    content: 'Store money as integer cents, never floats.',
    createdAt: new Date('2026-10-20T10:00:00Z'),
    ...overrides,
  };
}

function convention(overrides: Row): Row {
  return {
    id: 'conv_x',
    workspaceId: WS,
    status: 'ACTIVE',
    body: 'Store money as integer cents, never floats.',
    recommendationId: null,
    recommendation: null,
    createdById: 'user_approver',
    authorIdentityId: null,
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    spaceIds: [],
    createdAt: new Date('2026-10-20T10:00:00Z'),
    ...overrides,
  };
}

const service = new StagingService();
const find = (userId: string, by: { id?: string; contentMatch?: string }) =>
  service.findOwnRules({ workspaceId: WS, userId, ...by });

beforeEach(() => {
  jest.clearAllMocks();
  chunks = [];
  conventions = [];
  memories = [];
});

describe("findOwnRules: the caller's own rules, in every session (#38a)", () => {
  it('finds a learning recorded in an earlier session by its lrn id', async () => {
    chunks = [chunk({ id: 'chunk_1' })];

    const found = await find(ALICE, { id: 'lrn_1' });

    expect(found).toEqual([
      { kind: 'capture', chunk: expect.objectContaining({ id: 'chunk_1' }) },
    ]);
  });

  it('finds one by a phrase of it, whatever the case', async () => {
    chunks = [chunk({ id: 'chunk_1' })];

    const found = await find(ALICE, { contentMatch: 'INTEGER CENTS' });

    expect(found.map((m) => m.kind)).toEqual(['capture']);
  });

  it("never returns Bob's capture, even with the same lrn id", async () => {
    // Short ids are unique per session, so Bob can hold `lrn_1` too.
    chunks = [chunk({ id: 'chunk_bob', userId: BOB })];

    expect(await find(ALICE, { id: 'lrn_1' })).toEqual([]);
    expect(await find(ALICE, { contentMatch: 'integer cents' })).toEqual([]);
  });

  it("never returns Bob's live rule", async () => {
    conventions = [
      convention({
        id: 'conv_bob',
        recommendationId: 'rec_bob',
        recommendation: { originatorId: BOB },
      }),
      convention({ id: 'conv_bob_hand', createdById: BOB }),
    ];

    expect(await find(ALICE, { contentMatch: 'integer cents' })).toEqual([]);
    expect(await find(ALICE, { id: 'conv_bob' })).toEqual([]);
  });

  it('returns a live rule through the capture of the caller that became it', async () => {
    // The rule's body was edited after it went live, so only the rule's text
    // matches the phrase; the capture behind it is what the revoke acts on.
    chunks = [
      chunk({
        id: 'chunk_1',
        recommendationId: 'rec_cents',
        content: 'money in cents',
      }),
    ];
    conventions = [
      convention({
        id: 'conv_cents',
        recommendationId: 'rec_cents',
        recommendation: { originatorId: ALICE },
      }),
    ];

    const found = await find(ALICE, { contentMatch: 'never floats' });

    expect(found).toEqual([
      { kind: 'capture', chunk: expect.objectContaining({ id: 'chunk_1' }) },
    ]);
  });

  it('returns a rule written by hand on the Knowledge page as written', async () => {
    conventions = [convention({ id: 'conv_hand', createdById: ALICE })];

    expect(await find(ALICE, { id: 'conv_hand' })).toEqual([
      {
        kind: 'written',
        entityType: 'CONVENTION',
        id: 'conv_hand',
        body: 'Store money as integer cents, never floats.',
      },
    ]);
  });

  it("does not hand a connector author's rule to the integration's owner", async () => {
    memories = [
      {
        id: 'mem_slack',
        workspaceId: WS,
        status: 'ACTIVE',
        content: 'Integer cents is the rule in the ledger.',
        recommendationId: null,
        recommendation: null,
        createdById: ALICE,
        authorIdentityId: 'ident_octocat',
        createdAt: new Date('2026-10-20T10:00:00Z'),
      },
    ];

    expect(await find(ALICE, { contentMatch: 'integer cents' })).toEqual([]);
  });

  // A match is quoted back and may be retired, and one who
  // left Payments wrote rules there a curator may have rewritten since.
  it('never returns their rule in a Space they cannot read', async () => {
    conventions = [
      convention({
        id: 'conv_payments',
        createdById: ALICE,
        scopeLevel: 'PROJECT',
        spaceId: 'proj_payments',
        spaceIds: ['proj_payments'],
      }),
      convention({
        id: 'conv_general',
        createdById: ALICE,
        body: 'Integer cents in General too.',
        scopeLevel: 'PROJECT',
        spaceId: 'proj_general',
        spaceIds: ['proj_general'],
      }),
    ];

    const found = await find(ALICE, { contentMatch: 'integer cents' });

    expect(found).toEqual([
      expect.objectContaining({ kind: 'written', id: 'conv_general' }),
    ]);
  });

  it('counts one rule once, by its newest capture', async () => {
    // Said in two sessions, both pointing at one proposal.
    chunks = [
      chunk({
        id: 'chunk_old',
        sourceSessionId: 'sess_1',
        recommendationId: 'rec_cents',
        createdAt: new Date('2026-10-19T10:00:00Z'),
      }),
      chunk({
        id: 'chunk_new',
        sourceSessionId: 'sess_2',
        recommendationId: 'rec_cents',
      }),
    ];

    const found = await find(ALICE, { contentMatch: 'integer cents' });

    expect(found).toEqual([
      { kind: 'capture', chunk: expect.objectContaining({ id: 'chunk_new' }) },
    ]);
  });

  it('returns every match when there are several, so the caller can pick', async () => {
    chunks = [
      chunk({ id: 'chunk_1', shortId: 'lrn_1' }),
      chunk({
        id: 'chunk_2',
        shortId: 'lrn_2',
        content: 'Integer cents in the ledger too.',
      }),
    ];

    expect(await find(ALICE, { contentMatch: 'integer cents' })).toHaveLength(
      2
    );
  });

  it('skips a revoked capture by text, and still finds it by id', async () => {
    chunks = [chunk({ id: 'chunk_1', discardedAt: new Date() })];

    expect(await find(ALICE, { contentMatch: 'integer cents' })).toEqual([]);
    expect(await find(ALICE, { id: 'lrn_1' })).toHaveLength(1);
  });
});

/**
 * The week-one review of #38a: across every session a phrase reaches every
 * rule the caller ever recorded, so "api" was one silent retirement of
 * whichever old rule happened to say it.
 */
describe('findOwnRules: a phrase must pick a rule out, not merely touch one', () => {
  it('reads nothing for a phrase under 12 characters or 2 words', async () => {
    chunks = [
      chunk({ id: 'chunk_api', content: 'The api returns cents.' }),
      chunk({ id: 'chunk_rec', content: 'Reconciliation runs nightly.' }),
    ];
    conventions = [convention({ id: 'conv_hand', createdById: ALICE })];

    for (const phrase of ['api', 'money cents', 'reconciliation']) {
      expect(await find(ALICE, { contentMatch: phrase })).toEqual([]);
    }
    expect(fakePrisma.stagedMemoryChunk.findMany).not.toHaveBeenCalled();
    expect(fakePrisma.convention.findMany).not.toHaveBeenCalled();
  });

  it('matches % and _ as the characters they are, not as wildcards', async () => {
    chunks = [
      chunk({ id: 'chunk_retry', content: 'Retry budget is 5 per minute.' }),
      chunk({
        id: 'chunk_pct',
        content: 'Keep 100% of the_budget in reserve.',
      }),
    ];

    expect(await find(ALICE, { contentMatch: 'retry % minute' })).toEqual([]);
    expect(await find(ALICE, { contentMatch: 'retry_budget is' })).toEqual([]);
    expect(await find(ALICE, { contentMatch: '100% of the_budget' })).toEqual([
      { kind: 'capture', chunk: expect.objectContaining({ id: 'chunk_pct' }) },
    ]);
  });

  it('six captures of one proposal do not hide a second rule', async () => {
    // Said again in six sessions, all newer than the other rule's capture: a
    // `take` before the dedupe saw only those six and answered "exactly one".
    chunks = [
      ...Array.from({ length: 6 }, (_, i) =>
        chunk({
          id: `chunk_again_${i}`,
          sourceSessionId: `sess_${i}`,
          recommendationId: 'rec_cents',
          createdAt: new Date(`2026-10-2${i}T10:00:00Z`),
        })
      ),
      chunk({
        id: 'chunk_ledger',
        recommendationId: 'rec_ledger',
        content: 'Integer cents in the ledger too.',
        createdAt: new Date('2026-10-01T10:00:00Z'),
      }),
    ];

    const found = await find(ALICE, { contentMatch: 'integer cents' });

    expect(
      found.map((m) => (m.kind === 'capture' ? m.chunk.id : m.id))
    ).toEqual(['chunk_again_5', 'chunk_ledger']);
  });
});
