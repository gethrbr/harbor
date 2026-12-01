jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const counter = jest.fn();
jest.mock('@/lib/utils/metrics.util', () => ({
  counter: (...args: unknown[]) => counter(...args),
  gauge: jest.fn(),
  histogram: jest.fn(),
}));

import { Prisma } from '@prisma/client';

import {
  buildOrdinalIndex,
  citationPromptHashArm,
  citationPromptShown,
  citationPromptShownAt,
  foldCitationsBySession,
  parseCitedOrdinals,
  parseMcpServedCitations,
  parseWrongFlags,
  recordSessionCitation,
  resolveCitedOrdinals,
  CITATION_PROMPT_FORCED_AT,
  MAX_CITED_ORDINALS,
  MAX_MCP_SERVED_KEYS,
  MAX_WRONG_FLAGS,
  MAX_WRONG_REASON_CHARS,
} from '@/services/session-citation.service';

const WS = 'ws_1';
const SESSION = 'sess_1';

interface CitationRow {
  workspaceId: string;
  userId: string | null;
  spaceId: string | null;
  sessionId: string;
  servedAtomIds: string[];
  citedAtomIds: string[];
  citedRawCount: number;
  droppedCount: number;
  noiseAtomIds: string[];
  wrongFlags: unknown;
  surface: string;
  promptShown: boolean;
}

function makeFakePrisma(
  served: Array<{ atomIds: string[]; ordinals: number[] }> = [],
  opts: { createThrows?: boolean } = {}
) {
  const citations: Array<CitationRow & { id: string; occurredAt: Date }> = [];
  const deleteMany = jest.fn(async () => ({ count: 0 }));
  /** Every raw statement a transaction ran, as its SQL text and values. */
  const rawStatements: Array<{ sql: string; values: unknown[] }> = [];
  const sessionCitation = {
    create: jest.fn(async ({ data }: { data: CitationRow }) => {
      if (opts.createThrows) throw new Error('db down');
      const row = {
        ...data,
        id: `sc_${citations.length + 1}`,
        occurredAt: new Date(),
      };
      citations.push(row);
      return row;
    }),
    findFirst: jest.fn(
      async ({
        where,
      }: {
        where: { workspaceId: string; sessionId: string; surface: string };
      }) =>
        [...citations]
          .reverse()
          .find(
            (row) =>
              row.workspaceId === where.workspaceId &&
              row.sessionId === where.sessionId &&
              row.surface === where.surface
          ) ?? null
    ),
    update: jest.fn(
      async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<CitationRow> & { occurredAt?: Date };
      }) => {
        const row = citations.find((c) => c.id === where.id);
        if (!row) throw new Error(`no row ${where.id}`);
        Object.assign(row, data);
        return row;
      }
    ),
  };
  const tx = {
    sessionCitation,
    $executeRaw: jest.fn(
      async (sql: TemplateStringsArray, ...values: unknown[]) => {
        rawStatements.push({ sql: sql.join('?'), values });
        return 0;
      }
    ),
  };
  const prisma = {
    sessionRetrievalLog: {
      findMany: jest.fn(async () => served),
      deleteMany,
    },
    sessionCitation,
    $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
      fn(tx)
    ),
  } as unknown as Parameters<typeof recordSessionCitation>[0];
  return { prisma, citations, deleteMany, rawStatements };
}

/** Counter names emitted with the given `reason` label. */
function droppedReasons(): string[] {
  return counter.mock.calls
    .filter((c) => c[0] === 'kg.citation.dropped')
    .map((c) => (c[1] as { reason?: string } | undefined)?.reason ?? '');
}

beforeEach(() => {
  counter.mockClear();
  delete process.env.KG_SESSION_CAPTURE_ENABLED;
  delete process.env.KG_CITATION_PROMPT;
});

describe('buildOrdinalIndex', () => {
  it('pairs each ordinal with its atom across multiple served-set rows', () => {
    const index = buildOrdinalIndex([
      { atomIds: ['ka_a', 'ka_b'], ordinals: [1, 2] },
      { atomIds: ['ka_c'], ordinals: [3] },
    ]);

    expect(index.byOrdinal.get(1)).toBe('ka_a');
    expect(index.byOrdinal.get(3)).toBe('ka_c');
    expect([...index.servedAtomIds].sort()).toEqual(['ka_a', 'ka_b', 'ka_c']);
  });

  it('skips a length-mismatched row WHOLE rather than pairing by index', () => {
    const index = buildOrdinalIndex([
      { atomIds: ['ka_a', 'ka_b'], ordinals: [1] },
    ]);

    expect(index.byOrdinal.size).toBe(0);
    expect([...index.servedAtomIds].sort()).toEqual(['ka_a', 'ka_b']);
  });

  it('treats the unnumbered sentinel (0) as no handle at all', () => {
    const index = buildOrdinalIndex([
      { atomIds: ['ka_a', 'ka_b'], ordinals: [0, 2] },
    ]);

    expect(index.byOrdinal.get(0)).toBeUndefined();
    expect(index.byOrdinal.get(2)).toBe('ka_b');
  });

  it('drops an ordinal that two different atoms wore: never guesses', () => {
    const index = buildOrdinalIndex([
      { atomIds: ['ka_a'], ordinals: [7] },
      { atomIds: ['ka_b'], ordinals: [7] },
    ]);

    expect(index.ambiguous.has(7)).toBe(true);
    expect(index.byOrdinal.has(7)).toBe(false);
  });

  it('an atom re-served on the same number is NOT ambiguous', () => {
    // The stability rule of numbering: a long chat re-serves the same
    // convention and it keeps its number. That must read as one atom, not a
    // collision.
    const index = buildOrdinalIndex([
      { atomIds: ['ka_a'], ordinals: [4] },
      { atomIds: ['ka_a', 'ka_b'], ordinals: [4, 5] },
    ]);

    expect(index.ambiguous.size).toBe(0);
    expect(index.byOrdinal.get(4)).toBe('ka_a');
  });
});

describe('resolveCitedOrdinals', () => {
  const index = buildOrdinalIndex([
    { atomIds: ['ka_a', 'ka_b', 'ka_c'], ordinals: [1, 2, 3] },
    { atomIds: ['ka_x'], ordinals: [9] },
    { atomIds: ['ka_y'], ordinals: [9] }, // → 9 is ambiguous
  ]);

  it('resolves cited numbers to their atoms, in citation order', () => {
    const out = resolveCitedOrdinals([3, 1], index);
    expect(out.citedAtomIds).toEqual(['ka_c', 'ka_a']);
    expect(out.droppedCount).toBe(0);
  });

  it('drops an ordinal this session never issued (nothing to forge)', () => {
    const out = resolveCitedOrdinals([1, 42], index);
    expect(out.citedAtomIds).toEqual(['ka_a']);
    expect(out.rawCount).toBe(2);
    expect(out.droppedCount).toBe(1);
    expect(out.drops.unknown_ordinal).toBe(1);
  });

  it('drops an ambiguous ordinal rather than picking a side', () => {
    const out = resolveCitedOrdinals([9], index);
    expect(out.citedAtomIds).toEqual([]);
    expect(out.drops.ambiguous).toBe(1);
  });

  it('drops non-positive / non-integer ordinals as out of range', () => {
    const out = resolveCitedOrdinals([0, -1, 1.5, Number.NaN], index);
    expect(out.citedAtomIds).toEqual([]);
    expect(out.drops.out_of_range).toBe(4);
  });

  it('counts a repeat citation once: `|cited|` must stay a set size', () => {
    // The precision proxy is |cited|/|served|; a model that says "#1 #1 #1"
    // would otherwise read as three times the attention it actually gave.
    const out = resolveCitedOrdinals([1, 1, 1], index);
    expect(out.citedAtomIds).toEqual(['ka_a']);
    expect(out.drops.duplicate).toBe(2);
  });

  it('cited is always a SUBSET of served', () => {
    const out = resolveCitedOrdinals([1, 2, 3, 42, 9], index);
    for (const id of out.citedAtomIds) {
      expect(index.servedAtomIds).toContain(id);
    }
  });
});

describe('parseCitedOrdinals', () => {
  it('returns null for absent: "no citation" is not "an empty citation"', () => {
    expect(parseCitedOrdinals(undefined)).toBeNull();
    expect(parseCitedOrdinals(null)).toBeNull();
    expect(parseCitedOrdinals('3,7')).toBeNull();
  });

  it('returns [] for an explicit empty array (a real datapoint: cited nothing)', () => {
    expect(parseCitedOrdinals([])).toEqual([]);
  });

  it('bounds the array so one request cannot flood the resolver', () => {
    const flood = Array.from({ length: 5000 }, (_, i) => i + 1);
    expect(parseCitedOrdinals(flood)).toHaveLength(MAX_CITED_ORDINALS);
  });

  it('maps non-numbers to NaN so resolution drops+counts them', () => {
    expect(parseCitedOrdinals([1, 'x', {}])).toEqual([
      1,
      Number.NaN,
      Number.NaN,
    ]);
  });
});

// The tool-served numbers a hook report
// carries, each under the MCP session key its block printed.
describe('parseMcpServedCitations', () => {
  it('returns null for absent or non-array: no field is not an empty field', () => {
    expect(parseMcpServedCitations(undefined)).toBeNull();
    expect(parseMcpServedCitations(null)).toBeNull();
    expect(
      parseMcpServedCitations({ sessionKey: 'mcp-1', ordinals: [1] })
    ).toBeNull();
    expect(parseMcpServedCitations('mcp-1')).toBeNull();
  });

  it('keeps a well-formed entry, its ordinals parsed exactly like the hook’s own', () => {
    // Same normaliser, so resolution drops+counts a non-number the same way.
    expect(
      parseMcpServedCitations([
        { sessionKey: 'mcp-sess-1', ordinals: [2, 'x', 5] },
      ])
    ).toEqual([{ sessionKey: 'mcp-sess-1', ordinals: [2, Number.NaN, 5] }]);
  });

  it('drops an entry whose key could not be a session key: never truncates it', () => {
    expect(
      parseMcpServedCitations([
        { sessionKey: "mcp' OR 1=1", ordinals: [1] },
        { sessionKey: 'a'.repeat(129), ordinals: [1] },
        { sessionKey: '', ordinals: [1] },
        { sessionKey: 7, ordinals: [1] },
        'junk',
        null,
      ])
    ).toEqual([]);
  });

  it('drops an entry with no ordinals: the field is a list to file, not a rate', () => {
    expect(
      parseMcpServedCitations([
        { sessionKey: 'mcp-1', ordinals: [] },
        { sessionKey: 'mcp-2' },
        { sessionKey: 'mcp-3', ordinals: '1,2' },
      ])
    ).toEqual([]);
  });

  it('caps the keys one report can name', () => {
    const flood = Array.from({ length: 50 }, (_, i) => ({
      sessionKey: `mcp-${i}`,
      ordinals: [1],
    }));
    expect(parseMcpServedCitations(flood)).toHaveLength(MAX_MCP_SERVED_KEYS);
  });
});

describe('citationPromptShown (A/B bucket)', () => {
  it('is deterministic for a session id: recomputable at report time', () => {
    const first = citationPromptShown('sess_abc');
    expect(citationPromptShown('sess_abc')).toBe(first);
    expect(citationPromptShown('sess_abc')).toBe(first);
  });

  it('splits sessions across both arms', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `sess_${i}`);
    const shown = ids.filter((id) => citationPromptShown(id)).length;
    expect(shown).toBeGreaterThan(50);
    expect(shown).toBeLessThan(150);
  });

  it('env forces a single arm, and no session is always control', () => {
    process.env.KG_CITATION_PROMPT = 'off';
    expect(citationPromptShown('sess_abc')).toBe(false);
    process.env.KG_CITATION_PROMPT = 'on';
    expect(citationPromptShown('sess_abc')).toBe(true);
    delete process.env.KG_CITATION_PROMPT;
    expect(citationPromptShown(null)).toBe(false);
  });
});

describe('citationPromptShownAt (the arm a PAST row was served under)', () => {
  /** A session id the 50/50 hash puts in the control arm. */
  const control = Array.from({ length: 400 }, (_, i) => `sess_${i}`).find(
    (id) => !citationPromptHashArm(id)
  ) as string;
  const before = new Date(CITATION_PROMPT_FORCED_AT.getTime() - 86_400_000);
  const after = new Date(CITATION_PROMPT_FORCED_AT.getTime() + 86_400_000);

  it('has a control-arm session to test with', () => {
    expect(typeof control).toBe('string');
  });

  it('does NOT retroactively call a pre-flip control row "asked"', () => {
    // The whole point. `KG_CITATION_PROMPT=on` describes what prod does from the
    // flip onward; a row served weeks earlier was served under the hash, and
    // reading it through today's env is how a denominator collected under one
    // regime gets divided under another.
    process.env.KG_CITATION_PROMPT = 'on';
    expect(citationPromptShown(control)).toBe(true);
    expect(citationPromptShownAt(control, before)).toBe(false);
  });

  it('reads post-flip rows through the env, so turning it off tells the truth', () => {
    process.env.KG_CITATION_PROMPT = 'on';
    expect(citationPromptShownAt(control, after)).toBe(true);
    process.env.KG_CITATION_PROMPT = 'off';
    expect(citationPromptShownAt(control, after)).toBe(false);
  });

  it('falls back to the frozen hash on both sides when the flag is absent', () => {
    delete process.env.KG_CITATION_PROMPT;
    for (const id of ['sess_a', 'sess_b', 'sess_c', 'sess_d']) {
      expect(citationPromptShownAt(id, before)).toBe(citationPromptHashArm(id));
      expect(citationPromptShownAt(id, after)).toBe(citationPromptHashArm(id));
    }
  });

  it('citationPromptHashArm ignores the env: it is the frozen arm, not the live one', () => {
    const first = citationPromptHashArm('sess_abc');
    process.env.KG_CITATION_PROMPT = 'on';
    expect(citationPromptHashArm('sess_abc')).toBe(first);
    process.env.KG_CITATION_PROMPT = 'off';
    expect(citationPromptHashArm('sess_abc')).toBe(first);
    expect(citationPromptHashArm(null)).toBe(false);
  });
});

describe('foldCitationsBySession', () => {
  it('folds a session to one row with the union of what it cited', () => {
    expect(
      foldCitationsBySession([
        { sessionId: 's1', citedAtomIds: ['a1'] },
        { sessionId: 's2', citedAtomIds: ['a1'] },
        { sessionId: 's1', citedAtomIds: ['a1', 'a2'] },
        { sessionId: 's1', citedAtomIds: ['a3'] },
      ])
    ).toEqual([
      { sessionId: 's1', citedAtomIds: ['a1', 'a2', 'a3'] },
      { sessionId: 's2', citedAtomIds: ['a1'] },
    ]);
  });

  it('keeps a session that cited nothing, as an empty row', () => {
    // A report with no citations is still a session that reported.
    expect(
      foldCitationsBySession([{ sessionId: 's1', citedAtomIds: [] }])
    ).toEqual([{ sessionId: 's1', citedAtomIds: [] }]);
  });
});

describe('recordSessionCitation', () => {
  it('persists served vs cited with the raw/dropped counts', async () => {
    const { prisma, citations } = makeFakePrisma([
      { atomIds: ['ka_a', 'ka_b'], ordinals: [1, 2] },
    ]);

    const resolved = await recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      spaceId: 'proj_X',
      sessionId: SESSION,
      surface: 'MCP_TOOL',
      citedOrdinals: [2, 99],
    });

    expect(resolved?.citedAtomIds).toEqual(['ka_b']);
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({
      workspaceId: WS,
      userId: 'user_A',
      spaceId: 'proj_X',
      sessionId: SESSION,
      citedAtomIds: ['ka_b'],
      citedRawCount: 2,
      droppedCount: 1,
      surface: 'MCP_TOOL',
    });
    expect(citations[0]!.servedAtomIds.sort()).toEqual(['ka_a', 'ka_b']);
  });

  it('NEVER drains: the close path still needs the served-set to reinforce', async () => {
    const { prisma, deleteMany } = makeFakePrisma([
      { atomIds: ['ka_a'], ordinals: [1] },
    ]);

    await recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      sessionId: SESSION,
      surface: 'MCP_TOOL',
      citedOrdinals: [1],
    });

    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('resolves against the CALLER-supplied rows on the drain path', async () => {
    // The report handler already deleted the rows, so a re-query would find
    // nothing. Passing `rows` is the only way the numbering survives the drain.
    const { prisma, citations } = makeFakePrisma([]); // DB has nothing left

    await recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      sessionId: SESSION,
      surface: 'HOOK_SCRAPE',
      citedOrdinals: [1],
      rows: [{ atomIds: ['ka_drained'], ordinals: [1] }],
    });

    expect(prisma.sessionRetrievalLog.findMany).not.toHaveBeenCalled();
    expect(citations[0]!.citedAtomIds).toEqual(['ka_drained']);
  });

  it('records a zero-citation report: the denominator needs its zeroes', async () => {
    // A session that served atoms and cited none is the datapoint the
    // citation RATE is made of. Skipping it would bias the rate upward.
    const { prisma, citations } = makeFakePrisma([
      { atomIds: ['ka_a'], ordinals: [1] },
    ]);

    await recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      sessionId: SESSION,
      surface: 'HOOK_SCRAPE',
      citedOrdinals: [],
    });

    expect(citations).toHaveLength(1);
    expect(citations[0]!.citedAtomIds).toEqual([]);
    expect(citations[0]!.servedAtomIds).toEqual(['ka_a']);
  });

  it('writes nothing when the session served nothing: no denominator', async () => {
    const { prisma, citations } = makeFakePrisma([]);

    const out = await recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      sessionId: SESSION,
      surface: 'MCP_TOOL',
      citedOrdinals: [1, 2],
    });

    expect(out).toBeNull();
    expect(citations).toHaveLength(0);
    expect(droppedReasons()).toContain('no_served_set');
  });

  it('a write failure is counted, not swallowed into silence', async () => {
    const { prisma } = makeFakePrisma([{ atomIds: ['ka_a'], ordinals: [1] }], {
      createThrows: true,
    });

    await expect(
      recordSessionCitation(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        surface: 'MCP_TOOL',
        citedOrdinals: [1],
      })
    ).resolves.toBeNull();

    expect(droppedReasons()).toContain('write_failed');
  });

  describe('a HOOK_SCRAPE session keeps one row', () => {
    const SERVED = [{ atomIds: ['ka_a', 'ka_b', 'ka_c'], ordinals: [1, 2, 3] }];
    const report = (
      prisma: Parameters<typeof recordSessionCitation>[0],
      citedOrdinals: number[]
    ) =>
      recordSessionCitation(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        surface: 'HOOK_SCRAPE',
        citedOrdinals,
      });

    it('merges a later report into the first: one row, the union cited', async () => {
      const { prisma, citations } = makeFakePrisma(SERVED);

      await report(prisma, [1]);
      const firstAt = citations[0]!.occurredAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await report(prisma, [1, 2, 99]);

      expect(citations).toHaveLength(1);
      expect(citations[0]!.citedAtomIds).toEqual(['ka_a', 'ka_b']);
      expect(citations[0]!.citedRawCount).toBe(3);
      expect(citations[0]!.droppedCount).toBe(1);
      expect(citations[0]!.occurredAt.getTime()).toBeGreaterThan(
        firstAt.getTime()
      );
    });

    it('never loses a citation an earlier report carried', async () => {
      const { prisma, citations } = makeFakePrisma(SERVED);

      await report(prisma, [3]);
      await report(prisma, []);

      expect(citations).toHaveLength(1);
      expect(citations[0]!.citedAtomIds).toEqual(['ka_c']);
    });

    it('takes the per-session lock inside the transaction, before it reads', async () => {
      const { prisma, rawStatements } = makeFakePrisma(SERVED);

      await report(prisma, [1]);

      expect(rawStatements).toHaveLength(1);
      expect(rawStatements[0]!.sql).toContain(
        'pg_advisory_xact_lock(hashtext('
      );
      expect(rawStatements[0]!.values).toEqual([
        `session-citation:${WS}:${SESSION}:HOOK_SCRAPE`,
      ]);
    });

    it('keeps a different session, and a different surface, on rows of their own', async () => {
      const { prisma, citations } = makeFakePrisma(SERVED);

      await report(prisma, [1]);
      await recordSessionCitation(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: 'sess_2',
        surface: 'HOOK_SCRAPE',
        citedOrdinals: [1],
      });
      await recordSessionCitation(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        surface: 'MCP_TOOL',
        citedOrdinals: [2],
      });

      expect(citations.map((c) => `${c.sessionId}/${c.surface}`)).toEqual([
        `${SESSION}/HOOK_SCRAPE`,
        'sess_2/HOOK_SCRAPE',
        `${SESSION}/MCP_TOOL`,
      ]);
    });
  });

  it('an MCP_TOOL session keeps a row per call: each call names only its own', async () => {
    const { prisma, citations } = makeFakePrisma([
      { atomIds: ['ka_a', 'ka_b'], ordinals: [1, 2] },
    ]);

    for (const cited of [[1], [2]]) {
      await recordSessionCitation(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        surface: 'MCP_TOOL',
        citedOrdinals: cited,
      });
    }

    expect(citations.map((c) => c.citedAtomIds)).toEqual([['ka_a'], ['ka_b']]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stamps the A/B arm from the session id, not from a stored field', async () => {
    const { prisma, citations } = makeFakePrisma([
      { atomIds: ['ka_a'], ordinals: [1] },
    ]);
    process.env.KG_CITATION_PROMPT = 'on';

    await recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      sessionId: SESSION,
      surface: 'MCP_TOOL',
      citedOrdinals: [1],
    });

    expect(citations[0]!.promptShown).toBe(true);
  });

  it('no-ops when session capture is off: ordinals ride its rows', async () => {
    const { prisma, citations } = makeFakePrisma([
      { atomIds: ['ka_a'], ordinals: [1] },
    ]);
    process.env.KG_SESSION_CAPTURE_ENABLED = 'false';

    expect(
      await recordSessionCitation(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        surface: 'MCP_TOOL',
        citedOrdinals: [1],
      })
    ).toBeNull();
    expect(citations).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The agent's `noise:` and `wrong:` answers ride the same
// report as its citation and resolve the same way, against the server's own
// served set. Week 1 stores them; nothing acts on them yet.
// ─────────────────────────────────────────────────────────────────────────────
describe('parseWrongFlags', () => {
  it('returns null for absent or non-array: no field is not an empty field', () => {
    expect(parseWrongFlags(undefined)).toBeNull();
    expect(parseWrongFlags(null)).toBeNull();
    expect(parseWrongFlags({ ordinal: 1 })).toBeNull();
  });

  it('keeps a positive ordinal, with `` for a missing reason', () => {
    expect(
      parseWrongFlags([
        { ordinal: 5, reason: 'moved' },
        { ordinal: 6 },
        { ordinal: 0, reason: 'x' },
        { ordinal: 2.5, reason: 'x' },
        { ordinal: '7', reason: 'x' },
        'junk',
      ])
    ).toEqual([
      { ordinal: 5, reason: 'moved' },
      { ordinal: 6, reason: '' },
    ]);
  });

  it('caps the entries one report can carry', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ ordinal: i + 1 }));
    expect(parseWrongFlags(many)).toHaveLength(MAX_WRONG_FLAGS);
  });
});

describe("recordSessionCitation: the agent's noise and wrong answers", () => {
  const SERVED = [{ atomIds: ['ka_a', 'ka_b', 'ka_c'], ordinals: [1, 2, 3] }];
  const report = (
    prisma: Parameters<typeof recordSessionCitation>[0],
    extra: {
      citedOrdinals?: number[];
      noiseOrdinals?: number[];
      wrongFlags?: Array<{ ordinal: number; reason: string }>;
    }
  ) =>
    recordSessionCitation(prisma, {
      workspaceId: WS,
      userId: 'user_A',
      sessionId: SESSION,
      surface: 'HOOK_SCRAPE',
      citedOrdinals: [],
      ...extra,
    });

  it('resolves both against the served set, and keeps their misses out of the citation counts', async () => {
    const { prisma, citations } = makeFakePrisma(SERVED);

    const resolved = await report(prisma, {
      citedOrdinals: [1],
      noiseOrdinals: [2, 42],
      wrongFlags: [
        { ordinal: 3, reason: 'moved to Redis 7' },
        { ordinal: 77, reason: 'never served' },
      ],
    });

    expect(citations[0]).toMatchObject({
      citedAtomIds: ['ka_a'],
      noiseAtomIds: ['ka_b'],
      wrongFlags: [{ atomId: 'ka_c', reason: 'moved to Redis 7' }],
      citedRawCount: 1,
      droppedCount: 0,
    });
    expect(resolved?.droppedCount).toBe(0);
    expect(droppedReasons()).toEqual([]);
  });

  it('stores no JSON when the agent flagged nothing wrong', async () => {
    const { prisma, citations } = makeFakePrisma(SERVED);

    await report(prisma, { citedOrdinals: [1] });

    expect(citations[0]!.noiseAtomIds).toEqual([]);
    expect(citations[0]!.wrongFlags).toBe(Prisma.DbNull);
  });

  it('scrubs a reason of credentials and email addresses, on one capped line', async () => {
    const { prisma, citations } = makeFakePrisma(SERVED);

    await report(prisma, {
      wrongFlags: [
        {
          ordinal: 1,
          reason: 'key AKIAIOSFODNN7EXAMPLE\nrotated, ask ops@example.com',
        },
        { ordinal: 2, reason: 'y'.repeat(400) },
      ],
    });

    const flags = citations[0]!.wrongFlags as Array<{ reason: string }>;
    expect(flags[0]!.reason).not.toContain('AKIA');
    expect(flags[0]!.reason).not.toContain('ops@example.com');
    expect(flags[0]!.reason).not.toContain('\n');
    expect(flags[1]!.reason).toHaveLength(MAX_WRONG_REASON_CHARS);
  });

  it('merges a later report: noise unioned, wrong kept per atom with the latest reason that says something', async () => {
    const { prisma, citations } = makeFakePrisma(SERVED);

    await report(prisma, {
      noiseOrdinals: [1],
      wrongFlags: [
        { ordinal: 2, reason: 'old host' },
        { ordinal: 3, reason: 'first reason' },
      ],
    });
    await report(prisma, {
      noiseOrdinals: [2],
      wrongFlags: [
        { ordinal: 2, reason: '' },
        { ordinal: 3, reason: 'better reason' },
      ],
    });

    expect(citations).toHaveLength(1);
    expect(citations[0]!.noiseAtomIds).toEqual(['ka_a', 'ka_b']);
    expect(citations[0]!.wrongFlags).toEqual([
      { atomId: 'ka_b', reason: 'old host' },
      { atomId: 'ka_c', reason: 'better reason' },
    ]);
  });
});
