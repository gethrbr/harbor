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
  type KnowledgeManifest,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
  type ConventionManifestEntry,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';

const WS = 'ws_brain';
const PROJ = 'proj_brain';
const PROJ2 = 'proj_brain_2';
const NOW = Date.now();
const RECENT = new Date(NOW - 60 * 60 * 1000).toISOString();
const OLD = new Date('2026-01-01T00:00:00.000Z').toISOString();

/**
 * Prefix-aware fake object store. Unlike the seed-filter fixture's empty `listObjects`,
 * this one derives the space-manifest listing from the seeded store keys, so
 * `listSpaceIdsWithManifest` actually discovers spaces.
 */
function createFakeStore(seed: Record<string, string>): unknown {
  const store = new Map<string, { body: string; etag: string }>();
  for (const [key, body] of Object.entries(seed)) {
    store.set(key, { body, etag: `etag-${store.size}` });
  }
  return {
    async getObjectWithEtag(
      key: string
    ): Promise<{ body: Buffer; etag: string } | null> {
      const rec = store.get(key);
      if (!rec) return null;
      return { body: Buffer.from(rec.body, 'utf-8'), etag: rec.etag };
    },
    async listObjects({
      prefix,
    }: {
      prefix: string;
    }): Promise<{ objects: { key: string }[]; isTruncated: boolean }> {
      const objects = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key }));
      return { objects, isTruncated: false };
    },
    async putObjectConditional(): Promise<{ etag: string }> {
      return { etag: 'noop' };
    },
    async uploadFile(): Promise<string> {
      return 'noop';
    },
    async deleteFile(): Promise<void> {},
    async deleteFiles(): Promise<void> {},
  };
}

interface ConvOpts {
  confidence?: number;
  isSeed?: boolean;
  reverted?: boolean;
  created?: string;
  lastAccessedAt?: string;
  body?: string;
  tags?: string[];
  kind?: ConventionManifestEntry['kind'];
}

function makeConvention(
  id: string,
  opts: ConvOpts = {}
): ConventionManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'convention',
    id,
    conventionId: id.replace('ka_conv_', ''),
    workspaceId: WS,
    tags: opts.tags ?? ['code', 'scope:workspace'],
    body: opts.body ?? 'Always use named exports',
    confidence: opts.confidence ?? 0.8,
    reverted: opts.reverted ?? false,
    isSeed: opts.isSeed,
    kind: opts.kind ?? 'CONVENTION',
    edges: [],
    created: opts.created ?? OLD,
    lastAccessedAt: opts.lastAccessedAt ?? OLD,
    storeKey: KG_STORE_PATHS.workspaceAtom(WS, id),
  };
}

interface RunOpts {
  confidence?: number;
  isSeed?: boolean;
  reverted?: boolean;
  created?: string;
  spaceId?: string;
}

function makeRunOutcome(id: string, opts: RunOpts = {}): ManifestEntry {
  const spaceId = opts.spaceId ?? PROJ;
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    type: 'run-outcome',
    id,
    workspaceId: WS,
    spaceId,
    agentRunId: id.replace('ka_run_', 'run_'),
    issueId: 'issue_x',
    tags: ['auth'],
    body: 'Fixed the auth JWT token refresh flow',
    confidence: opts.confidence ?? 0.7,
    reverted: opts.reverted ?? false,
    isSeed: opts.isSeed,
    edges: [],
    created: opts.created ?? OLD,
    lastAccessedAt: OLD,
    storeKey: KG_STORE_PATHS.atom(WS, spaceId, id),
  };
}

function wsManifest(
  atoms: WorkspaceManifestEntry[]
): WorkspaceKnowledgeManifest {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: WS,
    updatedAt: OLD,
    atoms,
  };
}

function projManifest(
  spaceId: string,
  atoms: ManifestEntry[]
): KnowledgeManifest {
  return { schemaVersion: KG_SCHEMA_VERSION, spaceId, updatedAt: OLD, atoms };
}

function makeKg(seed: Record<string, string>): KnowledgeGraphService {
  return new KnowledgeGraphService(createFakeStore(seed) as never);
}

describe('getWorkspaceBrainStats', () => {
  it('returns null for a cold workspace with no manifests', async () => {
    const kg = makeKg({});
    const stats = await kg.getWorkspaceBrainStats({ workspaceId: WS });
    expect(stats).toBeNull();
  });

  it('counts real atoms across workspace + space manifests, excluding seed and reverted', async () => {
    const kg = makeKg({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(
        wsManifest([
          makeConvention('ka_conv_a'),
          makeConvention('ka_conv_b'),
          makeConvention('ka_conv_seed', { isSeed: true }),
          makeConvention('ka_conv_reverted', { reverted: true }),
        ])
      ),
      [KG_STORE_PATHS.manifest(WS, PROJ)]: JSON.stringify(
        projManifest(PROJ, [
          makeRunOutcome('ka_run_a'),
          makeRunOutcome('ka_run_seed', { isSeed: true }),
        ])
      ),
      [KG_STORE_PATHS.manifest(WS, PROJ2)]: JSON.stringify(
        projManifest(PROJ2, [makeRunOutcome('ka_run_b', { spaceId: PROJ2 })])
      ),
    });

    const stats = await kg.getWorkspaceBrainStats({ workspaceId: WS });

    // 2 real conventions + 2 real run-outcomes (across 2 spaces) = 4.
    // Seed + reverted excluded from every figure.
    expect(stats?.totalAtoms).toBe(4);
  });

  it('counts only atoms created inside the trailing window for addedThisWeek', async () => {
    const kg = makeKg({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(
        wsManifest([
          makeConvention('ka_conv_recent', { created: RECENT }),
          makeConvention('ka_conv_old', { created: OLD }),
          // recent BUT seed → must not count toward growth either.
          makeConvention('ka_conv_recent_seed', {
            created: RECENT,
            isSeed: true,
          }),
        ])
      ),
      [KG_STORE_PATHS.manifest(WS, PROJ)]: JSON.stringify(
        projManifest(PROJ, [
          makeRunOutcome('ka_run_recent', { created: RECENT }),
        ])
      ),
    });

    const stats = await kg.getWorkspaceBrainStats({ workspaceId: WS });

    expect(stats?.totalAtoms).toBe(3); // recent conv + old conv + recent run
    expect(stats?.addedThisWeek).toBe(2); // recent conv + recent run
  });

  it('returns top conventions by confidence (then recency), capped, with title/kind/confidence', async () => {
    const kg = makeKg({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(
        wsManifest([
          makeConvention('ka_conv_hi', {
            confidence: 0.91,
            body: 'Never use the any type',
          }),
          makeConvention('ka_conv_mid', {
            confidence: 0.85,
            kind: 'PATTERN',
            body: 'Prefer early returns',
          }),
          makeConvention('ka_conv_lo', { confidence: 0.4 }),
          // higher confidence but seed → must never surface as a top rule.
          makeConvention('ka_conv_seed', { confidence: 0.99, isSeed: true }),
        ])
      ),
      [KG_STORE_PATHS.manifest(WS, PROJ)]: JSON.stringify(
        projManifest(PROJ, [makeRunOutcome('ka_run_hi', { confidence: 0.95 })])
      ),
    });

    const stats = await kg.getWorkspaceBrainStats({
      workspaceId: WS,
      topRulesLimit: 2,
    });

    expect(stats?.topRules).toEqual([
      { title: 'Never use the any type', kind: 'CONVENTION', confidence: 0.91 },
      { title: 'Prefer early returns', kind: 'PATTERN', confidence: 0.85 },
    ]);
  });

  it('breaks confidence ties by lastAccessedAt (most recent first)', async () => {
    const kg = makeKg({
      [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(
        wsManifest([
          makeConvention('ka_conv_stale', {
            confidence: 0.8,
            body: 'Stale tie',
            lastAccessedAt: OLD,
          }),
          makeConvention('ka_conv_fresh', {
            confidence: 0.8,
            body: 'Fresh tie',
            lastAccessedAt: RECENT,
          }),
        ])
      ),
    });

    const stats = await kg.getWorkspaceBrainStats({ workspaceId: WS });
    expect(stats?.topRules.map((r) => r.title)).toEqual([
      'Fresh tie',
      'Stale tie',
    ]);
  });
});

describe('getWorkspaceBrainStats shares one read', () => {
  const seed = (): Record<string, string> => ({
    [KG_STORE_PATHS.workspaceManifest(WS)]: JSON.stringify(
      wsManifest([
        makeConvention('ka_conv_all', { body: 'For everyone' }),
        makeConvention('ka_conv_p1', {
          body: 'Only in the first Space',
          tags: ['code', `scope:project:${PROJ}`],
        }),
      ])
    ),
    [KG_STORE_PATHS.manifest(WS, PROJ2)]: JSON.stringify(
      projManifest(PROJ2, [makeRunOutcome('ka_run_p2', { spaceId: PROJ2 })])
    ),
  });

  /** The fake object store, counting every manifest read. */
  function counting(store: Record<string, string>): {
    kg: KnowledgeGraphService;
    reads: () => number;
    failNext: () => void;
    hangNext: () => void;
  } {
    const s3 = createFakeStore(store) as {
      getObjectWithEtag: (key: string) => Promise<unknown>;
    };
    const read = s3.getObjectWithEtag.bind(s3);
    let reads = 0;
    let fail = false;
    let hang = false;
    s3.getObjectWithEtag = async (key: string) => {
      reads += 1;
      if (fail) {
        fail = false;
        throw new Error('s3 down');
      }
      if (hang) {
        hang = false;
        return new Promise(() => {});
      }
      return read(key);
    };
    return {
      kg: new KnowledgeGraphService(s3 as never),
      reads: () => reads,
      failNext: () => {
        fail = true;
      },
      hangNext: () => {
        hang = true;
      },
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('ten concurrent calls read the manifests once', async () => {
    const { kg, reads } = counting(seed());

    const all = await Promise.all(
      Array.from({ length: 10 }, () =>
        kg.getWorkspaceBrainStats({ workspaceId: WS })
      )
    );

    // One workspace manifest + one Space manifest.
    expect(reads()).toBe(2);
    expect(all.every((stats) => stats?.totalAtoms === 3)).toBe(true);
  });

  it('a call inside the window reads nothing; one after it reads again', async () => {
    const { kg, reads } = counting(seed());
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);

    await kg.getWorkspaceBrainStats({ workspaceId: WS });
    now.mockReturnValue(start + 30_000);
    await kg.getWorkspaceBrainStats({ workspaceId: WS });
    expect(reads()).toBe(2);

    now.mockReturnValue(start + 61_000);
    await kg.getWorkspaceBrainStats({ workspaceId: WS });
    expect(reads()).toBe(4);
  });

  it('callers who reach different Spaces share the read and get their own answer', async () => {
    const { kg, reads } = counting(seed());

    const [wide, first, none] = await Promise.all([
      kg.getWorkspaceBrainStats({
        workspaceId: WS,
        readableSpaceIds: [PROJ, PROJ2],
      }),
      kg.getWorkspaceBrainStats({
        workspaceId: WS,
        readableSpaceIds: [PROJ],
      }),
      kg.getWorkspaceBrainStats({ workspaceId: WS, readableSpaceIds: [] }),
    ]);

    expect(reads()).toBe(2);
    expect(wide?.totalAtoms).toBe(3);
    // The Space manifest of PROJ2 is out of reach, its run with it.
    expect(first?.topRules.map((rule) => rule.title).sort()).toEqual([
      'For everyone',
      'Only in the first Space',
    ]);
    expect(first?.totalAtoms).toBe(2);
    expect(none?.topRules.map((rule) => rule.title)).toEqual(['For everyone']);
    expect(none?.totalAtoms).toBe(1);
  });

  it('a read that never settles is not shared past the window', async () => {
    // The object-store client sets no request timeout, so a stuck read must not hold
    // every later caller for this workspace until the process restarts.
    const { kg, hangNext } = counting(seed());
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    hangNext();

    void kg.getWorkspaceBrainStats({ workspaceId: WS });
    now.mockReturnValue(start + 61_000);
    const stats = await kg.getWorkspaceBrainStats({ workspaceId: WS });

    expect(stats?.totalAtoms).toBe(3);
  }, 2_000);

  it('a failed read is not kept: the next call reads again', async () => {
    const { kg, reads, failNext } = counting(seed());
    failNext();

    await expect(
      kg.getWorkspaceBrainStats({ workspaceId: WS })
    ).rejects.toThrow('s3 down');
    const stats = await kg.getWorkspaceBrainStats({ workspaceId: WS });

    expect(stats?.totalAtoms).toBe(3);
    expect(reads()).toBeGreaterThan(2);
  });
});
