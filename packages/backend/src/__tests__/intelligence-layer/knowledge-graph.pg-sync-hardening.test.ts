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

import { counter } from '@/lib/utils/metrics.util';
import {
  KnowledgeGraphService,
  recordKgReadFallback,
} from '@/services/knowledge-graph.service';

const ISO = '2026-06-19T00:00:00.000Z';

function wire(kg: KnowledgeGraphService, prisma: unknown): void {
  (kg as unknown as { prisma: unknown }).prisma = prisma;
}

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  delete process.env.KG_PG_SOURCE_OF_TRUTH;
});

describe('getWorkspaceReconcileWatermark: direction-aware skip watermark', () => {
  it('PG-truth: returns MAX(kg_atoms.updatedAt) ISO for the workspace scope', async () => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    const max = new Date('2026-06-19T10:30:00.000Z');
    const aggregate = jest.fn().mockResolvedValue({ _max: { updatedAt: max } });
    const kg = new KnowledgeGraphService({} as never);
    wire(kg, { kgAtom: { aggregate } });

    expect(await kg.getWorkspaceReconcileWatermark('ws1')).toBe(
      max.toISOString()
    );
    expect(aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: 'ws1', spaceId: null },
        _max: { updatedAt: true },
      })
    );
  });

  it('PG-truth: null when the workspace scope has no atoms (nothing to converge)', async () => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    const kg = new KnowledgeGraphService({} as never);
    wire(kg, {
      kgAtom: {
        aggregate: jest.fn().mockResolvedValue({ _max: { updatedAt: null } }),
      },
    });

    expect(await kg.getWorkspaceReconcileWatermark('ws1')).toBeNull();
  });

  it('kill-switch (store-truth): returns the object-store manifest ETag and never touches PG', async () => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
    const headObjectEtag = jest.fn().mockResolvedValue('etag-xyz');
    const aggregate = jest.fn();
    const kg = new KnowledgeGraphService({ headObjectEtag } as never);
    wire(kg, { kgAtom: { aggregate } });

    expect(await kg.getWorkspaceReconcileWatermark('ws1')).toBe('etag-xyz');
    expect(aggregate).not.toHaveBeenCalled();
  });
});

describe('recordKgReadFallback: observable PG→store read fallback', () => {
  it('emits the drift counter when the object-store fallback is NON-EMPTY (real drift)', () => {
    recordKgReadFallback({ workspaceId: 'ws1' }, 3);
    expect(counter).toHaveBeenCalledWith(
      'kg.read.pg_empty_s3_fallback',
      expect.objectContaining({ workspaceId: 'ws1', spaceId: '_workspace' })
    );
  });

  it('tags the space scope when one is present', () => {
    recordKgReadFallback({ workspaceId: 'ws1', spaceId: 'p1' }, 2);
    expect(counter).toHaveBeenCalledWith(
      'kg.read.pg_empty_s3_fallback',
      expect.objectContaining({ workspaceId: 'ws1', spaceId: 'p1' })
    );
  });

  it('stays silent for an empty fallback (a genuinely new scope, not drift)', () => {
    recordKgReadFallback({ workspaceId: 'ws1', spaceId: 'p1' }, 0);
    expect(counter).not.toHaveBeenCalled();
  });

  it('getWorkspaceManifestSnapshotPreferred flags drift when PG empty but the object store has atoms', async () => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    const kg = new KnowledgeGraphService({} as never);
    // A workspace Postgres has never seen: no row at all, revoked or live.
    wire(kg, { kgAtom: { findFirst: jest.fn().mockResolvedValue(null) } });
    jest
      .spyOn(kg, 'getWorkspaceManifestSnapshotFromDb')
      .mockResolvedValue(null);
    jest.spyOn(kg, 'getWorkspaceManifestSnapshot').mockResolvedValue({
      workspaceId: 'ws1',
      updatedAt: ISO,
      atoms: [{ id: 'ka_a' }] as never,
      spaceCount: 0,
    });

    const res = await kg.getWorkspaceManifestSnapshotPreferred({
      workspaceId: 'ws1',
    });

    expect(res?.atoms).toHaveLength(1);
    expect(counter).toHaveBeenCalledWith(
      'kg.read.pg_empty_s3_fallback',
      expect.objectContaining({ workspaceId: 'ws1' })
    );
  });

  it('getWorkspaceManifestSnapshotPreferred is silent when PG serves the read', async () => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    const kg = new KnowledgeGraphService({} as never);
    jest.spyOn(kg, 'getWorkspaceManifestSnapshotFromDb').mockResolvedValue({
      workspaceId: 'ws1',
      updatedAt: ISO,
      atoms: [{ id: 'ka_a' }] as never,
      spaceCount: 0,
    });
    const storeSpy = jest.spyOn(kg, 'getWorkspaceManifestSnapshot');

    await kg.getWorkspaceManifestSnapshotPreferred({ workspaceId: 'ws1' });

    expect(storeSpy).not.toHaveBeenCalled();
    expect(counter).not.toHaveBeenCalledWith(
      'kg.read.pg_empty_s3_fallback',
      expect.anything()
    );
  });
});

describe('a scope with only revoked atoms is empty, not cold', () => {
  const principal = {
    kind: 'system',
    audience: 'internal',
    reason: 'test',
  } as const;
  const staleStore = {
    manifest: {
      schemaVersion: 1,
      workspaceId: 'ws1',
      updatedAt: ISO,
      atoms: [{ id: 'ka_conv_revoked' }],
    },
    etag: 'etag-stale',
  };

  type RecallLoaders = {
    loadScopeAtomsForRecall: () => Promise<null>;
    loadWorkspaceManifest: () => Promise<unknown>;
    loadManifest: () => Promise<unknown>;
    loadWorkspaceManifestForRecall: (
      ws: string,
      p: unknown
    ) => Promise<{ manifest: { atoms: unknown[] } } | null>;
    loadManifestForRecall: (
      ws: string,
      space: string,
      p: unknown
    ) => Promise<{ manifest: { atoms: unknown[] } } | null>;
  };

  /** PG has no live row for the scope; `known` says whether it has a revoked one. */
  function service(known: boolean): {
    kg: KnowledgeGraphService;
    loaders: RecallLoaders;
    findFirst: jest.Mock;
  } {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    const kg = new KnowledgeGraphService({} as never);
    const findFirst = jest
      .fn()
      .mockResolvedValue(known ? { id: 'ka_conv_revoked' } : null);
    wire(kg, { kgAtom: { findFirst } });
    const loaders = kg as unknown as RecallLoaders;
    jest.spyOn(loaders, 'loadScopeAtomsForRecall').mockResolvedValue(null);
    jest.spyOn(loaders, 'loadWorkspaceManifest').mockResolvedValue(staleStore);
    jest
      .spyOn(loaders, 'loadManifest')
      .mockResolvedValue({ ...staleStore, fromCache: false });
    return { kg, loaders, findFirst };
  }

  it('workspace recall: serves nothing and never reads the object-store copy', async () => {
    const { loaders, findFirst } = service(true);
    const loaded = await loaders.loadWorkspaceManifestForRecall(
      'ws1',
      principal
    );
    expect(loaded?.manifest.atoms).toEqual([]);
    expect(loaders.loadWorkspaceManifest).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: 'ws1', spaceId: null },
      })
    );
  });

  it('space recall: the same', async () => {
    const { loaders, findFirst } = service(true);
    const loaded = await loaders.loadManifestForRecall('ws1', 'p1', principal);
    expect(loaded?.manifest.atoms).toEqual([]);
    expect(loaders.loadManifest).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: 'ws1', spaceId: 'p1' },
      })
    );
  });

  it('a scope Postgres never saw still falls back to the object store', async () => {
    const { loaders } = service(false);
    const loaded = await loaders.loadWorkspaceManifestForRecall(
      'ws1',
      principal
    );
    expect(loaders.loadWorkspaceManifest).toHaveBeenCalled();
    expect(loaded?.manifest.atoms).toHaveLength(1);
  });

  it('the app snapshot: empty, and no object-store read', async () => {
    const { kg } = service(true);
    jest
      .spyOn(kg, 'getWorkspaceManifestSnapshotFromDb')
      .mockResolvedValue(null);
    const storeSpy = jest.spyOn(kg, 'getWorkspaceManifestSnapshot');
    expect(
      await kg.getWorkspaceManifestSnapshotPreferred({ workspaceId: 'ws1' })
    ).toBeNull();
    expect(storeSpy).not.toHaveBeenCalled();
  });
});
