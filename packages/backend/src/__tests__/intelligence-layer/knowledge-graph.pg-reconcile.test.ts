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
  type ConventionManifestEntry,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { gauge } from '@/lib/utils/metrics.util';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const ISO = '2026-06-18T00:00:00.000Z';

function convAtom(id: string, reverted = false): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    id,
    workspaceId: 'ws1',
    type: 'convention',
    conventionId: id.replace('ka_conv_', ''),
    tags: ['x'],
    body: 'b',
    confidence: 0.85,
    reverted,
    edges: [],
    created: ISO,
    lastAccessedAt: ISO,
    lastReinforcedAt: ISO,
    storeKey: `s3/${id}`,
  } as ConventionManifestEntry;
}

/** Fake object store holding only the workspace manifest GET the reconcile reads. */
function makeFakeStore(manifest: WorkspaceKnowledgeManifest | null) {
  return {
    getObjectWithEtag: (key: string) => {
      if (manifest && key === KG_STORE_PATHS.workspaceManifest('ws1')) {
        return Promise.resolve({
          body: Buffer.from(JSON.stringify(manifest), 'utf-8'),
          etag: 'etag1',
        });
      }
      return Promise.resolve(null);
    },
  };
}

interface PgRow {
  id: string;
  reverted: boolean;
}

function makeFakePrisma(opts: {
  wsRows: PgRow[];
  counts?: Partial<{
    convention: number;
    skill: number;
    fact: number;
    convAtoms: number;
    skillAtoms: number;
    tmAtoms: number;
  }>;
}) {
  const upserts: Array<{ id: string }> = [];
  const updateManys: Array<{ ids: string[]; reverted?: boolean }> = [];
  const c = opts.counts ?? {};
  const prisma = {
    kgAtom: {
      findMany: (args: { where: { spaceId: string | null } }) =>
        // Only workspace-scope (spaceId null) is queried in these tests.
        Promise.resolve(args.where.spaceId === null ? opts.wsRows : []),
      upsert: (args: { where: { workspaceId_id: { id: string } } }) => {
        upserts.push({ id: args.where.workspaceId_id.id });
        return Promise.resolve(args);
      },
      updateMany: (args: {
        where: { id: { in: string[] } };
        data: { reverted?: boolean };
      }) => {
        updateManys.push({
          ids: args.where.id.in,
          reverted: args.data.reverted,
        });
        return Promise.resolve({ count: args.where.id.in.length });
      },
      count: (args: { where: { type?: string } }) => {
        if (args.where.type === 'convention')
          return Promise.resolve(c.convAtoms ?? 0);
        if (args.where.type === 'skill')
          return Promise.resolve(c.skillAtoms ?? 0);
        return Promise.resolve(c.tmAtoms ?? 0);
      },
    },
    convention: { count: () => Promise.resolve(c.convention ?? 0) },
    skill: { count: () => Promise.resolve(c.skill ?? 0) },
    fact: { count: () => Promise.resolve(c.fact ?? 0) },
    $transaction: (ops: Array<Promise<unknown>>) => Promise.all(ops),
  };
  return { prisma, upserts, updateManys };
}

function wire(kg: KnowledgeGraphService, prisma: unknown): void {
  (kg as unknown as { prisma: unknown }).prisma = prisma;
}

function manifest(atoms: WorkspaceManifestEntry[]): WorkspaceKnowledgeManifest {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: 'ws1',
    updatedAt: ISO,
    atoms,
  };
}

describe('reconcileWorkspaceToDb: store→PG id-diff backstop', () => {
  // The legacy forward direction runs with the kill-switch engaged (bootstrap
  // default); pinned here so describe order can't leak the inverse setting in.
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
  });

  it('re-spaces an atom present in the object store but missing from kg_atoms', async () => {
    const s3 = makeFakeStore(
      manifest([
        convAtom('ka_conv_a'),
        convAtom('ka_conv_b'),
        convAtom('ka_conv_c'),
      ])
    );
    const kg = new KnowledgeGraphService(s3 as never);
    const fake = makeFakePrisma({
      wsRows: [
        { id: 'ka_conv_a', reverted: false },
        { id: 'ka_conv_b', reverted: false },
      ],
    });
    wire(kg, fake.prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(1);
    expect(fake.upserts.map((u) => u.id)).toEqual(['ka_conv_c']);
    expect(fake.updateManys).toHaveLength(0);
  });

  it('revokes an active PG row the manifest no longer lists', async () => {
    const s3 = makeFakeStore(manifest([convAtom('ka_conv_a')]));
    const kg = new KnowledgeGraphService(s3 as never);
    const fake = makeFakePrisma({
      wsRows: [
        { id: 'ka_conv_a', reverted: false },
        { id: 'ka_conv_stale', reverted: false }, // not in manifest → revoke
      ],
    });
    wire(kg, fake.prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.extraRevokes).toBe(1);
    expect(fake.updateManys).toHaveLength(1);
    expect(fake.updateManys[0].ids).toEqual(['ka_conv_stale']);
    expect(fake.updateManys[0].reverted).toBe(true);
    expect(fake.upserts).toHaveLength(0);
  });

  it('an in-sync workspace issues zero heal writes', async () => {
    const s3 = makeFakeStore(
      manifest([convAtom('ka_conv_a'), convAtom('ka_conv_b')])
    );
    const kg = new KnowledgeGraphService(s3 as never);
    const fake = makeFakePrisma({
      wsRows: [
        { id: 'ka_conv_a', reverted: false },
        { id: 'ka_conv_b', reverted: false },
      ],
    });
    wire(kg, fake.prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(0);
    expect(res.extraRevokes).toBe(0);
    expect(fake.upserts).toHaveLength(0);
    expect(fake.updateManys).toHaveLength(0);
  });

  it('emits the semantic drift gauge (active conventions − atoms)', async () => {
    const s3 = makeFakeStore(manifest([convAtom('ka_conv_a')]));
    const kg = new KnowledgeGraphService(s3 as never);
    const fake = makeFakePrisma({
      wsRows: [{ id: 'ka_conv_a', reverted: false }],
      counts: { convention: 25, convAtoms: 24 },
    });
    wire(kg, fake.prisma);

    await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(gauge).toHaveBeenCalledWith(
      'kg.pg_drift.convention_count_delta',
      1,
      expect.objectContaining({ workspaceId: 'ws1' })
    );
  });

  it('skips heal when the manifest is absent (no mass-revoke on a read glitch)', async () => {
    const s3 = makeFakeStore(null); // manifest GET returns null
    const kg = new KnowledgeGraphService(s3 as never);
    const fake = makeFakePrisma({
      wsRows: [{ id: 'ka_conv_a', reverted: false }],
    });
    wire(kg, fake.prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(0);
    expect(res.extraRevokes).toBe(0);
    expect(fake.upserts).toHaveLength(0);
    expect(fake.updateManys).toHaveLength(0);
  });
});

/** object-store fake that serves the workspace manifest target + records every upload. */
function makeFlippedStore(seedManifest: WorkspaceKnowledgeManifest | null) {
  const store = new Map<string, string>();
  if (seedManifest) {
    store.set(
      KG_STORE_PATHS.workspaceManifest('ws1'),
      JSON.stringify(seedManifest)
    );
  }
  const uploads: string[] = [];
  return {
    s3: {
      getObjectWithEtag: (key: string) => {
        const body = store.get(key);
        return Promise.resolve(
          body ? { body: Buffer.from(body, 'utf-8'), etag: 'e1' } : null
        );
      },
      uploadFile: ({ key, body }: { key: string; body: Buffer }) => {
        uploads.push(key);
        store.set(key, body.toString('utf-8'));
        return Promise.resolve();
      },
    },
    store,
    uploads,
  };
}

/** Flipped (PG-truth) prisma: the cutover flag is ON, kg_atoms is the source. */
function makeFlippedPrisma(wsAtoms: ManifestEntry[]) {
  const rows = wsAtoms.map((atom) => ({
    id: atom.id,
    workspaceId: 'ws1',
    spaceId: null as string | null,
    reverted: false,
    body: atom,
    atomCreatedAt: new Date(atom.created),
    updatedAt: new Date(ISO),
  }));
  const writes = { upserts: 0, updateManys: 0 };
  const prisma = {
    kgAtom: {
      findMany: (args: { where: { spaceId: string | null } }) =>
        Promise.resolve(args.where.spaceId === null ? rows : []),
      upsert: () => {
        writes.upserts += 1;
        return Promise.resolve({});
      },
      updateMany: () => {
        writes.updateManys += 1;
        return Promise.resolve({ count: 0 });
      },
    },
  };
  return { prisma, writes };
}

describe('reconcileWorkspaceToDb: store←PG inverse, with PG as the source of truth', () => {
  // PG source-of-truth ON, so reconcile takes the store←PG direction.
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
  });
  afterEach(() => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
  });

  it('re-spaces a scope whose object-store manifest is BEHIND PG (missing atoms)', async () => {
    // PG has a,b,c; the object store only has a → the object store is behind by 2.
    const s3 = makeFlippedStore(manifest([convAtom('ka_conv_a')]));
    const kg = new KnowledgeGraphService(s3.s3 as never);
    const { prisma } = makeFlippedPrisma([
      convAtom('ka_conv_a'),
      convAtom('ka_conv_b'),
      convAtom('ka_conv_c'),
    ]);
    wire(kg, prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(2); // b, c missing from the object store
    expect(res.extraRevokes).toBe(0);
    const projected = JSON.parse(
      s3.store.get(KG_STORE_PATHS.workspaceManifest('ws1')) as string
    );
    expect(projected.atoms.map((a: ManifestEntry) => a.id).sort()).toEqual([
      'ka_conv_a',
      'ka_conv_b',
      'ka_conv_c',
    ]);
  });

  it('re-spaces a scope whose object-store manifest is STALE (extra atoms PG dropped)', async () => {
    const s3 = makeFlippedStore(
      manifest([convAtom('ka_conv_a'), convAtom('ka_conv_stale')])
    );
    const kg = new KnowledgeGraphService(s3.s3 as never);
    const { prisma } = makeFlippedPrisma([convAtom('ka_conv_a')]);
    wire(kg, prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(0);
    expect(res.extraRevokes).toBe(1); // stale id in the object store, not in PG
    const projected = JSON.parse(
      s3.store.get(KG_STORE_PATHS.workspaceManifest('ws1')) as string
    );
    expect(projected.atoms.map((a: ManifestEntry) => a.id)).toEqual([
      'ka_conv_a',
    ]);
  });

  it('an in-sync flipped workspace writes nothing to the object store', async () => {
    const s3 = makeFlippedStore(
      manifest([convAtom('ka_conv_a'), convAtom('ka_conv_b')])
    );
    const kg = new KnowledgeGraphService(s3.s3 as never);
    const { prisma } = makeFlippedPrisma([
      convAtom('ka_conv_a'),
      convAtom('ka_conv_b'),
    ]);
    wire(kg, prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(0);
    expect(res.extraRevokes).toBe(0);
    expect(s3.uploads).toHaveLength(0); // no re-projection
  });

  it('FOOTGUN GUARD: the inverse path never writes PG (no clobber by stale the object store)', async () => {
    // the object store is badly stale (empty) vs a PG with atoms. The PG←store path would revoke
    // every PG row here; the inverse path must instead re-space the object store and leave PG
    // untouched.
    const s3 = makeFlippedStore(null); // the object store has no manifest at all
    const kg = new KnowledgeGraphService(s3.s3 as never);
    const { prisma, writes } = makeFlippedPrisma([
      convAtom('ka_conv_a'),
      convAtom('ka_conv_b'),
    ]);
    wire(kg, prisma);

    const res = await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(res.missingUpserts).toBe(2); // both PG atoms absent from the object store
    expect(writes.upserts).toBe(0);
    expect(writes.updateManys).toBe(0); // ← PG never mutated
    // the object store was healed forward instead.
    const projected = JSON.parse(
      s3.store.get(KG_STORE_PATHS.workspaceManifest('ws1')) as string
    );
    expect(projected.atoms).toHaveLength(2);
  });

  it('emits the DR-lag drift gauges (kg.store_dr.*) not the forward pg_drift gauges', async () => {
    const s3 = makeFlippedStore(manifest([convAtom('ka_conv_a')]));
    const kg = new KnowledgeGraphService(s3.s3 as never);
    const { prisma } = makeFlippedPrisma([
      convAtom('ka_conv_a'),
      convAtom('ka_conv_b'),
    ]);
    wire(kg, prisma);

    await kg.reconcileWorkspaceToDb({
      workspaceId: 'ws1',
      includeSpaces: false,
    });

    expect(gauge).toHaveBeenCalledWith(
      'kg.store_dr.missing_atoms',
      1,
      expect.objectContaining({ workspaceId: 'ws1' })
    );
    expect(gauge).not.toHaveBeenCalledWith(
      'kg.pg_drift.missing_atoms',
      expect.anything(),
      expect.anything()
    );
  });
});
