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

import { systemPrincipal } from '@/lib/kg/atom-acl';
import {
  KG_STORE_PATHS,
  KG_SCHEMA_VERSION,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import {
  isGovernanceOnlyWriter,
  KnowledgeGraphService,
} from '@/services/knowledge-graph.service';

const WS = 'ws_snap';
const ISO = '2026-06-16T00:00:00.000Z';

interface KgRow {
  workspaceId: string;
  id: string;
  spaceId: string | null;
  reverted: boolean;
  body: ManifestEntry;
  atomCreatedAt: Date | null;
  updatedAt: Date;
  [extra: string]: unknown;
}
interface UpsertCall {
  where: { workspaceId_id: { workspaceId: string; id: string } };
  create: unknown;
  update: unknown;
}
interface UpdateManyCall {
  where: { workspaceId: string; id: { in: string[] } };
  data: Record<string, unknown>;
}
interface FindManyArgs {
  where: {
    workspaceId: string;
    spaceId?: string | null;
    id?: { in: string[] };
    reverted?: boolean;
  };
  select?: { body?: boolean };
}

function atom(id: string, body: string): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id,
    workspaceId: WS,
    tags: ['prisma', 'migration'],
    body,
    confidence: 0.85,
    reverted: false,
    edges: [],
    created: ISO,
    lastAccessedAt: ISO,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  } as ManifestEntry;
}

/**
 * The same in-memory kg_atoms the PG-truth write tests use: `$transaction`
 * hands the callback a client over the same rows, so a touch's own read and
 * the recall read hit one store, and `findMany` is counted across both.
 */
function makeFakeKgStore(seed: ManifestEntry[]) {
  const rows = new Map<string, KgRow>();
  let clock = 0;
  const stamp = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock));
  for (const a of seed) {
    rows.set(`${WS}::${a.id}`, {
      workspaceId: WS,
      id: a.id,
      spaceId: null,
      reverted: false,
      body: a,
      atomCreatedAt: new Date(ISO),
      updatedAt: stamp(),
    });
  }
  let findManyCalls = 0;
  // Rows returned WITH their body: a versions-only read (`select` without
  // `body`) is the cheap one a refresh is allowed to make.
  let bodyRowsRead = 0;
  const kgAtom = {
    upsert: ({ where, create, update }: UpsertCall) => {
      const { workspaceId, id } = where.workspaceId_id;
      const k = `${workspaceId}::${id}`;
      const existing = rows.get(k);
      const merged = (
        existing
          ? { ...existing, ...(update as Record<string, unknown>) }
          : { ...(create as Record<string, unknown>), workspaceId }
      ) as KgRow;
      merged.updatedAt = stamp();
      rows.set(k, merged);
      return Promise.resolve(merged);
    },
    updateMany: ({ where, data }: UpdateManyCall) => {
      let count = 0;
      for (const [k, r] of rows) {
        if (r.workspaceId === where.workspaceId && where.id.in.includes(r.id)) {
          rows.set(k, { ...r, ...data, updatedAt: stamp() });
          count += 1;
        }
      }
      return Promise.resolve({ count });
    },
    findMany: ({ where, select }: FindManyArgs) => {
      findManyCalls += 1;
      const found = [...rows.values()].filter(
        (r) =>
          r.workspaceId === where.workspaceId &&
          (where.spaceId === undefined || r.spaceId === where.spaceId) &&
          (where.id === undefined || where.id.in.includes(r.id)) &&
          (where.reverted === undefined || r.reverted === where.reverted)
      );
      if (!select || select.body) bodyRowsRead += found.length;
      return Promise.resolve(found);
    },
  };
  const $executeRaw = () => Promise.resolve(1);
  const $queryRaw = () => Promise.resolve([]);
  const contextOutboxEvent = {
    create: ({ data }: { data: unknown }) =>
      Promise.resolve({ id: 'ob', ...(data as Record<string, unknown>) }),
    // A governance-only write first looks for a deferred projection to join.
    findMany: () => Promise.resolve([]),
  };
  const txClient = { kgAtom, $queryRaw, $executeRaw, contextOutboxEvent };
  const prisma = {
    kgAtom,
    $queryRaw,
    $executeRaw,
    contextOutboxEvent,
    $transaction: (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: typeof txClient) => Promise<unknown>)(txClient)
        : Promise.all(arg as Array<Promise<unknown>>),
  };
  return {
    prisma,
    rows,
    findManyCalls: () => findManyCalls,
    bodyRowsRead: () => bodyRowsRead,
  };
}

type Loaded = { manifest: { atoms: ManifestEntry[] }; etag: string } | null;

function service(prisma: unknown): KnowledgeGraphService {
  const kg = new KnowledgeGraphService({} as never);
  (kg as unknown as { prisma: unknown }).prisma = prisma;
  return kg;
}

function recallLoad(kg: KnowledgeGraphService): Promise<Loaded> {
  return (
    kg as unknown as {
      loadWorkspaceManifestForRecall: (
        ws: string,
        principal: unknown
      ) => Promise<Loaded>;
    }
  ).loadWorkspaceManifestForRecall(WS, systemPrincipal('snap'));
}

/**
 * Drives `loadScopeAtomsForRecall` directly. The recall entry points fall back to
 * an object-store read when a scope is empty, which this fake has no store for, so the two
 * empty-scope guards below address the cache itself rather than a path through it.
 */
function scopeLoad(
  kg: KnowledgeGraphService,
  spaceId: string | null,
  loader: () => Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null>
): Promise<{ atoms: ManifestEntry[] } | null> {
  return (
    kg as unknown as {
      loadScopeAtomsForRecall: (
        ws: string,
        spaceId: string | null,
        loader: () => Promise<{
          atoms: ManifestEntry[];
          updatedAt: string;
        } | null>
      ) => Promise<{ atoms: ManifestEntry[] } | null>;
    }
  ).loadScopeAtomsForRecall(WS, spaceId, loader);
}

function pgWrite(
  kg: KnowledgeGraphService,
  args: {
    writerType: string;
    mutator: (prev: WorkspaceKnowledgeManifest | null) => {
      next: WorkspaceKnowledgeManifest;
      atomWrites: Array<{ key: string; body: string }>;
      noChange?: boolean;
    };
  }
): Promise<void> {
  return (
    kg as unknown as {
      runPgTruthMutation: (a: {
        workspaceId: string;
        spaceId: null;
        writerType: string;
        mutator: typeof args.mutator;
      }) => Promise<void>;
    }
  ).runPgTruthMutation({
    workspaceId: WS,
    spaceId: null,
    ...args,
  });
}

/** Edits one atom in place, the way the touch and a convention edit both do. */
function editAtom(
  id: string,
  edit: (a: WorkspaceManifestEntry) => WorkspaceManifestEntry
): (prev: WorkspaceKnowledgeManifest | null) => {
  next: WorkspaceKnowledgeManifest;
  atomWrites: Array<{ key: string; body: string }>;
} {
  return (prev) => {
    if (!prev) throw new Error('fixture seeds the scope');
    return {
      next: {
        ...prev,
        atoms: prev.atoms.map((a) => (a.id === id ? edit(a) : a)),
      },
      atomWrites: [{ key: KG_STORE_PATHS.workspaceAtom(WS, id), body: '' }],
    };
  };
}

const ORIGINAL_FLAG = process.env.KG_PG_SOURCE_OF_TRUTH;
beforeEach(() => {
  delete process.env.KG_PG_SOURCE_OF_TRUTH; // PG is the source of truth unless 'false'
});
afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.KG_PG_SOURCE_OF_TRUTH;
  else process.env.KG_PG_SOURCE_OF_TRUTH = ORIGINAL_FLAG;
});

describe('the recall snapshot', () => {
  it('reads the scope from PG once for two recalls, and hands each a fresh array', async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
    ]);
    const kg = service(store.prisma);

    const first = await recallLoad(kg);
    const afterFirst = store.findManyCalls();
    const second = await recallLoad(kg);

    expect(store.findManyCalls()).toBe(afterFirst);
    expect(second?.manifest.atoms.map((a) => a.id)).toEqual(['ka_a']);
    expect(second?.etag).toBe(first?.etag);
    // A caller that sorts or splices what it was given cannot reach the next
    // request's copy.
    expect(second?.manifest.atoms).not.toBe(first?.manifest.atoms);
  });

  it('a governance-only write leaves the snapshot in place', async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
    ]);
    const kg = service(store.prisma);
    await recallLoad(kg);
    const before = store.findManyCalls();

    await pgWrite(kg, {
      writerType: 'reinforcement-workspace',
      mutator: editAtom('ka_a', (a) => ({
        ...a,
        confidence: 0.86,
        lastAccessedAt: '2026-06-17T00:00:00.000Z',
      })),
    });
    // The write itself reads the truth inside its transaction: one read, and
    // it must not be the recall's.
    expect(store.findManyCalls()).toBe(before + 1);

    const after = await recallLoad(kg);
    expect(store.findManyCalls()).toBe(before + 1);
    // The row carries the touch; the snapshot carries the pre-touch number
    // until its TTL, which is the contract.
    expect(store.rows.get(`${WS}::ka_a`)?.body.confidence).toBe(0.86);
    expect(after?.manifest.atoms[0]?.confidence).toBe(0.85);
  });

  it('a content write marks it stale, so the next recall reads the edit', async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
    ]);
    const kg = service(store.prisma);
    await recallLoad(kg);
    const before = store.findManyCalls();

    await pgWrite(kg, {
      writerType: 'convention-upsert',
      mutator: editAtom('ka_a', (a) => ({
        ...a,
        body: 'Never run prisma migrate dev; hand-author the SQL.',
        tags: ['prisma', 'migration', 'sql'],
      })),
    });
    const after = await recallLoad(kg);

    // The write's own read, then the refresh: the versions, then the one body.
    expect(store.findManyCalls()).toBe(before + 3);
    expect(after?.manifest.atoms[0]?.body).toContain('hand-author');
    expect(after?.etag).not.toBe(`pg:${ISO}`);
  });

  it('a write that changes nothing evicts nothing', async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
    ]);
    const kg = service(store.prisma);
    await recallLoad(kg);
    const before = store.findManyCalls();

    await pgWrite(kg, {
      writerType: 'convention-upsert',
      mutator: (prev) => ({
        next: prev as WorkspaceKnowledgeManifest,
        atomWrites: [],
        noChange: true,
      }),
    });
    await recallLoad(kg);

    expect(store.findManyCalls()).toBe(before + 1);
  });

  it('caches an EMPTY scope, so a scope with no atoms is not a permanent miss', async () => {
    const kg = service(makeFakeKgStore([]).prisma);
    let loaderCalls = 0;
    const load = (): Promise<{ atoms: ManifestEntry[] } | null> =>
      scopeLoad(kg, 'proj_empty', () => {
        loaderCalls += 1;
        return Promise.resolve(null);
      });

    expect(await load()).toBeNull();
    expect(await load()).toBeNull();

    expect(loaderCalls).toBe(1);
  });

  it("a content write drops the cached empty, so a scope's first atom is visible at once", async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
    ]);
    const kg = service(store.prisma);
    let loaderCalls = 0;
    const load = (): Promise<{ atoms: ManifestEntry[] } | null> =>
      scopeLoad(kg, 'proj_empty', () => {
        loaderCalls += 1;
        return Promise.resolve(null);
      });

    await load();
    await load();
    expect(loaderCalls).toBe(1);

    // A content write anywhere in the workspace: `invalidateIndex` marks every
    // `<ws>/` scope stale, which is what makes caching the null safe.
    await pgWrite(kg, {
      writerType: 'convention-upsert',
      mutator: editAtom('ka_a', (a) => ({
        ...a,
        body: 'Never run prisma migrate dev; hand-author the SQL.',
      })),
    });

    await load();
    expect(loaderCalls).toBe(2);
  });

  it('a content write re-reads only the rows that changed, and keeps the order', async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
      atom('ka_b', 'Branch names are kebab-case.'),
      atom('ka_c', 'Every PR bases on master.'),
    ]);
    const kg = service(store.prisma);
    await recallLoad(kg);
    await pgWrite(kg, {
      writerType: 'convention-upsert',
      mutator: editAtom('ka_b', (a) => ({
        ...a,
        body: 'Branch names are kebab-case, prefixed feat/ or fix/.',
      })),
    });
    const bodiesBefore = store.bodyRowsRead();

    const after = await recallLoad(kg);

    expect(store.bodyRowsRead() - bodiesBefore).toBe(1);
    expect(after?.manifest.atoms.map((a) => a.id)).toEqual([
      'ka_a',
      'ka_b',
      'ka_c',
    ]);
    expect(after?.manifest.atoms[1]?.body).toContain('feat/');
  });

  it('a refresh drops an atom that left and picks up one that arrived', async () => {
    const store = makeFakeKgStore([
      atom('ka_a', 'Never run prisma migrate dev.'),
      atom('ka_b', 'Branch names are kebab-case.'),
    ]);
    const kg = service(store.prisma);
    await recallLoad(kg);

    await pgWrite(kg, {
      writerType: 'convention-upsert',
      mutator: (prev) => {
        if (!prev) throw new Error('fixture seeds the scope');
        return {
          next: {
            ...prev,
            atoms: [
              ...prev.atoms.filter((a) => a.id !== 'ka_a'),
              atom('ka_d', 'Hooks are hand-styled.') as WorkspaceManifestEntry,
            ],
          },
          atomWrites: [
            { key: KG_STORE_PATHS.workspaceAtom(WS, 'ka_d'), body: '' },
          ],
        };
      },
    });
    const after = await recallLoad(kg);

    expect(after?.manifest.atoms.map((a) => a.id)).toEqual(['ka_b', 'ka_d']);
  });

  it('a write that lands during a read leaves the snapshot stale', async () => {
    const store = makeFakeKgStore([]);
    const kg = service(store.prisma);
    const invalidate = (): void =>
      (
        kg as unknown as { invalidateIndex: (ws: string, p: string) => void }
      ).invalidateIndex(WS, 'proj_race');
    let loaderCalls = 0;
    const loaded = {
      atoms: [atom('ka_a', 'Never run prisma migrate dev.')],
      updatedAt: ISO,
    };

    await scopeLoad(kg, 'proj_race', () => {
      loaderCalls += 1;
      // The write commits after this read began, so it may be missing from it.
      invalidate();
      return Promise.resolve(loaded);
    });
    const before = store.findManyCalls();
    await scopeLoad(kg, 'proj_race', () => {
      loaderCalls += 1;
      return Promise.resolve(loaded);
    });

    // Not served from cache: the second read went back to Postgres (a
    // refresh, so the full loader did not run again).
    expect(store.findManyCalls()).toBeGreaterThan(before);
    expect(loaderCalls).toBe(1);
  });

  it('calls that miss together share one read, and each gets its own array', async () => {
    const kg = service(makeFakeKgStore([]).prisma);
    let loaderCalls = 0;
    const finishers: Array<() => void> = [];
    const loaded = {
      atoms: [atom('ka_a', 'Never run prisma migrate dev.')],
      updatedAt: ISO,
    };
    const loader = (): Promise<typeof loaded> => {
      loaderCalls += 1;
      return new Promise((resolve) => {
        finishers.push(() => resolve(loaded));
      });
    };

    const reads = [1, 2, 3].map(() => scopeLoad(kg, 'proj_cold', loader));
    await new Promise((resolve) => setImmediate(resolve));
    finishers.forEach((done) => done());
    const [a, b, c] = await Promise.all(reads);

    expect(loaderCalls).toBe(1);
    expect(a?.atoms.map((x) => x.id)).toEqual(['ka_a']);
    expect(a?.atoms).not.toBe(b?.atoms);
    expect(b?.atoms).not.toBe(c?.atoms);
  });

  it('a call after a write does not join a read that began before it', async () => {
    const kg = service(makeFakeKgStore([]).prisma);
    const invalidate = (): void =>
      (
        kg as unknown as { invalidateIndex: (ws: string, p: string) => void }
      ).invalidateIndex(WS, 'proj_write');
    let loaderCalls = 0;
    const finishers: Array<() => void> = [];
    const loader = (): Promise<{
      atoms: ManifestEntry[];
      updatedAt: string;
    }> => {
      loaderCalls += 1;
      const body = `Rule as of read ${loaderCalls}.`;
      return new Promise((resolve) => {
        finishers.push(() =>
          resolve({ atoms: [atom('ka_a', body)], updatedAt: ISO })
        );
      });
    };

    const before = scopeLoad(kg, 'proj_write', loader);
    await new Promise((resolve) => setImmediate(resolve));
    invalidate();
    const after = scopeLoad(kg, 'proj_write', loader);
    await new Promise((resolve) => setImmediate(resolve));
    finishers.forEach((done) => done());

    expect(loaderCalls).toBe(2);
    expect((await before)?.atoms[0]?.body).toBe('Rule as of read 1.');
    expect((await after)?.atoms[0]?.body).toBe('Rule as of read 2.');
  });

  it('names exactly the writers whose mutators only move governance numbers', () => {
    for (const w of [
      'reinforcement',
      'reinforcement-workspace',
      'session-usage',
      'session-usage-workspace',
      'capture-dedupe',
      'capture-dedupe-workspace',
    ]) {
      expect(isGovernanceOnlyWriter(w)).toBe(true);
    }
    for (const w of [
      'convention-upsert',
      'convention-revoke',
      'memory-chunk-upsert',
      'outcome-ledger-workspace',
      'cap-sweep',
      'scope-tag-heal',
      'mark-seed',
    ]) {
      expect(isGovernanceOnlyWriter(w)).toBe(false);
    }
  });
});
