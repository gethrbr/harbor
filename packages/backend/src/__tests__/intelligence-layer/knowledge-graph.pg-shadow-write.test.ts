// ─── Mock setup (hoisted before imports) ───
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

import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type ManifestEntry,
} from '@/lib/types/knowledge-graph';
import { counter } from '@/lib/utils/metrics.util';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';

// ─── Fakes ───

interface UpsertCall {
  // composite-PK selector for @@id([workspaceId, id])
  where: { workspaceId_id: { workspaceId: string; id: string } };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
}
interface UpdateManyCall {
  where: { workspaceId: string; id: { in: string[] } };
  data: { reverted?: boolean };
}

function makeFakePrisma(opts: { failTransaction?: boolean } = {}) {
  const upserts: UpsertCall[] = [];
  const updateManys: UpdateManyCall[] = [];
  let transactionCalls = 0;
  const prisma = {
    // The convention upsert reads what the rule replaced; none did.
    atomConflict: { findFirst: () => Promise.resolve(null) },
    kgAtom: {
      upsert: (args: UpsertCall) => {
        upserts.push(args);
        return Promise.resolve(args);
      },
      updateMany: (args: UpdateManyCall) => {
        updateManys.push(args);
        return Promise.resolve(args);
      },
    },
    $transaction: (ops: Array<Promise<unknown>>) => {
      transactionCalls += 1;
      if (opts.failTransaction) return Promise.reject(new Error('pg down'));
      return Promise.all(ops);
    },
  };
  return {
    prisma,
    upserts,
    updateManys,
    getTransactionCalls: () => transactionCalls,
  };
}

function makeFakeStore() {
  const store = new Map<string, { body: string; etag: string }>();
  const conditionalWrites: Array<{ key: string; mode: string }> = [];
  const uploads: string[] = [];
  const uploadTags = new Map<string, Record<string, string> | undefined>();
  let inFlight = 0;
  let maxInFlight = 0;
  let uploadFails: ((key: string) => boolean) | null = null;
  let etagCounter = 0;
  const s3 = {
    getObjectWithEtag: (key: string) => {
      const v = store.get(key);
      return Promise.resolve(
        v ? { body: Buffer.from(v.body, 'utf-8'), etag: v.etag } : null
      );
    },
    uploadFile: async ({
      key,
      body,
      tags,
    }: {
      key: string;
      body: Buffer;
      tags?: Record<string, string>;
    }) => {
      uploads.push(key);
      uploadTags.set(key, tags);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        // Two ticks, so overlapping uploads actually overlap.
        await Promise.resolve();
        await Promise.resolve();
        if (uploadFails?.(key)) throw new Error(`s3 down for ${key}`);
        store.set(key, {
          body: body.toString('utf-8'),
          etag: `etag_${++etagCounter}`,
        });
      } finally {
        inFlight -= 1;
      }
    },
    putObjectConditional: ({
      key,
      body,
      ifNoneMatch,
    }: {
      key: string;
      body: string;
      ifMatch?: string;
      ifNoneMatch?: string;
    }) => {
      conditionalWrites.push({ key, mode: ifNoneMatch ? 'create' : 'update' });
      const etag = `etag_${++etagCounter}`;
      store.set(key, { body, etag });
      return Promise.resolve({ etag });
    },
  };
  return {
    s3,
    store,
    conditionalWrites,
    uploads,
    uploadTags,
    peakConcurrency: () => maxInFlight,
    failUploads: (predicate: (key: string) => boolean): void => {
      uploadFails = predicate;
    },
  };
}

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

interface FindManyArgs {
  where: {
    workspaceId: string;
    // Absent on the by-id read (`splitServedAtomsByScope`), which spans scopes.
    spaceId?: string | null;
    id?: { in: string[] };
    reverted?: boolean;
  };
  orderBy?: unknown;
}

function makeFakeKgStore(opts: { failPersist?: boolean } = {}) {
  const rows = new Map<string, KgRow>();
  let clock = 0;
  const keyOf = (ws: string, id: string): string => `${ws}::${id}`;
  const stamp = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock));

  // One kgAtom delegate, shared by the top-level client AND the interactive-tx
  // client, so writes inside a $transaction(async (tx) => …) land in the same
  // `rows` and a later findMany sees them.
  const kgAtom = {
    upsert: ({ where, create, update }: UpsertCall) => {
      if (opts.failPersist) return Promise.reject(new Error('pg down'));
      const { workspaceId, id } = where.workspaceId_id;
      const k = keyOf(workspaceId, id);
      const existing = rows.get(k);
      const merged = (
        existing
          ? { ...existing, ...update }
          : { ...(create as Record<string, unknown>), workspaceId }
      ) as KgRow;
      merged.updatedAt = stamp();
      rows.set(k, merged);
      return Promise.resolve(merged);
    },
    updateMany: ({ where, data }: UpdateManyCall) => {
      if (opts.failPersist) return Promise.reject(new Error('pg down'));
      let count = 0;
      for (const [k, r] of rows) {
        if (r.workspaceId === where.workspaceId && where.id.in.includes(r.id)) {
          rows.set(k, { ...r, ...data, updatedAt: stamp() });
          count += 1;
        }
      }
      return Promise.resolve({ count });
    },
    findMany: ({ where }: FindManyArgs) =>
      Promise.resolve(
        [...rows.values()]
          .filter(
            (r) =>
              r.workspaceId === where.workspaceId &&
              (!('spaceId' in where) || r.spaceId === where.spaceId) &&
              (where.id === undefined || where.id.in.includes(r.id)) &&
              (where.reverted === undefined || r.reverted === where.reverted)
          )
          // emulate orderBy [{ atomCreatedAt: 'asc' }, { id: 'asc' }]
          .sort((a, b) => {
            const at = a.atomCreatedAt?.getTime() ?? -Infinity;
            const bt = b.atomCreatedAt?.getTime() ?? -Infinity;
            if (at !== bt) return at - bt;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          })
      ),
  };

  const lockKeys: unknown[] = [];
  const $executeRaw = (_strings: unknown, ...values: unknown[]) => {
    lockKeys.push(values[0]);
    return Promise.resolve(1);
  };
  // Kept for any path that still reads rows via $queryRaw (none on the lock path).
  const $queryRaw = (_strings: unknown, ..._values: unknown[]) =>
    Promise.resolve([]);

  interface OutboxRow {
    workspaceId: string;
    kind: string;
    payload: { spaceId: string | null };
    status: string;
    nextAttemptAt: Date;
  }
  const outboxRows: OutboxRow[] = [];
  const contextOutboxEvent = {
    create: ({
      data,
    }: {
      data: {
        workspaceId: string;
        kind: string;
        payload: unknown;
        nextAttemptAt?: Date;
      };
    }) => {
      // The column defaults, as Postgres applies them.
      const row = {
        status: 'PENDING',
        ...data,
        nextAttemptAt: data.nextAttemptAt ?? new Date(),
      } as OutboxRow;
      outboxRows.push(row);
      return Promise.resolve({ id: `ob_${outboxRows.length}`, ...row });
    },
    // `hasDeferredProjection`'s read: pending projections not yet due.
    findMany: ({
      where,
    }: {
      where: {
        workspaceId: string;
        kind: string;
        status: string;
        nextAttemptAt: { gt: Date };
      };
    }) =>
      Promise.resolve(
        outboxRows.filter(
          (r) =>
            r.workspaceId === where.workspaceId &&
            r.kind === where.kind &&
            r.status === where.status &&
            r.nextAttemptAt > where.nextAttemptAt.gt
        )
      ),
  };

  const txClient = { kgAtom, $queryRaw, $executeRaw, contextOutboxEvent };
  const prisma = {
    // The convention upsert reads what the rule replaced; none did.
    atomConflict: { findFirst: () => Promise.resolve(null) },
    kgAtom,
    $queryRaw,
    $executeRaw,
    contextOutboxEvent,
    $transaction: (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: typeof txClient) => Promise<unknown>)(txClient)
        : Promise.all(arg as Array<Promise<unknown>>),
  };
  return { prisma, rows, lockKeys, outboxRows };
}

function setPrisma(kg: KnowledgeGraphService, prisma: unknown): void {
  (kg as unknown as { prisma: unknown }).prisma = prisma;
}

function callLoad(
  kg: KnowledgeGraphService,
  args: { workspaceId: string; spaceId: string | null }
): Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null> {
  return (
    kg as unknown as {
      loadScopeAtomsFromDb: (a: {
        workspaceId: string;
        spaceId: string | null;
      }) => Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null>;
    }
  ).loadScopeAtomsFromDb(args);
}

interface FakeSpaceManifest {
  schemaVersion: typeof KG_SCHEMA_VERSION;
  spaceId: string;
  updatedAt: string;
  atoms: ManifestEntry[];
}

function callMutateManifest(
  kg: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    writerType: string;
    mutator: (prev: FakeSpaceManifest | null) => {
      next: FakeSpaceManifest;
      atomWrites: Array<{ key: string; body: string }>;
      noChange?: boolean;
    };
  }
): Promise<void> {
  return (
    kg as unknown as { mutateManifest: (a: unknown) => Promise<void> }
  ).mutateManifest(args);
}

// ─── Atom builders (only the fields persistAtomsToDb / extractAtomBackRefs read) ───

const ISO = '2026-06-16T00:00:00.000Z';

function mk(
  partial: Partial<ManifestEntry> & { type: ManifestEntry['type']; id: string }
): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: 'ws1',
    tags: ['auth'],
    body: 'a body',
    confidence: 0.8,
    reverted: false,
    edges: [],
    created: ISO,
    lastAccessedAt: ISO,
    storeKey: `s3/${partial.id}`,
    ...partial,
  } as ManifestEntry;
}

type PersistArgs = {
  workspaceId: string;
  spaceId: string | null;
  prevAtoms: readonly ManifestEntry[];
  nextAtoms: readonly ManifestEntry[];
  forceIds?: ReadonlySet<string>;
  tx?: unknown;
};

function callPersist(
  kg: KnowledgeGraphService,
  args: PersistArgs
): Promise<void> {
  return (
    kg as unknown as { persistAtomsToDb: (a: PersistArgs) => Promise<void> }
  ).persistAtomsToDb(args);
}

function withPrisma(
  kg: KnowledgeGraphService,
  fake: ReturnType<typeof makeFakePrisma>
): void {
  (kg as unknown as { prisma: unknown }).prisma = fake.prisma;
}

// ─── Tests ───

describe('KnowledgeGraphService: kg_atoms shadow-write', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('persistAtomsToDb: prev→next delta', () => {
    it('upserts a brand-new atom', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [],
        nextAtoms: [
          mk({ type: 'run-outcome', id: 'ka_doc1', agentRunId: 'doc1' }),
        ],
      });

      expect(fake.upserts).toHaveLength(1);
      expect(fake.upserts[0].where.workspaceId_id).toEqual({
        workspaceId: 'ws1',
        id: 'ka_doc1',
      });
      expect(fake.upserts[0].create.type).toBe('run-outcome');
      expect(fake.upserts[0].create.spaceId).toBe('proj1');
      expect(fake.updateManys).toHaveLength(0);
      expect(fake.getTransactionCalls()).toBe(1);
    });

    it('upserts a changed atom', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [
          mk({
            type: 'run-outcome',
            id: 'ka_doc1',
            agentRunId: 'doc1',
            body: 'old',
          }),
        ],
        nextAtoms: [
          mk({
            type: 'run-outcome',
            id: 'ka_doc1',
            agentRunId: 'doc1',
            body: 'new',
          }),
        ],
      });

      expect(fake.upserts).toHaveLength(1);
      expect(fake.upserts[0].where.workspaceId_id.id).toBe('ka_doc1');
    });

    it('SKIPS an unchanged atom (no upsert, no transaction)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      const atom = mk({
        type: 'run-outcome',
        id: 'ka_doc1',
        agentRunId: 'doc1',
      });
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [atom],
        nextAtoms: [atom],
      });

      expect(fake.upserts).toHaveLength(0);
      expect(fake.updateManys).toHaveLength(0);
      expect(fake.getTransactionCalls()).toBe(0);
    });

    it('forceIds upserts an UNCHANGED atom (H2 heal: bypasses the delta-skip)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      // Identical prev/next would normally skip; the written id is force-upserted
      // so a retry re-creates a PG row that drifted out while the object store had it identical.
      const atom = mk({
        type: 'convention',
        id: 'ka_conv_x',
        conventionId: 'x',
      });
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: null,
        prevAtoms: [atom],
        nextAtoms: [atom],
        forceIds: new Set(['ka_conv_x']),
      });

      expect(fake.upserts).toHaveLength(1);
      expect(fake.upserts[0].where.workspaceId_id.id).toBe('ka_conv_x');
    });

    it('forceIds leaves NON-forced unchanged atoms delta-skipped (no fan-out)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      const written = mk({ type: 'convention', id: 'ka_w', conventionId: 'w' });
      const peer = mk({ type: 'convention', id: 'ka_peer', conventionId: 'p' });
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: null,
        prevAtoms: [written, peer],
        nextAtoms: [written, peer],
        forceIds: new Set(['ka_w']), // only the written atom is forced
      });

      // Only the forced atom is upserted; the identical peer stays skipped.
      expect(fake.upserts).toHaveLength(1);
      expect(fake.upserts[0].where.workspaceId_id.id).toBe('ka_w');
    });

    it('revokes an atom dropped from the manifest (reverted=true, not deleted)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [
          mk({ type: 'run-outcome', id: 'ka_gone', agentRunId: 'doc_gone' }),
        ],
        nextAtoms: [],
      });

      expect(fake.upserts).toHaveLength(0);
      expect(fake.updateManys).toHaveLength(1);
      expect(fake.updateManys[0].where.workspaceId).toBe('ws1');
      expect(fake.updateManys[0].where.id.in).toContain('ka_gone');
      expect(fake.updateManys[0].data.reverted).toBe(true);
    });

    it('runs ops on an injected tx, not this.prisma.$transaction', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      const txUpserts: UpsertCall[] = [];
      const txUpdateManys: UpdateManyCall[] = [];
      const tx = {
        kgAtom: {
          upsert: (args: UpsertCall) => {
            txUpserts.push(args);
            return Promise.resolve(args);
          },
          updateMany: (args: UpdateManyCall) => {
            txUpdateManys.push(args);
            return Promise.resolve(args);
          },
        },
      };

      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [
          mk({ type: 'run-outcome', id: 'ka_gone', agentRunId: 'doc_gone' }),
        ],
        nextAtoms: [
          mk({ type: 'run-outcome', id: 'ka_tx', agentRunId: 'doc_tx' }),
        ],
        tx,
      });

      // Upsert + revoke ran on the injected tx…
      expect(txUpserts).toHaveLength(1);
      expect(txUpserts[0].where.workspaceId_id.id).toBe('ka_tx');
      expect(txUpdateManys).toHaveLength(1);
      expect(txUpdateManys[0].where.id.in).toContain('ka_gone');
      // …and the service prisma was never touched (no self-transaction).
      expect(fake.getTransactionCalls()).toBe(0);
      expect(fake.upserts).toHaveLength(0);
      expect(fake.updateManys).toHaveLength(0);
    });
  });

  describe('persistAtomsToDb: the source-ACL mirror', () => {
    async function createFor(atom: ManifestEntry) {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [],
        nextAtoms: [atom],
      });
      return fake.upserts[0].create;
    }

    it('an UNSTAMPED atom spaces NULL: never a default visibility', async () => {
      const create = await createFor(mk({ type: 'convention', id: 'ka_u' }));

      expect(create.sourceVisibility).toBeNull();
      expect(create.aclVersion).toBeNull();
      expect(create.aclPrincipals).toEqual([]);
    });

    it('a STAMPED atom spaces every field verbatim from the body', async () => {
      const create = await createFor(
        mk({
          type: 'convention',
          id: 'ka_s',
          sourceVisibility: 'RESTRICTED',
          aclPrincipals: ['user_a', 'ws_b'],
          aclVersion: 7,
        })
      );

      expect(create.sourceVisibility).toBe('RESTRICTED');
      expect(create.aclPrincipals).toEqual(['user_a', 'ws_b']);
      expect(create.aclVersion).toBe(7);
    });

    it('re-stamping an existing atom is a CHANGE the delta gate lets through', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'proj1',
        prevAtoms: [mk({ type: 'convention', id: 'ka_b' })],
        nextAtoms: [
          mk({
            type: 'convention',
            id: 'ka_b',
            sourceVisibility: 'WORKSPACE',
            aclVersion: 1,
          }),
        ],
      });

      expect(fake.upserts).toHaveLength(1);
      expect(fake.upserts[0].update.sourceVisibility).toBe('WORKSPACE');
      expect(fake.upserts[0].update.aclVersion).toBe(1);
    });
  });

  describe('persistAtomsToDb: typed back-refs per atom type', () => {
    async function refsFor(atom: ManifestEntry, spaceId: string | null) {
      const kg = new KnowledgeGraphService({} as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId,
        prevAtoms: [],
        nextAtoms: [atom],
      });
      return fake.upserts[0].create;
    }

    it('convention → conventionId, workspace-scoped (spaceId null)', async () => {
      const create = await refsFor(
        mk({ type: 'convention', id: 'ka_c', conventionId: 'conv1' }),
        null
      );
      expect(create.conventionId).toBe('conv1');
      expect(create.spaceId).toBeNull();
    });

    it('fact / memory-chunk / run-outcome map their ids', async () => {
      expect(
        (
          await refsFor(
            mk({
              type: STORED_FACT_ATOM_TYPE,
              id: 'ka_tm',
              [STORED_FACT_ID_KEY]: 'tm1',
            }),
            null
          )
        ).factId
      ).toBe('tm1');
      expect(
        (
          await refsFor(
            mk({ type: 'memory-chunk', id: 'ka_mc', filePath: 'a/b.md' }),
            null
          )
        ).filePath
      ).toBe('a/b.md');
      const ro = await refsFor(
        mk({
          type: 'run-outcome',
          id: 'ka_ro',
          spaceId: 'proj1',
          agentRunId: 'run9',
        }),
        'proj1'
      );
      expect(ro.agentRunId).toBe('run9');
    });
  });

  describe('chokepoint wiring + split failure policy', () => {
    const conventionArgs = {
      conventionId: 'conv_wire',
      body: 'Always prefer named exports over default exports in this repo.',
      category: 'CODE_STYLE',
      scopeLevel: 'workspace',
      workspaceId: 'ws1',
    };

    it('upsertConventionAtom shadow-writes a workspace-scoped convention atom', async () => {
      const { s3 } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const fake = makeFakePrisma();
      withPrisma(kg, fake);

      await kg.upsertConventionAtom(conventionArgs);

      expect(fake.upserts).toHaveLength(1);
      expect(fake.upserts[0].where.workspaceId_id).toEqual({
        workspaceId: 'ws1',
        id: 'ka_conv_conv_wire',
      });
      expect(fake.upserts[0].create.type).toBe('convention');
      expect(fake.upserts[0].create.spaceId).toBeNull();
      expect(fake.upserts[0].create.conventionId).toBe('conv_wire');
    });

    it('convention upsert RETHROWS a PG failure (H1): the object store stands, outbox retries', async () => {
      const { s3, conditionalWrites } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const fake = makeFakePrisma({ failTransaction: true });
      withPrisma(kg, fake);

      // Outbox-backed writer: the PG failure must SURFACE so dispatch leaves the
      // row PENDING and retries until kg_atoms has the row.
      await expect(kg.upsertConventionAtom(conventionArgs)).rejects.toThrow(
        /pg down/
      );

      // object-store manifest write still happened (source-of-record committed)…
      expect(conditionalWrites).toHaveLength(1);
      // …and the failure was counted before being rethrown.
      expect(counter).toHaveBeenCalledWith(
        'kg.pg_shadow_write.failures',
        expect.objectContaining({ writerType: 'convention-upsert' })
      );
    });

    it('memory-chunk upsert SWALLOWS a PG failure: direct callers never break', async () => {
      const { s3, conditionalWrites } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const fake = makeFakePrisma({ failTransaction: true });
      withPrisma(kg, fake);

      await expect(
        kg.upsertMemoryChunkAtoms({
          workspaceId: 'ws1',
          scope: 'workspace',
          fileName: 'NOTES.md',
          filePath: 'notes/NOTES.md',
          content:
            'This is a sufficiently long memory chunk body so the chunker ' +
            'produces at least one atom for the shadow-write path to space.',
        })
      ).resolves.toBeUndefined();

      expect(conditionalWrites).toHaveLength(1);
      expect(counter).toHaveBeenCalledWith(
        'kg.pg_shadow_write.failures',
        expect.objectContaining({ writerType: 'memory-chunk-upsert' })
      );
    });
  });

  describe('loadScopeAtomsFromDb: raw-PG write-path loader', () => {
    async function seed(
      kg: KnowledgeGraphService,
      spaceId: string | null,
      nextAtoms: ManifestEntry[],
      prevAtoms: ManifestEntry[] = []
    ): Promise<void> {
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId,
        prevAtoms,
        nextAtoms,
      });
    }

    it('round-trips every live atom type for a scope, edges intact', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      // One atom per space-scoped writer-output type, including one carrying
      // persisted intra-scope edges (the field a naive loader could drop).
      const space = [
        mk({
          type: 'run-outcome',
          id: 'ka_task',
          spaceId: 'p1',
          edges: [
            {
              targetId: 'ka_doc',
              type: 'tag-overlap',
              weight: 0.5,
              createdAt: ISO,
            },
          ],
        }),
        mk({
          type: 'run-outcome',
          id: 'ka_doc',
          spaceId: 'p1',
          agentRunId: 'd1',
        }),
        mk({
          type: 'run-outcome',
          id: 'ka_ro',
          spaceId: 'p1',
          agentRunId: 'r1',
        }),
      ];
      await seed(kg, 'p1', space);

      const loaded = await callLoad(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
      });
      expect(loaded).not.toBeNull();
      expect(loaded?.atoms.map((a) => a.id).sort()).toEqual([
        'ka_doc',
        'ka_ro',
        'ka_task',
      ]);
      const byId = new Map(loaded?.atoms.map((a) => [a.id, a]));
      for (const fixture of space) {
        expect(byId.get(fixture.id)).toEqual(fixture);
      }
    });

    it('EXCLUDES atoms dropped from the manifest (reverted=true)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      const a = mk({
        type: 'run-outcome',
        id: 'ka_keep',
        spaceId: 'p1',
        agentRunId: 'd1',
      });
      const b = mk({
        type: 'run-outcome',
        id: 'ka_drop',
        spaceId: 'p1',
        agentRunId: 'd2',
      });
      await seed(kg, 'p1', [a, b]); // both live
      await seed(kg, 'p1', [a], [a, b]); // b dropped → revoked (reverted=true)

      const loaded = await callLoad(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
      });
      expect(loaded?.atoms.map((x) => x.id)).toEqual(['ka_keep']);
    });

    it('isolates workspace (spaceId null) from space scope', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await seed(kg, null, [
        mk({ type: 'convention', id: 'ka_conv', conventionId: 'c1' }),
      ]);
      await seed(kg, 'p1', [
        mk({
          type: 'run-outcome',
          id: 'ka_doc',
          spaceId: 'p1',
          agentRunId: 'd1',
        }),
      ]);

      const ws = await callLoad(kg, { workspaceId: 'ws1', spaceId: null });
      const proj = await callLoad(kg, { workspaceId: 'ws1', spaceId: 'p1' });
      expect(ws?.atoms.map((a) => a.id)).toEqual(['ka_conv']);
      expect(proj?.atoms.map((a) => a.id)).toEqual(['ka_doc']);
    });

    it('orders atoms by atomCreatedAt asc, then id', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      // Seeded in REVERSE creation order; the loader must sort them ascending.
      await seed(kg, 'p1', [
        mk({
          type: 'run-outcome',
          id: 'ka_late',
          spaceId: 'p1',
          agentRunId: 'd_late',
          created: '2026-03-01T00:00:00.000Z',
        }),
        mk({
          type: 'run-outcome',
          id: 'ka_early',
          spaceId: 'p1',
          agentRunId: 'd_early',
          created: '2026-01-01T00:00:00.000Z',
        }),
      ]);

      const loaded = await callLoad(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
      });
      expect(loaded?.atoms.map((a) => a.id)).toEqual(['ka_early', 'ka_late']);
    });

    it('returns null for a cold scope (no live atoms)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      expect(
        await callLoad(kg, { workspaceId: 'ws1', spaceId: 'p_empty' })
      ).toBeNull();
    });
  });

  describe('PG-truth write branch', () => {
    const conventionArgs = {
      conventionId: 'conv_pg',
      body: 'Always prefer named exports over default exports in this repo.',
      category: 'CODE_STYLE',
      scopeLevel: 'workspace',
      workspaceId: 'ws1',
    };

    // PG source-of-truth ON for this describe (the jest bootstrap pins it OFF).
    beforeEach(() => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    });
    afterEach(() => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
    });

    it('PG on (space): commits to PG, visible to a PG read, no object-store CAS', async () => {
      const { s3, conditionalWrites } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      const atom = mk({
        type: 'run-outcome',
        id: 'ka_pg',
        spaceId: 'p1',
        agentRunId: 'd1',
      });
      await callMutateManifest(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
        writerType: 'doc-upsert',
        mutator: (prev) => ({
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            spaceId: 'p1',
            updatedAt: ISO,
            atoms: [...(prev?.atoms ?? []), atom],
          },
          atomWrites: [{ key: 'x/atoms/ka_pg.md', body: '# doc' }],
        }),
      });

      // Authoritative PG write is visible to the very next PG read…
      const loaded = await callLoad(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
      });
      expect(loaded?.atoms.map((a) => a.id)).toEqual(['ka_pg']);
      // …the object store was never written on the hot path (DR projection is async)…
      expect(conditionalWrites).toHaveLength(0);
      // …and the per-scope advisory lock was acquired with the scope key.
      expect(store.lockKeys).toContain('ws1:p1');
    });

    it('PG on (workspace): convention commits to PG, no object-store CAS', async () => {
      const { s3, conditionalWrites } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await kg.upsertConventionAtom(conventionArgs);

      const loaded = await callLoad(kg, {
        workspaceId: 'ws1',
        spaceId: null,
      });
      expect(
        loaded?.atoms.some(
          (a) => a.type === 'convention' && a.conventionId === 'conv_pg'
        )
      ).toBe(true);
      expect(conditionalWrites).toHaveLength(0);
      expect(store.lockKeys).toContain('ws1:_workspace');
    });

    it('kill-switch (KG_PG_SOURCE_OF_TRUTH=false): keeps the store-truth path, no lock', async () => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
      const { s3, conditionalWrites } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await kg.upsertConventionAtom(conventionArgs);

      // store-truth path ran (manifest CAS) and the PG advisory lock never fired.
      expect(conditionalWrites).toHaveLength(1);
      expect(store.lockKeys).toHaveLength(0);
    });

    it('PG on: a PG write failure surfaces and rolls back, never swallowed', async () => {
      const { s3 } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore({ failPersist: true });
      setPrisma(kg, store.prisma);

      await expect(kg.upsertConventionAtom(conventionArgs)).rejects.toThrow(
        /pg down/
      );
      // Nothing half-written: the failing upsert rejected before persisting.
      expect(store.rows.size).toBe(0);
    });
  });

  describe('object-store DR projection enqueue', () => {
    const conventionArgs = {
      conventionId: 'conv_dr',
      body: 'Always prefer named exports over default exports in this repo.',
      category: 'CODE_STYLE',
      scopeLevel: 'workspace',
      workspaceId: 'ws1',
    };

    // PG source-of-truth ON for this describe (the jest bootstrap pins it OFF).
    beforeEach(() => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    });
    afterEach(() => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
    });

    it('PG on (space): a committed write enqueues an STORE_MANIFEST_SPACE row atomically', async () => {
      const { s3 } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await callMutateManifest(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
        writerType: 'doc-upsert',
        mutator: (prev) => ({
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            spaceId: 'p1',
            updatedAt: ISO,
            atoms: [
              ...(prev?.atoms ?? []),
              mk({
                type: 'run-outcome',
                id: 'ka_dr',
                spaceId: 'p1',
                agentRunId: 'd1',
              }),
            ],
          },
          atomWrites: [{ key: 's3/ka_dr', body: '# doc' }],
        }),
      });

      expect(store.outboxRows).toHaveLength(1);
      expect(store.outboxRows[0]).toMatchObject({
        workspaceId: 'ws1',
        kind: 'STORE_MANIFEST_SPACE',
        payload: { spaceId: 'p1' },
      });
    });

    it('PG on (workspace): enqueue payload.spaceId is null', async () => {
      const { s3 } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await kg.upsertConventionAtom(conventionArgs);

      const projections = store.outboxRows.filter(
        (r) => r.kind === 'STORE_MANIFEST_SPACE'
      );
      expect(projections).toHaveLength(1);
      expect(projections[0].payload.spaceId).toBeNull();
    });

    it('PG on but noChange: enqueues nothing (no write, nothing to space)', async () => {
      const { s3 } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await callMutateManifest(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
        writerType: 'doc-upsert',
        mutator: (prev) => ({
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            spaceId: 'p1',
            updatedAt: ISO,
            atoms: prev?.atoms ?? [],
          },
          atomWrites: [],
          noChange: true,
        }),
      });

      expect(store.outboxRows).toHaveLength(0);
    });

    it('kill-switch: the store-truth path enqueues no projection', async () => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
      const { s3 } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);

      await kg.upsertConventionAtom(conventionArgs);

      expect(
        store.outboxRows.filter((r) => r.kind === 'STORE_MANIFEST_SPACE')
      ).toHaveLength(0);
    });
  });

  describe('serve touch reads PG; governance writes defer their projection', () => {
    beforeEach(() => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    });
    afterEach(() => {
      process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
    });

    const NINE_MINUTES_MS = 9 * 60 * 1000;

    type Store = ReturnType<typeof makeFakeKgStore>;
    const bodyOf = (
      store: Store,
      id: string
    ): { lastServedAt?: string; conventionId?: string } =>
      store.rows.get(`ws1::${id}`)?.body as unknown as {
        lastServedAt?: string;
        conventionId?: string;
      };
    const projections = (store: Store) =>
      store.outboxRows.filter((r) => r.kind === 'STORE_MANIFEST_SPACE');

    async function seedConvention(
      kg: KnowledgeGraphService,
      store: Store,
      conventionId: string
    ): Promise<string> {
      await kg.upsertConventionAtom({
        conventionId,
        body: `Rule ${conventionId}: prefer named exports in this repo.`,
        category: 'CODE_STYLE',
        scopeLevel: 'workspace',
        workspaceId: 'ws1',
      });
      const row = [...store.rows.values()].find(
        (r) =>
          (r.body as unknown as { conventionId?: string }).conventionId ===
          conventionId
      );
      if (!row) throw new Error(`seed failed for ${conventionId}`);
      return row.id;
    }

    async function seedSpaceAtom(
      kg: KnowledgeGraphService,
      spaceId: string,
      id: string
    ): Promise<void> {
      await callMutateManifest(kg, {
        workspaceId: 'ws1',
        spaceId,
        writerType: 'doc-upsert',
        mutator: (prev) => ({
          next: {
            schemaVersion: KG_SCHEMA_VERSION,
            spaceId,
            updatedAt: ISO,
            atoms: [
              ...(prev?.atoms ?? []),
              mk({
                type: 'run-outcome',
                id,
                spaceId,
                agentRunId: `run_${id}`,
              }),
            ],
          },
          atomWrites: [{ key: `s3/${id}`, body: '# doc' }],
        }),
      });
    }

    it('stamps a served workspace rule in PG without reading any object-store manifest', async () => {
      const fakeStore = makeFakeStore();
      const kg = new KnowledgeGraphService(fakeStore.s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);
      const id = await seedConvention(kg, store, 'conv_served');
      const storeReads = jest.spyOn(fakeStore.s3, 'getObjectWithEtag');

      await kg.recordSuccessfulInjection({ workspaceId: 'ws1', atomIds: [id] });

      expect(storeReads).not.toHaveBeenCalled();
      expect(bodyOf(store, id).lastServedAt).toBeDefined();
    });

    it("stamps a served space rule in its own scope and leaves another space's alone", async () => {
      const fakeStore = makeFakeStore();
      const kg = new KnowledgeGraphService(fakeStore.s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);
      await seedSpaceAtom(kg, 'p1', 'ka_run_p1');
      await seedSpaceAtom(kg, 'p2', 'ka_run_p2');
      const storeReads = jest.spyOn(fakeStore.s3, 'getObjectWithEtag');

      await kg.recordSuccessfulInjection({
        workspaceId: 'ws1',
        spaceId: 'p1',
        atomIds: ['ka_run_p1', 'ka_run_p2'],
      });

      expect(storeReads).not.toHaveBeenCalled();
      expect(bodyOf(store, 'ka_run_p1').lastServedAt).toBeDefined();
      expect(bodyOf(store, 'ka_run_p2').lastServedAt).toBeUndefined();
    });

    it('governance writes share ONE deferred projection; a content write still spaces at once', async () => {
      const fakeStore = makeFakeStore();
      const kg = new KnowledgeGraphService(fakeStore.s3 as never);
      const store = makeFakeKgStore();
      setPrisma(kg, store.prisma);
      const first = await seedConvention(kg, store, 'conv_first');
      const second = await seedConvention(kg, store, 'conv_second');
      const seeded = projections(store).length;

      // Two serve touches, each a committed governance-only write.
      await kg.recordSuccessfulInjection({
        workspaceId: 'ws1',
        atomIds: [first],
      });
      await kg.recordSuccessfulInjection({
        workspaceId: 'ws1',
        atomIds: [second],
      });

      expect(bodyOf(store, first).lastServedAt).toBeDefined();
      expect(bodyOf(store, second).lastServedAt).toBeDefined();
      const deferred = projections(store).slice(seeded);
      expect(deferred).toHaveLength(1);
      expect(deferred[0].payload.spaceId).toBeNull();
      expect(deferred[0].nextAttemptAt.getTime()).toBeGreaterThan(
        Date.now() + NINE_MINUTES_MS
      );

      // A content write is not held behind it.
      await seedConvention(kg, store, 'conv_third');
      const afterContent = projections(store).slice(seeded + 1);
      expect(afterContent).toHaveLength(1);
      expect(afterContent[0].nextAttemptAt.getTime()).toBeLessThanOrEqual(
        Date.now()
      );
    });
  });

  describe('spaceScopeToStore: PG→store DR rebuild', () => {
    async function seed(
      kg: KnowledgeGraphService,
      spaceId: string | null,
      atoms: ManifestEntry[]
    ): Promise<void> {
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId,
        prevAtoms: [],
        nextAtoms: atoms,
      });
    }

    function space(
      kg: KnowledgeGraphService,
      args: { workspaceId: string; spaceId: string | null }
    ): Promise<void> {
      return (
        kg as unknown as {
          spaceScopeToStore: (a: {
            workspaceId: string;
            spaceId: string | null;
          }) => Promise<void>;
        }
      ).spaceScopeToStore(args);
    }

    it('rebuilds the space manifest blob + each atom .md from PG, byte-identical', async () => {
      const { s3, store: s3store } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const db = makeFakeKgStore();
      setPrisma(kg, db.prisma);

      const atoms = [
        mk({
          type: 'run-outcome',
          id: 'ka_a',
          spaceId: 'p1',
          storeKey: 's3/ka_a',
        }),
        mk({
          type: 'run-outcome',
          id: 'ka_b',
          spaceId: 'p1',
          storeKey: 's3/ka_b',
        }),
      ];
      await seed(kg, 'p1', atoms);

      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      // Manifest blob written to the space key, carrying both live atoms.
      const manifestKey = KG_STORE_PATHS.manifest('ws1', 'p1');
      const manifestBody = s3store.get(manifestKey)?.body;
      expect(manifestBody).toBeDefined();
      const manifest = JSON.parse(manifestBody as string);
      expect(manifest.spaceId).toBe('p1');
      expect(manifest.schemaVersion).toBe(KG_SCHEMA_VERSION);
      expect(manifest.atoms.map((a: ManifestEntry) => a.id).sort()).toEqual([
        'ka_a',
        'ka_b',
      ]);

      // Each atom .md is the same serializer output the live write path produced.
      for (const atom of atoms) {
        expect(s3store.get(atom.storeKey)?.body).toBe(
          kg.serializeAtomFile(atom)
        );
      }
    });

    it('tags every DR write so the bucket keeps its old versions 7 days, not 90', async () => {
      const { s3, uploads, uploadTags } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const db = makeFakeKgStore();
      setPrisma(kg, db.prisma);
      await seed(kg, 'p1', [
        mk({
          type: 'run-outcome',
          id: 'ka_a',
          spaceId: 'p1',
          storeKey: 's3/ka_a',
        }),
      ]);

      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      // The manifest and the atom .md, both tagged. The tag is what the
      // lifecycle rule in infra/environments/prod/main.tf filters on.
      expect(uploads).toEqual(
        expect.arrayContaining([
          KG_STORE_PATHS.manifest('ws1', 'p1'),
          's3/ka_a',
        ])
      );
      for (const key of uploads) {
        expect(uploadTags.get(key)).toEqual({
          'harbor-retention': 'kg-dr-projection',
        });
      }
    });

    it('workspace scope (spaceId null) writes the workspace manifest key', async () => {
      const { s3, store: s3store } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const db = makeFakeKgStore();
      setPrisma(kg, db.prisma);

      await seed(kg, null, [
        mk({
          type: 'convention',
          id: 'ka_c',
          conventionId: 'c1',
          storeKey: 's3/ka_c',
        }),
      ]);

      await space(kg, { workspaceId: 'ws1', spaceId: null });

      const manifestKey = KG_STORE_PATHS.workspaceManifest('ws1');
      const manifest = JSON.parse(s3store.get(manifestKey)?.body as string);
      expect(manifest.workspaceId).toBe('ws1');
      expect(manifest.atoms.map((a: ManifestEntry) => a.id)).toEqual(['ka_c']);
      expect(s3store.get('s3/ka_c')?.body).toBeDefined();
    });

    it('a cold/fully-revoked scope spaces an empty manifest', async () => {
      const { s3, store: s3store } = makeFakeStore();
      const kg = new KnowledgeGraphService(s3 as never);
      const db = makeFakeKgStore();
      setPrisma(kg, db.prisma);

      await space(kg, { workspaceId: 'ws1', spaceId: 'p_empty' });

      const manifestKey = KG_STORE_PATHS.manifest('ws1', 'p_empty');
      const manifest = JSON.parse(s3store.get(manifestKey)?.body as string);
      expect(manifest.atoms).toEqual([]);
    });
  });

  describe('spaceScopeToStore: incremental rebuild', () => {
    function space(
      kg: KnowledgeGraphService,
      args: { workspaceId: string; spaceId: string | null }
    ): Promise<void> {
      return (
        kg as unknown as {
          spaceScopeToStore: (a: {
            workspaceId: string;
            spaceId: string | null;
          }) => Promise<void>;
        }
      ).spaceScopeToStore(args);
    }

    function atomKeys(uploads: string[]): string[] {
      return uploads.filter((key) => !key.endsWith('_manifest.json'));
    }

    async function seedScope(
      kg: KnowledgeGraphService,
      atoms: ManifestEntry[]
    ): Promise<void> {
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
        prevAtoms: [],
        nextAtoms: atoms,
      });
    }

    const threeAtoms = (body: string): ManifestEntry[] =>
      ['ka_x', 'ka_y', 'ka_z'].map((id) =>
        mk({
          type: 'run-outcome',
          id,
          spaceId: 'p1',
          storeKey: `s3/${id}`,
          body,
        })
      );

    it('re-projecting an unchanged scope rewrites the manifest and no atom', async () => {
      const fake = makeFakeStore();
      const kg = new KnowledgeGraphService(fake.s3 as never);
      setPrisma(kg, makeFakeKgStore().prisma);
      await seedScope(kg, threeAtoms('a body'));

      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });
      expect(atomKeys(fake.uploads)).toHaveLength(3); // the first projection is a full build
      fake.uploads.length = 0;

      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      expect(atomKeys(fake.uploads)).toEqual([]);
      expect(fake.uploads).toEqual([KG_STORE_PATHS.manifest('ws1', 'p1')]);
    });

    it('only the atom whose content changed is re-uploaded', async () => {
      const fake = makeFakeStore();
      const kg = new KnowledgeGraphService(fake.s3 as never);
      setPrisma(kg, makeFakeKgStore().prisma);
      const atoms = threeAtoms('a body');
      await seedScope(kg, atoms);
      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });
      fake.uploads.length = 0;

      const edited = atoms.map((a) =>
        a.id === 'ka_y'
          ? ({ ...a, body: 'rewritten body' } as ManifestEntry)
          : a
      );
      await callPersist(kg, {
        workspaceId: 'ws1',
        spaceId: 'p1',
        prevAtoms: atoms,
        nextAtoms: edited,
      });
      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      expect(atomKeys(fake.uploads)).toEqual(['s3/ka_y']);
      expect(fake.store.get('s3/ka_y')?.body).toContain('rewritten body');
    });

    it('a corrupt manifest rebuilds the whole scope instead of trusting it', async () => {
      const fake = makeFakeStore();
      const kg = new KnowledgeGraphService(fake.s3 as never);
      setPrisma(kg, makeFakeKgStore().prisma);
      await seedScope(kg, threeAtoms('a body'));
      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      // Whatever is there cannot be read as a manifest, so nothing in the object store can be
      // assumed current. The safe direction is redundant work, not a stale copy.
      fake.store.set(KG_STORE_PATHS.manifest('ws1', 'p1'), {
        body: 'not json{',
        etag: 'etag_corrupt',
      });
      fake.uploads.length = 0;

      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      expect(atomKeys(fake.uploads).sort()).toEqual([
        's3/ka_x',
        's3/ka_y',
        's3/ka_z',
      ]);
    });

    it('holds the fan-out to a bound however many atoms the scope has', async () => {
      const fake = makeFakeStore();
      const kg = new KnowledgeGraphService(fake.s3 as never);
      setPrisma(kg, makeFakeKgStore().prisma);
      await seedScope(
        kg,
        Array.from({ length: 60 }, (_, i) =>
          mk({
            type: 'run-outcome',
            id: `ka_${i}`,
            spaceId: 'p1',
            storeKey: `s3/ka_${i}`,
          })
        )
      );

      await space(kg, { workspaceId: 'ws1', spaceId: 'p1' });

      expect(atomKeys(fake.uploads)).toHaveLength(60);
      // The unbounded `Promise.all` this replaced peaked at 60 here, and at 441
      // in production.
      expect(fake.peakConcurrency()).toBeLessThanOrEqual(8);
    });

    it('a failed atom upload throws, so the outbox row stays PENDING and no manifest claims it', async () => {
      const fake = makeFakeStore();
      const kg = new KnowledgeGraphService(fake.s3 as never);
      setPrisma(kg, makeFakeKgStore().prisma);
      await seedScope(kg, threeAtoms('a body'));
      fake.failUploads((key) => key === 's3/ka_y');

      await expect(
        space(kg, { workspaceId: 'ws1', spaceId: 'p1' })
      ).rejects.toThrow(/s3 down/);

      expect(
        fake.store.get(KG_STORE_PATHS.manifest('ws1', 'p1'))
      ).toBeUndefined();
    });
  });
});
