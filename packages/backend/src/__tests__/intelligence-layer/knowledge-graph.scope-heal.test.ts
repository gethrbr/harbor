const prismaMock = {
  convention: { findMany: jest.fn() },
  fact: { findMany: jest.fn() },
};

jest.mock('@/lib/utils/db', () => ({ prisma: prismaMock }));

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
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { replaceScopeTags } from '@/services/scope-tags';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';

const WS = 'ws_heal';
const ENGINEERING = 'proj_eng';
const DESIGN = 'proj_design';
const ALICE = 'usr_alice';
const NOW = new Date('2026-08-12T00:00:00.000Z');

function createFakeStore(seed: Record<string, string>): {
  s3: unknown;
  store: Map<string, { body: string; etag: string }>;
} {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  let etagCounter = store.size;
  const s3 = {
    async getObjectWithEtag(key: string) {
      const rec = store.get(key);
      return rec
        ? { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag }
        : null;
    },
    async putObjectConditional(params: { key: string; body: string }) {
      const etag = `etag-${++etagCounter}`;
      store.set(params.key, { body: params.body, etag });
      return { etag };
    },
    async uploadFile() {
      return 'noop';
    },
    async deleteFile() {},
    async deleteFiles() {},
    async listObjects() {
      return { objects: [], isTruncated: false };
    },
  };
  return { s3, store };
}

function convAtom(
  id: string,
  tags: string[],
  opts: { reverted?: boolean } = {}
): WorkspaceManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id: `ka_conv_${id}`,
    workspaceId: WS,
    conventionId: id,
    kind: null,
    tags,
    body: `rule ${id}`,
    confidence: 0.85,
    reverted: opts.reverted ?? false,
    edges: [],
    created: NOW.toISOString(),
    lastAccessedAt: NOW.toISOString(),
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, `ka_conv_${id}`),
  } as unknown as WorkspaceManifestEntry;
}

function convRow(
  id: string,
  over: Partial<{
    scopeLevel: string;
    spaceId: string | null;
    spaceIds: string[];
    kind: string;
    ownerId: string | null;
    createdById: string;
  }> = {}
): Record<string, unknown> {
  return {
    id,
    workspaceId: WS,
    scopeLevel: 'WORKSPACE',
    spaceId: null,
    spaceIds: [],
    kind: 'CONVENTION',
    ownerId: null,
    createdById: ALICE,
    ...over,
  };
}

function setup(atoms: WorkspaceManifestEntry[]): {
  kg: KnowledgeGraphService;
  read: () => WorkspaceKnowledgeManifest;
} {
  const manifest: WorkspaceKnowledgeManifest = {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: NOW.toISOString(),
    atoms,
  };
  const { s3, store } = createFakeStore({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(manifest),
  });
  return {
    kg: new KnowledgeGraphService(s3 as never),
    read: () =>
      JSON.parse(
        store.get(KG_STORE_PATHS.workspaceManifest(WS))!.body
      ) as WorkspaceKnowledgeManifest,
  };
}

const scopeOf = (tags: string[]): string[] =>
  tags.filter((t) => t.startsWith('scope:'));

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.convention.findMany.mockResolvedValue([]);
  prismaMock.fact.findMany.mockResolvedValue([]);
});

describe('replaceScopeTags: the pure half', () => {
  it('replaces the scope tags in place and keeps every content tag in order', () => {
    const r = replaceScopeTags(
      ['backend', 'scope:workspace', 'prisma', 'kind:gotcha'],
      [`scope:project:${ENGINEERING}`]
    );
    expect(r.changed).toBe(true);
    expect(r.tags).toEqual([
      'backend',
      `scope:project:${ENGINEERING}`,
      'prisma',
      'kind:gotcha',
    ]);
  });

  it('appends when the atom carried no scope tag at all (legacy = workspace-wide)', () => {
    const r = replaceScopeTags(['backend'], ['scope:workspace']);
    expect(r.tags).toEqual(['backend', 'scope:workspace']);
  });

  it('collapses a multi-target set into one position, not one per tag', () => {
    const r = replaceScopeTags(
      ['a', 'scope:project:x', 'b', 'scope:project:y', 'c'],
      ['scope:workspace']
    );
    expect(r.tags).toEqual(['a', 'scope:workspace', 'b', 'c']);
  });

  it('reports no change when the same set arrives in a different order', () => {
    const r = replaceScopeTags(
      ['scope:project:b', 'scope:project:a'],
      ['scope:project:a', 'scope:project:b']
    );
    expect(r.changed).toBe(false);
  });

  it('returns a new array even when nothing changed', () => {
    const input = ['scope:workspace'];
    expect(replaceScopeTags(input, ['scope:workspace']).tags).not.toBe(input);
  });
});

describe('healScopeTagDrift', () => {
  it('heals a flattened space rule and reports its direction', async () => {
    const { kg, read } = setup([
      convAtom('c1', ['backend', 'scope:workspace']),
    ]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
    ]);

    const res = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(res).toMatchObject({
      scanned: 1,
      healed: 1,
      skippedUserMove: 0,
      unmatched: 0,
      byDirection: { 'workspace→space': 1 },
    });
    expect(res.healedAtomIds).toEqual(['ka_conv_c1']);
    // The write reached the store, not just the counter.
    expect(read().atoms[0].tags).toEqual([
      'backend',
      `scope:project:${ENGINEERING}`,
    ]);
  });

  it('heals a multi-target rule to the whole set, not the first target', async () => {
    const { kg, read } = setup([convAtom('c1', ['scope:workspace'])]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING, DESIGN],
      }),
    ]);

    await kg.healScopeTagDrift({ workspaceId: WS });

    expect(scopeOf(read().atoms[0].tags).sort()).toEqual([
      `scope:project:${DESIGN}`,
      `scope:project:${ENGINEERING}`,
    ]);
  });

  it('is idempotent: a second pass heals nothing and writes nothing', async () => {
    const { kg, read } = setup([convAtom('c1', ['scope:workspace'])]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
    ]);

    await kg.healScopeTagDrift({ workspaceId: WS });
    const afterFirst = JSON.stringify(read());
    const second = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(second.healed).toBe(0);
    expect(JSON.stringify(read())).toBe(afterFirst);
  });

  it('a dry run reports the same repair and writes nothing', async () => {
    const { kg, read } = setup([convAtom('c1', ['scope:workspace'])]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
    ]);
    const before = JSON.stringify(read());

    const dry = await kg.healScopeTagDrift({ workspaceId: WS, dryRun: true });

    expect(dry.healed).toBe(1);
    expect(dry.healedAtomIds).toEqual(['ka_conv_c1']);
    expect(JSON.stringify(read())).toBe(before);
  });

  it('leaves every other atom field alone: this is not a reinforcement', async () => {
    const atom = convAtom('c1', ['scope:workspace']);
    (atom as unknown as Record<string, unknown>).lastReinforcedAt =
      '2026-01-01T00:00:00.000Z';
    const { kg, read } = setup([atom]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
    ]);

    await kg.healScopeTagDrift({ workspaceId: WS });

    const healed = read().atoms[0] as unknown as Record<string, unknown>;
    const original = atom as unknown as Record<string, unknown>;
    for (const field of [
      'confidence',
      'created',
      'lastAccessedAt',
      'lastReinforcedAt',
      'reverted',
      'body',
      'storeKey',
    ]) {
      expect(healed[field]).toEqual(original[field]);
    }
  });

  it('counts an atom with no ACTIVE row as unmatched and never touches it', async () => {
    const { kg, read } = setup([
      convAtom('gone', ['backend', `scope:project:${ENGINEERING}`]),
    ]);

    const res = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(res).toMatchObject({ scanned: 0, healed: 0, unmatched: 1 });
    expect(read().atoms[0].tags).toEqual([
      'backend',
      `scope:project:${ENGINEERING}`,
    ]);
  });

  it('heals facts, not conventions alone', async () => {
    const memory = {
      schemaVersion: KG_SCHEMA_VERSION,
      type: STORED_FACT_ATOM_TYPE,
      id: 'ka_tm_m1',
      workspaceId: WS,
      [STORED_FACT_ID_KEY]: 'm1',
      tags: ['scope:workspace'],
      body: 'a memory',
      confidence: 0.85,
      reverted: false,
      edges: [],
      created: NOW.toISOString(),
      lastAccessedAt: NOW.toISOString(),
    } as unknown as WorkspaceManifestEntry;
    const { kg, read } = setup([memory]);
    prismaMock.fact.findMany.mockResolvedValue([
      { id: 'm1', scopeLevel: 'PROJECT', spaceId: DESIGN },
    ]);

    const res = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(res.healed).toBe(1);
    const atoms = read().atoms;
    expect(scopeOf(atoms[0].tags)).toEqual([`scope:project:${DESIGN}`]);
  });

  it('reports widening separately from narrowing: the two must never be one number', async () => {
    const { kg } = setup([
      convAtom('c1', ['scope:workspace']),
      convAtom('c2', [`scope:project:${ENGINEERING}`]),
    ]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
      convRow('c2'),
    ]);

    const res = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(res.byDirection).toEqual({
      'workspace→space': 1,
      'space→workspace': 1,
    });
  });

  it('writes nothing when the whole workspace already agrees', async () => {
    const { kg, read } = setup([convAtom('c1', ['scope:workspace'])]);
    prismaMock.convention.findMany.mockResolvedValue([convRow('c1')]);
    const before = JSON.stringify(read());

    const res = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(res).toMatchObject({ scanned: 1, healed: 0 });
    expect(JSON.stringify(read())).toBe(before);
  });
});

describe('healScopeTagDrift: under PG source-of-truth', () => {
  let prev: string | undefined;

  interface KgRow {
    workspaceId: string;
    id: string;
    spaceId: string | null;
    body: Record<string, unknown>;
    tags: string[];
    reverted: boolean;
    atomCreatedAt: Date | null;
    updatedAt: Date;
  }

  function setupPg(atoms: WorkspaceManifestEntry[]): {
    kg: KnowledgeGraphService;
    rows: Map<string, KgRow>;
  } {
    const rows = new Map<string, KgRow>();
    for (const atom of atoms) {
      rows.set(atom.id, {
        workspaceId: WS,
        id: atom.id,
        spaceId: null,
        body: atom as unknown as Record<string, unknown>,
        tags: [...atom.tags],
        reverted: false,
        atomCreatedAt: NOW,
        updatedAt: NOW,
      });
    }
    const kgAtom = {
      findMany: () => Promise.resolve([...rows.values()]),
      upsert: ({
        where,
        create,
        update,
      }: {
        where: { workspaceId_id: { workspaceId: string; id: string } };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const { id } = where.workspaceId_id;
        const existing = rows.get(id);
        const merged = (
          existing ? { ...existing, ...update } : { ...create, workspaceId: WS }
        ) as KgRow;
        merged.updatedAt = new Date();
        rows.set(id, merged);
        return Promise.resolve(merged);
      },
      updateMany: () => Promise.resolve({ count: 0 }),
    };
    const tx = {
      kgAtom,
      $executeRaw: () => Promise.resolve(1),
      $queryRaw: () => Promise.resolve([]),
      contextOutboxEvent: { create: () => Promise.resolve({ id: 'ob_1' }) },
    };
    Object.assign(prismaMock, {
      ...tx,
      $transaction: (arg: unknown) =>
        typeof arg === 'function'
          ? (arg as (t: typeof tx) => Promise<unknown>)(tx)
          : Promise.all(arg as Array<Promise<unknown>>),
    });
    return { kg: new KnowledgeGraphService({} as never), rows };
  }

  beforeEach(() => {
    prev = process.env.KG_PG_SOURCE_OF_TRUTH;
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.KG_PG_SOURCE_OF_TRUTH;
    else process.env.KG_PG_SOURCE_OF_TRUTH = prev;
    for (const key of ['$transaction', '$executeRaw', '$queryRaw', 'kgAtom'])
      delete (prismaMock as unknown as Record<string, unknown>)[key];
  });

  it('the healed tags reach the kg_atoms row: both the column and the body', async () => {
    const { kg, rows } = setupPg([
      convAtom('c1', ['backend', 'scope:workspace']),
    ]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
    ]);

    const res = await kg.healScopeTagDrift({ workspaceId: WS });

    expect(res.healed).toBe(1);
    const row = rows.get('ka_conv_c1')!;
    expect(row.tags).toEqual(['backend', `scope:project:${ENGINEERING}`]);
    expect((row.body as { tags: string[] }).tags).toEqual([
      'backend',
      `scope:project:${ENGINEERING}`,
    ]);
  });

  it('a DRY RUN predicts from Postgres, the store the write reads', async () => {
    const { kg, rows } = setupPg([convAtom('c1', ['scope:workspace'])]);
    prismaMock.convention.findMany.mockResolvedValue([
      convRow('c1', {
        scopeLevel: 'PROJECT',
        spaceId: ENGINEERING,
        spaceIds: [ENGINEERING],
      }),
    ]);

    const dry = await kg.healScopeTagDrift({ workspaceId: WS, dryRun: true });

    expect(dry.healed).toBe(1);
    expect(dry.healedAtomIds).toEqual(['ka_conv_c1']);
    // …and still wrote nothing.
    expect(rows.get('ka_conv_c1')!.tags).toEqual(['scope:workspace']);
  });
});
