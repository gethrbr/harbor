/**
 * Tests for the session-retrieval accumulator
 * (`session-retrieval-log.service`): the durable per-chat-session log that lets
 * mid-session `get_knowledge`/`search_knowledge` retrievals reach end-of-session
 * reinforcement. append (flag-gated, skips empty) → drain (dedup-union, stamps
 * `drainedAt` so it consumes exactly once WITHOUT erasing the session's numbering)
 * → prune (age-based GC, now the only thing that deletes).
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

import { CITATION_ORDINAL_MAX } from '@/lib/constants/context-budget';
import {
  appendSessionRetrieval,
  assignSessionOrdinals,
  drainSessionRetrievals,
  drainSessionReport,
  MAX_SUBAGENT_SERVES,
  parseSubagentServed,
  pruneStaleSessionRetrievals,
  readSessionServedSet,
  recordSubagentServes,
  resolveSessionCaptureScope,
  sessionOrdinalAssigner,
} from '@/services/session-retrieval-log.service';

interface Row {
  id: string;
  workspaceId: string;
  userId?: string | null;
  spaceId?: string | null;
  sessionId: string;
  source: string;
  atomIds: string[];
  ordinals?: number[];
  /**
   * The drain stamps this instead of deleting. The fake models it
   * faithfully (including the `where: { drainedAt: null }` filter) because these
   * tests are about which rows each caller sees, so a fake that ignored the
   * column would make them vacuous.
   */
  drainedAt?: Date | null;
  /** The repo the caller said it was in. */
  repoBindingId?: string | null;
  blockChars?: number | null;
  /** The terms this turn was scored on. Empty on an always-on serve. */
  queryTokens?: string[];
  /** Why the turn gate held the serve back, or null when it let one through. */
  suppressedReason?: string | null;
  rerankMode?: string | null;
  rerankTopBefore?: string | null;
  rerankTopAfter?: string | null;
  rerankDisplaced?: number | null;
  occurredAt: Date;
}

interface Binding {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  /** The repo as bound: what a capture with no origin of its own is stamped with. */
  originUrl?: string;
}

function makeFakePrisma(seed: Row[] = [], seedBindings: Binding[] = []) {
  const rows: Row[] = [...seed];
  const bindings: Binding[] = [...seedBindings];
  let idCounter = 0;
  const prisma = {
    repoBinding: {
      findFirst: jest.fn(
        async ({ where }: { where: { id: string; workspaceId: string } }) =>
          bindings.find(
            (b) => b.id === where.id && b.workspaceId === where.workspaceId
          ) ?? null
      ),
      findMany: jest.fn(
        async ({
          where,
        }: {
          where: { id: { in: string[] }; workspaceId: string };
        }) =>
          bindings.filter(
            (b) =>
              where.id.in.includes(b.id) && b.workspaceId === where.workspaceId
          )
      ),
    },
    sessionRetrievalLog: {
      create: jest.fn(
        async ({ data }: { data: Omit<Row, 'id' | 'occurredAt'> }) => {
          const row: Row = {
            id: `r${++idCounter}`,
            occurredAt: new Date(),
            ...data,
          };
          rows.push(row);
          return row;
        }
      ),
      findMany: jest.fn(
        async ({
          where,
          orderBy,
          take,
        }: {
          where: {
            workspaceId: string;
            sessionId?: string;
            userId?: string;
            source?: string;
            drainedAt?: null;
            occurredAt?: { gte?: Date };
            spaceId?: { not: null };
          };
          orderBy?: { occurredAt?: 'asc' | 'desc' };
          take?: number;
        }) => {
          let filtered = rows.filter(
            (r) =>
              r.workspaceId === where.workspaceId &&
              (where.sessionId === undefined ||
                r.sessionId === where.sessionId) &&
              (where.userId === undefined || r.userId === where.userId) &&
              (where.source === undefined || r.source === where.source) &&
              (!('drainedAt' in where) || (r.drainedAt ?? null) === null) &&
              (where.occurredAt?.gte === undefined ||
                r.occurredAt >= where.occurredAt.gte)
          );
          if (where.spaceId !== undefined) {
            filtered = filtered.filter((r) => r.spaceId != null);
          }
          // Honor `orderBy: { occurredAt: 'desc' }` (resolveSessionCaptureScope's
          // most-recent-non-null-wins); inert for the drain callers (they union).
          if (orderBy?.occurredAt === 'desc') {
            filtered.sort(
              (a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()
            );
          }
          if (typeof take === 'number') filtered = filtered.slice(0, take);
          // Return spaceId too so drainSessionReport +
          // resolveSessionCaptureScope `select`s are honored; drainSessionRetrievals
          // only reads atomIds, so the extra fields are inert there.
          return filtered.map((r) => ({
            id: r.id,
            atomIds: r.atomIds,
            ordinals: r.ordinals ?? [],
            spaceId: r.spaceId ?? null,
            repoBindingId: r.repoBindingId ?? null,
            drainedAt: r.drainedAt ?? null,
          }));
        }
      ),
      // The drain stamps `drainedAt` on the rows it consumed instead of
      // deleting them, so the session keeps its numbering ledger and its citation
      // index while reinforcement stays exactly-once.
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: { in: string[] } };
          data: { drainedAt: Date };
        }) => {
          let count = 0;
          for (const r of rows) {
            if (where.id.in.includes(r.id)) {
              r.drainedAt = data.drainedAt;
              count++;
            }
          }
          return { count };
        }
      ),
      deleteMany: jest.fn(
        async ({
          where,
        }: {
          where: {
            workspaceId?: string;
            sessionId?: string;
            userId?: string;
            occurredAt?: { lt: Date };
          };
        }) => {
          const before = rows.length;
          for (let i = rows.length - 1; i >= 0; i--) {
            const r = rows[i]!;
            const matchSession =
              where.workspaceId !== undefined &&
              r.workspaceId === where.workspaceId &&
              r.sessionId === where.sessionId &&
              (where.userId === undefined || r.userId === where.userId);
            const matchAge =
              where.occurredAt !== undefined &&
              r.occurredAt < where.occurredAt.lt;
            if (matchSession || matchAge) rows.splice(i, 1);
          }
          return { count: before - rows.length };
        }
      ),
    },
  };
  return { prisma: prisma as never, rows, bindings };
}

const WS = 'ws_1';
const SESSION = 'chat-tab-abc';

describe('session-retrieval-log service', () => {
  const prev = process.env.KG_SESSION_CAPTURE_ENABLED;
  beforeEach(() => {
    process.env.KG_SESSION_CAPTURE_ENABLED = 'true';
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.KG_SESSION_CAPTURE_ENABLED;
    else process.env.KG_SESSION_CAPTURE_ENABLED = prev;
  });

  describe('appendSessionRetrieval', () => {
    it('inserts a row for a non-empty retrieval', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1', 'ka_2'],
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1', 'ka_2'],
      });
    });

    it('persists userId and the SESSION_BUNDLE source when provided', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        workspaceId: WS,
        userId: 'user_A',
        source: 'SESSION_BUNDLE',
      });
    });

    it('persists the resolved spaceId (T5b)', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        spaceId: 'proj_X',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        spaceId: 'proj_X',
      });
    });

    it('writes a scope-only row when atoms are empty but a repo scope resolved (T5b)', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        spaceId: 'proj_X',
        atomIds: [],
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ spaceId: 'proj_X', atomIds: [] });
    });

    it('skips empty atomIds', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: [],
      });
      expect(rows).toHaveLength(0);
    });

    it('is a no-op when the capture flag is off', async () => {
      process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1'],
      });
      expect(rows).toHaveLength(0);
    });
  });

  describe('appendSessionRetrieval: repoBindingId', () => {
    it('persists the repo on a served row', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1'],
        repoBindingId: 'rb_1',
      });
      expect(rows[0]).toMatchObject({ repoBindingId: 'rb_1' });
    });

    it('persists the repo on an EMPTY serve: the denominator, not an edge case', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: [],
        queryTokens: ['prisma', 'migration'],
        repoBindingId: 'rb_1',
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ repoBindingId: 'rb_1', atomIds: [] });
    });

    it('persists the repo on an UNKEYED serve, which carries no ordinals', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: null,
        surface: 'cursor',
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1'],
        repoBindingId: 'rb_1',
      });
      // Unkeyed and un-numbered, and still placed on its repo: attribution and
      // repo identity are independent axes, and a row can fail one and answer
      // the other.
      expect(rows[0]).toMatchObject({
        sessionId: null,
        ordinals: [],
        repoBindingId: 'rb_1',
      });
    });

    it('writes null when the caller sent no repo: never a guess', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: ['ka_1'],
      });
      expect(rows[0]).toMatchObject({ repoBindingId: null });
    });
  });

  describe('appendSessionRetrieval: queryTokens', () => {
    it('writes a row for an EMPTY workspace-only recall when a query ran', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: [],
        queryTokens: ['prisma', 'migration', 'shadow'],
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        atomIds: [],
        spaceId: null,
        queryTokens: ['prisma', 'migration', 'shadow'],
      });
    });

    it('still skips a query-less empty touch: a missing query is not a zero', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: [],
        queryTokens: [],
      });
      // The `absent ≠ []` rule, applied on the serve side: record the recall
      // that ran and found nothing, never manufacture a row for a call that ran
      // no recall at all.
      expect(rows).toHaveLength(0);
    });

    it('stores the query alongside a NON-empty served set too', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1', 'ka_2'],
        ordinals: [1, 2],
        queryTokens: ['zustand', 'selectors'],
      });
      expect(rows[0]).toMatchObject({
        atomIds: ['ka_1', 'ka_2'],
        ordinals: [1, 2],
        queryTokens: ['zustand', 'selectors'],
      });
    });

    it('stores an empty array when the caller records no query', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1'],
      });
      // Older rows read the same way: "query not recorded", distinguishable
      // from a recall that ran on nothing.
      expect(rows[0]).toMatchObject({ queryTokens: [] });
    });
  });

  describe('appendSessionRetrieval: blockChars (WT)', () => {
    it('stores the rendered size the serve path measured', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1'],
        blockChars: 5_231,
      });
      expect(rows[0]).toMatchObject({ blockChars: 5_231 });
    });

    it('keeps 0 as a MEASURED zero', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: [],
        queryTokens: ['prisma'],
        blockChars: 0,
      });
      expect(rows[0]!.blockChars).toBe(0);
      expect(rows[0]!.blockChars).not.toBeNull();
    });

    it('stores NULL when the caller measured nothing', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: ['ka_1'],
      });
      // `search_knowledge` and Ask return a result list, rendered outside this
      // process. Absent ≠ empty: a fabricated 0 would dilute every
      // per-delivery average that divides by the measured count.
      expect(rows[0]!.blockChars).toBeNull();
    });

    it('refuses a size that is not a finite non-negative number', async () => {
      const { prisma, rows } = makeFakePrisma();
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        await appendSessionRetrieval(prisma, {
          workspaceId: WS,
          sessionId: SESSION,
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka_1'],
          blockChars: bad,
        });
      }
      // Normalized here rather than trusted, because the column's contract is
      // that NULL means *not measured*: a NaN persisted as a number would be
      // summed as one and take the whole total with it.
      expect(rows.map((row) => row.blockChars)).toEqual([null, null, null]);
    });
  });

  describe('appendSessionRetrieval: suppressedReason', () => {
    it('stores the reason harbor declined the turn', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: [],
        queryTokens: ['ok', 'go', 'on'],
        blockChars: 0,
        suppressedReason: 'no-semantic-signal',
      });
      expect(rows[0]!.suppressedReason).toBe('no-semantic-signal');
    });

    it('stores it on a row that DID serve atoms', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_always_on'],
        ordinals: [1],
        queryTokens: ['thanks'],
        blockChars: 120,
        suppressedReason: 'machine-turn',
      });
      expect(rows[0]!.atomIds).toEqual(['ka_always_on']);
      expect(rows[0]!.suppressedReason).toBe('machine-turn');
    });

    it('stores NULL when nothing was declined', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
        ordinals: [1],
        queryTokens: ['prisma'],
        blockChars: 200,
      });
      expect(rows[0]!.suppressedReason).toBeNull();
    });

    it('normalizes a blank reason to NULL rather than to a nameless bucket', async () => {
      const { prisma, rows } = makeFakePrisma();
      for (const blank of ['', '   ']) {
        await appendSessionRetrieval(prisma, {
          workspaceId: WS,
          sessionId: SESSION,
          source: 'SESSION_BUNDLE',
          atomIds: ['ka_1'],
          ordinals: [1],
          queryTokens: ['prisma'],
          suppressedReason: blank,
        });
      }
      expect(rows.map((row) => row.suppressedReason)).toEqual([null, null]);
    });
  });

  describe('appendSessionRetrieval: rerankShadow', () => {
    it('flattens the verdict onto the four columns a GROUP BY can read', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1', 'ka_2'],
        ordinals: [1, 2],
        queryTokens: ['prisma', 'migration'],
        rerankShadow: {
          mode: 'shadow',
          topBefore: 'ka_1',
          topAfter: 'ka_2',
          displaced: 2,
          dropped: ['ka_2'],
        },
      });
      expect(rows[0]).toMatchObject({
        rerankMode: 'shadow',
        rerankTopBefore: 'ka_1',
        rerankTopAfter: 'ka_2',
        rerankDisplaced: 2,
        rerankDropped: ['ka_2'],
      });
    });

    it('stores NULL across all four when the stage never ran', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
        ordinals: [1],
        queryTokens: ['prisma'],
      });
      expect(rows[0]).toMatchObject({
        rerankMode: null,
        rerankTopBefore: null,
        rerankTopAfter: null,
        rerankDisplaced: null,
        rerankDropped: [],
      });
    });

    /**
     * A miss has a mode and no picks. Storing the mode anyway is what keeps a
     * reranker that times out on the slowest traffic from reading as flawless
     * on the rest.
     */
    it('keeps the mode on a miss, with no picks to record', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
        ordinals: [1],
        queryTokens: ['prisma'],
        rerankShadow: { mode: 'miss' },
      });
      expect(rows[0]).toMatchObject({
        rerankMode: 'miss',
        rerankTopBefore: null,
        rerankTopAfter: null,
        rerankDisplaced: null,
      });
    });

    it('keeps a displaced count of zero as zero, not as NULL', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
        ordinals: [1],
        queryTokens: ['prisma'],
        rerankShadow: {
          mode: 'shadow',
          topBefore: 'ka_1',
          topAfter: 'ka_1',
          displaced: 0,
        },
      });
      expect(rows[0]!.rerankDisplaced).toBe(0);
    });
  });

  describe('appendSessionRetrieval: ranks', () => {
    it('stores the rank array paired with the atoms', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_always', 'ka_1', 'ka_2'],
        ordinals: [1, 2, 3],
        ranks: [-1, 0, 1],
        queryTokens: ['prisma'],
      });
      expect(rows[0]).toMatchObject({ ranks: [-1, 0, 1] });
    });

    it('drops a mis-paired rank array rather than storing it', async () => {
      // Same rule as `ordinals`, and for a sharper reason: this column exists to
      // remove a mis-pairing, so it must never store one.
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1', 'ka_2'],
        ranks: [0],
        queryTokens: ['prisma'],
      });
      expect(rows[0]).toMatchObject({ atomIds: ['ka_1', 'ka_2'], ranks: [] });
    });

    it('keeps ranks on an UNKEYED serve, unlike ordinals', async () => {
      // A rank is a property of the bundle, not of the session. WK strips
      // ordinals from an unkeyed row because an ordinal must never resolve
      // against the wrong session; a rank resolves against nothing, and the row
      // still answers "what did the ranker put first".
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: null,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1', 'ka_2'],
        ranks: [0, 1],
        queryTokens: ['prisma'],
      });
      expect(rows[0]).toMatchObject({
        sessionId: null,
        ordinals: [],
        ranks: [0, 1],
      });
    });

    it('stores an empty array when the serving path ranked nothing', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: ['ka_1'],
      });
      expect(rows[0]).toMatchObject({ ranks: [] });
    });
  });

  describe('drainSessionRetrievals', () => {
    it('returns the dedup-union across rows and STAMPS them, reinforcing exactly once', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_1', 'ka_2'],
      });
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: ['ka_2', 'ka_3'], // ka_2 overlaps
      });

      const drained = await drainSessionRetrievals(prisma, WS, SESSION);
      expect([...drained.atomIds].sort()).toEqual(['ka_1', 'ka_2', 'ka_3']);
      // The rows come back too, so the close path can resolve a citation
      // inside the same call.
      expect(drained.rows).toHaveLength(2);
      // The rows SURVIVE, stamped. They are this session's numbering
      // ledger and citation index; deleting them is what re-issued `#1` for a
      // second atom mid-conversation.
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.drainedAt instanceof Date)).toBe(true);

      // A replay reinforces nothing...
      const replay = await drainSessionRetrievals(prisma, WS, SESSION);
      expect(replay.atomIds).toEqual([]);
      // ...but still hands back the full served-set, so a citation that arrived
      // after the first close can still be resolved.
      expect(replay.rows).toHaveLength(2);
    });

    it('does not drain another session’s rows', async () => {
      const { prisma } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_mine'],
      });
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: 'other-tab',
        source: 'GET_KNOWLEDGE',
        atomIds: ['ka_theirs'],
      });

      expect(
        (await drainSessionRetrievals(prisma, WS, SESSION)).atomIds
      ).toEqual(['ka_mine']);
      expect(
        (await drainSessionRetrievals(prisma, WS, 'other-tab')).atomIds
      ).toEqual(['ka_theirs']);
    });

    it('scopes the drain to userId: one userId cannot drain another’s session', async () => {
      // Same workspace + SAME sessionId, two different people. A userId-scoped
      // drain must only ever see + delete its own person's rows.
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_A'],
      });
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_B',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_B'],
      });

      // Attacker (user_B) passes the victim's sessionId but their own userId:
      // they get nothing of user_A's, and user_A's row is left UNDRAINED.
      // "untouched" is now `drainedAt === null` rather than "still in
      // the table": soft-delete means row survival proves nothing on its own.
      expect(
        (await drainSessionRetrievals(prisma, WS, SESSION, 'user_B')).atomIds
      ).toEqual(['ka_B']);
      const rowA = rows.find((r) => r.userId === 'user_A');
      expect(rowA?.drainedAt ?? null).toBeNull();
      expect(rows.find((r) => r.userId === 'user_B')?.drainedAt).toBeInstanceOf(
        Date
      );

      // The legitimate owner (user_A) drains only their own served-set.
      expect(
        (await drainSessionRetrievals(prisma, WS, SESSION, 'user_A')).atomIds
      ).toEqual(['ka_A']);
      expect(rowA?.drainedAt).toBeInstanceOf(Date);
    });

    it('returns an empty drain when the flag is off (skips the query)', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r0',
          workspaceId: WS,
          sessionId: SESSION,
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka_1'],
          occurredAt: new Date(),
        },
      ]);
      process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
      expect(await drainSessionRetrievals(prisma, WS, SESSION)).toEqual({
        atomIds: [],
        rows: [],
      });
    });
  });

  describe('drainSessionReport (server-authoritative CLI report)', () => {
    it('returns the served-set union + its space scope, always userId-scoped', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        spaceId: 'proj_X',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1', 'ka_2'],
      });

      const report = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(report.atomIds.sort()).toEqual(['ka_1', 'ka_2']);
      expect(report.spaceId).toBe('proj_X');
      // Stamped, not deleted.
      expect(rows).toHaveLength(1);
      expect(rows[0]!.drainedAt).toBeInstanceOf(Date);

      // Idempotent: a replayed report REINFORCES nothing...
      const replay = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(replay.atomIds).toEqual([]);
      // ...and still resolves citations, with the scope the atoms were served
      // in, so a late citation isn't stranded (the leak, from the other end).
      expect(replay.rows).toHaveLength(1);
      expect(replay.spaceId).toBe('proj_X');
    });

    it('never drains a different userId’s session even with the same sessionId', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_A'],
      });
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_B',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_B'],
      });

      // The attacker (user_B) reports the victim's sessionId but drains only
      // their OWN served-set; user_A's row is left UNDRAINED (that, not
      // row survival, is the isolation property now).
      const report = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_B',
        sessionId: SESSION,
      });
      expect(report.atomIds).toEqual(['ka_B']);
      expect(report.rows.flatMap((r) => r.atomIds)).toEqual(['ka_B']);
      expect(
        rows.find((r) => r.userId === 'user_A')?.drainedAt ?? null
      ).toBeNull();
    });

    it('workspace-only session reports spaceId null', async () => {
      const { prisma } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        // no spaceId: a workspace-only served set
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_ws'],
      });
      const report = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(report.atomIds).toEqual(['ka_ws']);
      expect(report.spaceId).toBeNull();
    });

    it('returns empty when the capture flag is off', async () => {
      const { prisma } = makeFakePrisma();
      process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
      expect(
        await drainSessionReport(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ atomIds: [], spaceId: null, rows: [] });
    });
  });

  // A subagent handed its parent's blocks, reported by the
  // parent's session report as the ordinals those blocks rendered.
  describe('parseSubagentServed', () => {
    it('is null when the client sent no such field', () => {
      expect(parseSubagentServed(undefined)).toBeNull();
      expect(parseSubagentServed('nope')).toBeNull();
    });

    it('keeps well-formed entries and drops the rest', () => {
      expect(
        parseSubagentServed([
          { agentId: 'ab6d0783752c3ff66', ordinals: [1, 2, 2], chars: 412 },
          { agentId: '01a10847-520b-7c92-b13c-7782074097cf', ordinals: [3] },
          { agentId: 'has spaces', ordinals: [1] },
          { agentId: 'ok', ordinals: 'not-an-array' },
          { ordinals: [1] },
          null,
          {
            agentId: 'bounds',
            ordinals: [0, -1, 1.5, CITATION_ORDINAL_MAX + 1, 4],
          },
        ])
      ).toEqual([
        { agentId: 'ab6d0783752c3ff66', ordinals: [1, 2], chars: 412 },
        { agentId: '01a10847-520b-7c92-b13c-7782074097cf', ordinals: [3] },
        { agentId: 'bounds', ordinals: [4] },
      ]);
    });

    it('caps how many one report can carry', () => {
      const many = Array.from({ length: MAX_SUBAGENT_SERVES + 5 }, (_, i) => ({
        agentId: `a${i}`,
        ordinals: [1],
      }));
      expect(parseSubagentServed(many)).toHaveLength(MAX_SUBAGENT_SERVES);
    });
  });

  describe('recordSubagentServes', () => {
    async function servedSession() {
      const fake = makeFakePrisma();
      await appendSessionRetrieval(fake.prisma, {
        workspaceId: WS,
        userId: 'user_A',
        spaceId: 'proj_X',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1', 'ka_2'],
        ordinals: [1, 2],
      });
      return fake;
    }

    it('writes one SUBAGENT row with the atoms its ordinals name, already drained', async () => {
      const { prisma, rows } = await servedSession();
      const report = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });

      const written = await recordSubagentServes(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        spaceId: report.spaceId,
        surface: 'cli-hook',
        rows: report.rows,
        serves: [{ agentId: 'ab6d0783752c3ff66', ordinals: [2], chars: 300 }],
      });

      expect(written).toBe(1);
      const subagent = rows.find((r) => r.source === 'SUBAGENT')!;
      expect(subagent).toMatchObject({
        userId: 'user_A',
        spaceId: 'proj_X',
        sessionId: SESSION,
        atomIds: ['ka_2'],
        ordinals: [2],
        blockChars: 300,
      });
      expect(subagent.drainedAt).toBeInstanceOf(Date);

      // Pre-drained, so the next close reinforces nothing it already counted.
      const next = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(next.atomIds).toEqual([]);
    });

    it('writes nothing for an ordinal this session was never issued', async () => {
      const { prisma, rows } = await servedSession();
      const report = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });

      const written = await recordSubagentServes(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        spaceId: report.spaceId,
        surface: 'cli-hook',
        rows: report.rows,
        serves: [{ agentId: 'forged', ordinals: [7] }],
      });

      expect(written).toBe(0);
      expect(rows.filter((r) => r.source === 'SUBAGENT')).toEqual([]);
    });

    it("cannot resolve against a different userId's session", async () => {
      const { prisma, rows } = await servedSession();
      // user_B reports user_A's session id: their own history is empty.
      const report = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_B',
        sessionId: SESSION,
      });

      const written = await recordSubagentServes(prisma, {
        workspaceId: WS,
        userId: 'user_B',
        sessionId: SESSION,
        spaceId: report.spaceId,
        surface: 'cli-hook',
        rows: report.rows,
        serves: [{ agentId: 'theirs', ordinals: [1, 2] }],
      });

      expect(written).toBe(0);
      expect(rows.filter((r) => r.source === 'SUBAGENT')).toEqual([]);
    });
  });

  // Per-session ordinals. The one property everything
  // downstream rests on: a given atom answers to ONE number for the whole
  // session, and a number the server never issued resolves to nothing.
  describe('assignSessionOrdinals', () => {
    const assign = (
      prisma: never,
      atomIds: string[],
      sessionId = SESSION
    ): Promise<number[]> =>
      assignSessionOrdinals(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId,
        atomIds,
      });

    it('numbers a fresh session monotonically from 1', async () => {
      const { prisma } = makeFakePrisma();
      expect(await assign(prisma, ['ka_a', 'ka_b', 'ka_c'])).toEqual([1, 2, 3]);
    });

    it('keeps an atom on the SAME number when it is re-served later in the session', async () => {
      const { prisma } = makeFakePrisma();
      const first = await assign(prisma, ['ka_a', 'ka_b']);
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_a', 'ka_b'],
        ordinals: first,
      });

      // Second bundle re-serves ka_b and adds two new atoms.
      const second = await assign(prisma, ['ka_new', 'ka_b', 'ka_other']);
      // ka_b keeps #2; new atoms continue from the session's highest (2).
      expect(second).toEqual([3, 2, 4]);
    });

    it('is scoped per session: a second session starts its own numbering at 1', async () => {
      const { prisma } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_a', 'ka_b'],
        ordinals: [1, 2],
      });
      expect(await assign(prisma, ['ka_a'], 'other-session')).toEqual([1]);
    });

    it('ignores a row whose ordinals do not line up with its atomIds', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r_legacy',
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
          source: 'SESSION_BUNDLE',
          atomIds: ['ka_old_1', 'ka_old_2'],
          ordinals: [],
          occurredAt: new Date(),
        },
      ]);
      expect(await assign(prisma, ['ka_old_1', 'ka_new'])).toEqual([1, 2]);
    });

    it('renders overflow unnumbered rather than wrapping', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r_full',
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka_last'],
          ordinals: [CITATION_ORDINAL_MAX],
          occurredAt: new Date(),
        },
      ]);
      // Already-numbered atom still resolves; anything new is unnumbered (0).
      expect(await assign(prisma, ['ka_last', 'ka_over'])).toEqual([
        CITATION_ORDINAL_MAX,
        0,
      ]);
    });

    it('never consumes two numbers for one atom inside a single bundle', async () => {
      const { prisma } = makeFakePrisma();
      expect(await assign(prisma, ['ka_a', 'ka_a', 'ka_b'])).toEqual([1, 1, 2]);
    });

    describe('a second pass in the same serve (rule 4)', () => {
      const seeded = () =>
        makeFakePrisma([
          {
            id: 'r_prev',
            workspaceId: WS,
            userId: 'user_A',
            sessionId: SESSION,
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_a', 'ka_b', 'ka_c'],
            ordinals: [1, 2, 3],
            occurredAt: new Date(),
          },
        ]).prisma;
      const secondPass = (
        prisma: never,
        atomIds: string[],
        issuedThisServe?: { atomIds: string[]; ordinals: number[] }
      ): Promise<number[]> =>
        assignSessionOrdinals(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
          atomIds,
          issuedThisServe,
        });

      it('numbers past the first pass instead of over it', async () => {
        expect(
          await secondPass(seeded(), ['ka_wide', 'ka_c'], {
            atomIds: ['ka_new', 'ka_b'],
            ordinals: [4, 2],
          })
        ).toEqual([5, 3]);
      });

      it('CONTROL: the log alone re-issues the first pass’s #4', async () => {
        // The widened pass as the service runs it. #4 then names ka_new in the
        // rendered block and ka_wide one line below it.
        expect(await secondPass(seeded(), ['ka_wide', 'ka_c'])).toEqual([4, 3]);
      });

      it('continues past the session’s highest, not the first pass’s', async () => {
        // A first pass that only re-served #2. "Continue from max(first pass)"
        // would hand out #3, which ka_c already holds.
        expect(
          await secondPass(seeded(), ['ka_wide'], {
            atomIds: ['ka_b'],
            ordinals: [2],
          })
        ).toEqual([4]);
      });

      it('ignores a mis-paired handover, like a mis-paired row', async () => {
        expect(
          await secondPass(seeded(), ['ka_wide'], {
            atomIds: ['ka_x', 'ka_y'],
            ordinals: [4],
          })
        ).toEqual([4]);
      });
    });

    it('degrades to unnumbered on a read failure instead of throwing', async () => {
      const { prisma } = makeFakePrisma();
      (
        prisma as unknown as {
          sessionRetrievalLog: { findMany: jest.Mock };
        }
      ).sessionRetrievalLog.findMany.mockRejectedValueOnce(
        new Error('db down')
      );
      expect(await assign(prisma, ['ka_a', 'ka_b'])).toEqual([0, 0]);
    });

    it('returns unnumbered when session capture is off', async () => {
      // Ordinals ride the served-set row. With capture off nothing records the
      // numbering, so a number issued now could never be resolved later.
      const { prisma } = makeFakePrisma();
      process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
      expect(await assign(prisma, ['ka_a', 'ka_b'])).toEqual([0, 0]);
    });

    const serve = async (
      prisma: never,
      atomIds: string[]
    ): Promise<number[]> => {
      const ordinals = await assign(prisma, atomIds);
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds,
        ordinals,
      });
      return ordinals;
    };

    it('keeps numbering across a mid-life drain: a drained session does NOT restart at 1', async () => {
      const { prisma } = makeFakePrisma();
      expect(await serve(prisma, ['ka_a', 'ka_b'])).toEqual([1, 2]);
      expect(await serve(prisma, ['ka_c'])).toEqual([3]);

      // Another session's `drainOtherSessions` closes this live session's books.
      await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });

      // The conversation is still going, and the model still holds #1..#3.
      expect(await serve(prisma, ['ka_d'])).toEqual([4]);
      expect(await serve(prisma, ['ka_a'])).toEqual([1]);
    });

    it('CONTROL: the same sequence without a drain numbers identically', async () => {
      const { prisma } = makeFakePrisma();
      expect(await serve(prisma, ['ka_a', 'ka_b'])).toEqual([1, 2]);
      expect(await serve(prisma, ['ka_c'])).toEqual([3]);
      expect(await serve(prisma, ['ka_d'])).toEqual([4]);
      expect(await serve(prisma, ['ka_a'])).toEqual([1]);
    });

    it('a citation still resolves against a bundle that an earlier close drained', async () => {
      // The other half of the stamping change, and the half the original write-up missed:
      // resolution reads the drain's `rows`, so a fragment-only view made `#2`
      // unresolvable for the rest of the session even with numbering repaired.
      const { prisma } = makeFakePrisma();
      await serve(prisma, ['ka_a', 'ka_b']);
      await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      await serve(prisma, ['ka_c']);

      const second = await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(second.atomIds).toEqual(['ka_c']);
      // Resolution sees everything the agent was ever shown.
      expect(second.rows.flatMap((r) => r.atomIds).sort()).toEqual([
        'ka_a',
        'ka_b',
        'ka_c',
      ]);
      expect(second.rows.flatMap((r) => r.ordinals).sort()).toEqual([1, 2, 3]);
    });
  });

  describe('sessionOrdinalAssigner', () => {
    it('returns undefined with no session: nothing to number against', () => {
      const { prisma } = makeFakePrisma();
      expect(
        sessionOrdinalAssigner(prisma, { workspaceId: WS, sessionId: null })
      ).toBeUndefined();
    });

    it('returns undefined when session capture is off', () => {
      const { prisma } = makeFakePrisma();
      process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
      expect(
        sessionOrdinalAssigner(prisma, { workspaceId: WS, sessionId: SESSION })
      ).toBeUndefined();
    });

    it('binds the session so the ranker only has to pass atom ids', async () => {
      const { prisma } = makeFakePrisma();
      const assigner = sessionOrdinalAssigner(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(assigner).toBeDefined();
      expect(await assigner!(['ka_a', 'ka_b'])).toEqual([1, 2]);
    });

    it('forwards what the serve already issued, so a bound caller gets rule 4', async () => {
      const { prisma } = makeFakePrisma();
      const assigner = sessionOrdinalAssigner(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });
      expect(
        await assigner!(['ka_wide'], { atomIds: ['ka_a'], ordinals: [1] })
      ).toEqual([2]);
    });
  });

  describe('appendSessionRetrieval: ordinals', () => {
    it('stores the ordinals alongside the atoms they label', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_a', 'ka_b'],
        ordinals: [1, 2],
      });
      expect(rows[0].ordinals).toEqual([1, 2]);
    });

    it('drops a mis-paired ordinal array rather than storing a mismatch', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_a', 'ka_b', 'ka_c'],
        ordinals: [1, 2],
      });
      expect(rows[0].atomIds).toEqual(['ka_a', 'ka_b', 'ka_c']);
      expect(rows[0].ordinals).toEqual([]);
    });

    it('stores an empty ordinals array when the caller supplies none', async () => {
      const { prisma, rows } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        sessionId: SESSION,
        source: 'SEARCH_KNOWLEDGE',
        atomIds: ['ka_a'],
      });
      expect(rows[0].ordinals).toEqual([]);
    });
  });

  describe('pruneStaleSessionRetrievals', () => {
    it('deletes rows older than the cutoff, keeps fresh ones', async () => {
      const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000); // 10d
      const fresh = new Date();
      const { prisma, rows } = makeFakePrisma([
        {
          id: 'r_old',
          workspaceId: WS,
          sessionId: 's1',
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka_a'],
          occurredAt: old,
        },
        {
          id: 'r_fresh',
          workspaceId: WS,
          sessionId: 's2',
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka_b'],
          occurredAt: fresh,
        },
      ]);

      const deleted = await pruneStaleSessionRetrievals(prisma, 7);
      expect(deleted).toBe(1);
      expect(rows.map((r) => r.id)).toEqual(['r_fresh']);
    });
  });

  describe('resolveSessionCaptureScope (T5b)', () => {
    it('returns the session-logged space', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r1',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_X',
          sessionId: SESSION,
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: new Date(),
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: 'proj_X' });
    });

    it('returns nulls when the session logged no scope', async () => {
      const { prisma } = makeFakePrisma();
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: null });
    });

    it('is userId-scoped: a different userId’s session scope is not read', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r1',
          workspaceId: WS,
          userId: 'user_OTHER',
          spaceId: 'proj_X',
          sessionId: SESSION,
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: new Date(),
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: null });
    });

    it('takes the most-recent non-null scope', async () => {
      const older = new Date(Date.now() - 60_000);
      const newer = new Date();
      const { prisma } = makeFakePrisma([
        {
          id: 'r_old',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_OLD',
          sessionId: SESSION,
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: older,
        },
        {
          id: 'r_new',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_NEW',
          sessionId: SESSION,
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: newer,
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: 'proj_NEW' });
    });

    it('a later EMPTY unscoped row does not erase the scope an earlier bundle resolved', async () => {
      const older = new Date(Date.now() - 60_000);
      const newer = new Date();
      const { prisma } = makeFakePrisma([
        {
          id: 'r_served',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_X',
          sessionId: SESSION,
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka_1'],
          occurredAt: older,
        },
        {
          id: 'r_empty_recall',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: null,
          sessionId: SESSION,
          source: 'GET_KNOWLEDGE',
          atomIds: [],
          queryTokens: ['deploy', 'rollback'],
          occurredAt: newer,
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: 'proj_X' });
    });

    // CLI capture scope. The bare-CLI `record_learning` keys on the
    // token `jti`, which never matched the hook's recall log (Claude Code
    // session_id); the recency fallback rejoins on the person's bound recall.
    it('CLI fallback: resolves the recent bound SESSION_BUNDLE space when the jti session logged nothing', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r_hook',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_X',
          sessionId: 'cc-session-uuid', // hook logged under the Claude Code id
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: new Date(),
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_X' });
    });

    it('without the fallback: a workspace-only chat never inherits a concurrent CLI space', async () => {
      const { prisma } = makeFakePrisma([
        {
          // the chat's OWN recall, workspace-only (no Space)
          id: 'r_chat',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: null,
          sessionId: SESSION,
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka'],
          occurredAt: new Date(),
        },
        {
          // a concurrent CLI session's bound recall for the same person
          id: 'r_cli',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_X',
          sessionId: 'cc-session-uuid',
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: new Date(),
        },
      ]);
      // No `allowRecentFallback` → exact-only → workspace.
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: null });
    });

    it('CLI fallback ignores a stale bound recall outside the recency window', async () => {
      const stale = new Date(Date.now() - 31 * 60 * 1000); // > 30m window
      const { prisma } = makeFakePrisma([
        {
          id: 'r_stale',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_OLD',
          sessionId: 'cc-old',
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: stale,
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });

    it('CLI fallback stays userId-scoped and SESSION_BUNDLE-only', async () => {
      const { prisma } = makeFakePrisma([
        {
          id: 'r_other',
          workspaceId: WS,
          userId: 'user_OTHER',
          spaceId: 'proj_X',
          sessionId: 'cc-other',
          source: 'SESSION_BUNDLE',
          atomIds: [],
          occurredAt: new Date(),
        },
        {
          id: 'r_gk',
          workspaceId: WS,
          userId: 'user_A',
          spaceId: 'proj_Y',
          sessionId: 'cc-gk',
          source: 'GET_KNOWLEDGE',
          atomIds: ['ka'],
          occurredAt: new Date(),
        },
      ]);
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });

    it('ignores DRAINED rows: a closed session resolves no scope (T5b unchanged)', async () => {
      const { prisma } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        spaceId: 'proj_X',
        sessionId: SESSION,
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
      });
      // Before the close: the scope resolves, exactly as it does today.
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: 'proj_X' });

      await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: SESSION,
      });

      // After it: back to workspace, same as when the drain deleted the row.
      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: null });
    });

    it('the CLI recency fallback ignores drained rows too', async () => {
      const { prisma } = makeFakePrisma();
      await appendSessionRetrieval(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        spaceId: 'proj_Y',
        sessionId: 'cc-session',
        source: 'SESSION_BUNDLE',
        atomIds: ['ka_1'],
      });
      await drainSessionReport(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId: 'cc-session',
      });

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });
  });

  /**
   * Codex and Cursor installs send no origin, so
   * their captures named no repo and door 7 never delivered them. The repo the
   * person's prompt hooks named comes back with the Space, but only when the
   * rows name ONE repo: two checkouts in one Space agree on the Space and not on
   * the repo, and a guessed repo would deliver the rule to the wrong terminal.
   */
  describe('resolveSessionCaptureScope: the repo a capture came from', () => {
    const repoRow = (
      id: string,
      repoBindingId: string,
      sessionId = 'codex-session-uuid'
    ): Row => ({
      id,
      workspaceId: WS,
      userId: 'user_A',
      spaceId: null,
      repoBindingId,
      sessionId,
      source: 'SESSION_BUNDLE',
      atomIds: [],
      occurredAt: new Date(),
    });
    const bindings = (): Binding[] => [
      {
        id: 'rb_app',
        workspaceId: WS,
        spaceId: 'proj_ENG',
        originUrl: 'https://github.com/acme/app',
      },
      {
        id: 'rb_api',
        workspaceId: WS,
        spaceId: 'proj_ENG',
        originUrl: 'https://github.com/acme/api',
      },
    ];
    const capture = (prisma: never, sessionId = 'jti-token') =>
      resolveSessionCaptureScope(prisma, {
        workspaceId: WS,
        userId: 'user_A',
        sessionId,
        allowRecentFallback: true,
      });

    it('names the one repo the window names', async () => {
      const { prisma } = makeFakePrisma(
        [repoRow('r1', 'rb_app'), repoRow('r2', 'rb_app')],
        bindings()
      );

      expect(await capture(prisma)).toEqual({
        spaceId: 'proj_ENG',
        originUrl: 'https://github.com/acme/app',
      });
    });

    it('names no repo when two repos share the Space', async () => {
      const { prisma } = makeFakePrisma(
        [
          repoRow('r1', 'rb_app', 'terminal-1'),
          repoRow('r2', 'rb_api', 'terminal-2'),
        ],
        bindings()
      );

      expect(await capture(prisma)).toEqual({ spaceId: 'proj_ENG' });
    });

    it("names the session's own repo, whatever the person did elsewhere", async () => {
      const { prisma } = makeFakePrisma(
        [
          repoRow('r_own', 'rb_api', 'this-session'),
          repoRow('r_other', 'rb_app', 'other-terminal'),
        ],
        bindings()
      );

      expect(await capture(prisma, 'this-session')).toEqual({
        spaceId: 'proj_ENG',
        originUrl: 'https://github.com/acme/api',
      });
    });
  });

  describe('resolveSessionCaptureScope: repo identity outranks a remembered scope', () => {
    const RB = 'rb_landing';
    const marketing = (): Binding[] => [
      { id: RB, workspaceId: WS, spaceId: 'proj_MARKETING' },
    ];

    it('files under the repo’s Space, not the Space the session’s recall guessed', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_guess',
            workspaceId: WS,
            userId: 'user_A',
            // what the one-Space guess resolved, frozen onto the row
            spaceId: 'proj_ENGINEERING',
            // ...and which repo the caller was actually in
            repoBindingId: RB,
            sessionId: 'mcp-session',
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
        ],
        marketing()
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'mcp-session',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_MARKETING' });
    });

    it('a re-scope in the UI lands on the very next capture: no new recall needed', async () => {
      const { prisma, bindings } = makeFakePrisma(
        [
          {
            id: 'r_open_session',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_ENGINEERING',
            repoBindingId: RB,
            sessionId: 'mcp-session',
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
        ],
        [{ id: RB, workspaceId: WS, spaceId: 'proj_ENGINEERING' }]
      );
      const capture = () =>
        resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'mcp-session',
          allowRecentFallback: true,
        });

      expect(await capture()).toEqual({ spaceId: 'proj_ENGINEERING' });

      // The owner moves the repo to Marketing in the UI.
      bindings[0]!.spaceId = 'proj_MARKETING';

      expect(await capture()).toEqual({ spaceId: 'proj_MARKETING' });
    });

    it('CLI fallback: identifies the repo from a bundle row that carries no space at all', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_hook_empty',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'cc-session-uuid',
            source: 'SESSION_BUNDLE',
            atomIds: [],
            occurredAt: new Date(),
          },
        ],
        marketing()
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_MARKETING' });
    });

    it('the session’s OWN repo beats a repo the person was in minutes ago', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_this_session',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'mcp-session',
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(Date.now() - 60_000),
          },
          {
            id: 'r_other_repo',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_ENGINEERING',
            repoBindingId: 'rb_server',
            sessionId: 'cc-other',
            source: 'SESSION_BUNDLE',
            atomIds: [],
            occurredAt: new Date(),
          },
        ],
        [
          ...marketing(),
          { id: 'rb_server', workspaceId: WS, spaceId: 'proj_ENGINEERING' },
        ]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'mcp-session',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_MARKETING' });
    });

    it('two live terminals split the window: nothing is guessed', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_landing_terminal',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_MARKETING',
            repoBindingId: RB,
            sessionId: 'cc-landing',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_1'],
            occurredAt: new Date(Date.now() - 60_000),
          },
          {
            id: 'r_backend_terminal',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_ENGINEERING',
            repoBindingId: 'rb_server',
            sessionId: 'cc-backend',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_2'],
            occurredAt: new Date(),
          },
        ],
        [
          ...marketing(),
          { id: 'rb_server', workspaceId: WS, spaceId: 'proj_ENGINEERING' },
        ]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          // A bare-CLI capture: its jti matches no recall row of its own.
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });

    it('a split window does not fall through to the remembered space', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_a',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_REMEMBERED',
            repoBindingId: 'rb_unbound',
            sessionId: 'cc-a',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
          {
            id: 'r_b',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_MARKETING',
            repoBindingId: RB,
            sessionId: 'cc-b',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_2'],
            occurredAt: new Date(Date.now() - 60_000),
          },
        ],
        // `rb_unbound` names no Space, so only the split check can refuse here.
        [...marketing(), { id: 'rb_unbound', workspaceId: WS, spaceId: null }]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });

    it('several rows naming the SAME repo still resolve', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_prompt_2',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'cc-landing',
            source: 'SESSION_BUNDLE',
            atomIds: [],
            occurredAt: new Date(),
          },
          {
            id: 'r_prompt_1',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'cc-landing',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_1'],
            occurredAt: new Date(Date.now() - 60_000),
          },
        ],
        marketing()
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_MARKETING' });
    });

    it('two repos on ONE Space are not a disagreement: the window resolves', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_terminal_1',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'cc-one',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_1'],
            occurredAt: new Date(Date.now() - 60_000),
          },
          {
            id: 'r_terminal_2',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: 'rb_sibling',
            sessionId: 'cc-two',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_2'],
            occurredAt: new Date(),
          },
        ],
        [
          ...marketing(),
          // A second checkout, same Space.
          { id: 'rb_sibling', workspaceId: WS, spaceId: 'proj_MARKETING' },
        ]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_MARKETING' });
    });

    it('a bound repo and an unbound one still disagree', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_bound',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'cc-one',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
          {
            id: 'r_unbound',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: 'rb_nothing',
            sessionId: 'cc-two',
            source: 'SESSION_BUNDLE',
            atomIds: ['ka_2'],
            occurredAt: new Date(Date.now() - 60_000),
          },
        ],
        [...marketing(), { id: 'rb_nothing', workspaceId: WS, spaceId: null }]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'jti-token',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });

    it('an UNBOUND repo has no opinion: the remembered space still answers', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r1',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_X',
            repoBindingId: RB,
            sessionId: 'mcp-session',
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
        ],
        [{ id: RB, workspaceId: WS, spaceId: null }]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'mcp-session',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: 'proj_X' });
    });

    it('a binding from another workspace is not reachable through the row that names it', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r1',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: 'mcp-session',
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
        ],
        [{ id: RB, workspaceId: 'ws_OTHER', spaceId: 'proj_THEIRS' }]
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: 'mcp-session',
          allowRecentFallback: true,
        })
      ).toEqual({ spaceId: null });
    });

    it('without the fallback: a chat’s stated Space still outranks the repo binding', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_chat',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: 'proj_CHOSEN',
            repoBindingId: RB,
            sessionId: SESSION,
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
        ],
        marketing()
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: 'proj_CHOSEN' });
    });

    it('without the fallback or a stated Space, the chat’s own repo answers', async () => {
      const { prisma } = makeFakePrisma(
        [
          {
            id: 'r_chat',
            workspaceId: WS,
            userId: 'user_A',
            spaceId: null,
            repoBindingId: RB,
            sessionId: SESSION,
            source: 'GET_KNOWLEDGE',
            atomIds: ['ka_1'],
            occurredAt: new Date(),
          },
        ],
        marketing()
      );

      expect(
        await resolveSessionCaptureScope(prisma, {
          workspaceId: WS,
          userId: 'user_A',
          sessionId: SESSION,
        })
      ).toEqual({ spaceId: 'proj_MARKETING' });
    });
  });
});

/**
 * After a compaction: a delta reads only what the session
 * was served after its last restore, since the compaction dropped the rest.
 */
describe('readSessionServedSet servedAfter', () => {
  function prismaReturning(rows: Array<{ atomIds: string[] }>) {
    const findMany = jest
      .fn()
      .mockResolvedValue(
        rows.map((r) => ({ ...r, ordinals: [], spaceId: null }))
      );
    return { findMany, prisma: { sessionRetrievalLog: { findMany } } as never };
  }
  const OWNER = { workspaceId: 'ws_1', userId: 'u1', sessionId: 's1' };

  it('reads only the rows written after the mark', async () => {
    const { findMany, prisma } = prismaReturning([{ atomIds: ['ka_after'] }]);
    const served = await readSessionServedSet(prisma, {
      ...OWNER,
      servedAfter: 1_760_000_000_000,
    });
    expect(findMany.mock.calls[0][0].where).toEqual({
      ...OWNER,
      occurredAt: { gt: new Date(1_760_000_000_000) },
    });
    expect(served.atomIds).toEqual(['ka_after']);
  });

  it('reads the whole session without one', async () => {
    const { findMany, prisma } = prismaReturning([]);
    await readSessionServedSet(prisma, OWNER);
    expect(findMany.mock.calls[0][0].where).toEqual(OWNER);
  });
});
