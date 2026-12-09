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
  type Edge,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
} from '@/lib/types/knowledge-graph';
import { KnowledgeGraphService } from '@/services/knowledge-graph.service';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';

// ─── Fakes ───

interface KgAtomRow {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  body: ManifestEntry;
  reverted: boolean;
  updatedAt: Date;
}

interface FindManyArgs {
  where: {
    workspaceId: string;
    reverted?: boolean;
    spaceId?: string;
  };
}

/**
 * Minimal `prisma.kgAtom.findMany` fake that honours the WHERE clauses the read
 * siblings issue: `workspaceId`, `reverted`, and (space path) `spaceId`.
 */
function makeFakePrisma(rows: KgAtomRow[]) {
  return {
    kgAtom: {
      findMany: (args: FindManyArgs) => {
        const { workspaceId, reverted, spaceId } = args.where;
        const out = rows.filter((r) => {
          if (r.workspaceId !== workspaceId) return false;
          if (reverted !== undefined && r.reverted !== reverted) return false;
          if (spaceId !== undefined && r.spaceId !== spaceId) return false;
          return true;
        });
        return Promise.resolve(out);
      },
    },
  };
}

function withPrisma(kg: KnowledgeGraphService, prisma: unknown): void {
  (kg as unknown as { prisma: unknown }).prisma = prisma;
}

// ─── Atom builder ───

const ISO = '2026-06-16T00:00:00.000Z';

function mk(
  partial: Partial<ManifestEntry> & { type: ManifestEntry['type']; id: string }
): ManifestEntry {
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    workspaceId: 'ws1',
    tags: [],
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

function row(
  atom: ManifestEntry,
  opts: { spaceId: string | null; reverted?: boolean }
): KgAtomRow {
  return {
    id: atom.id,
    workspaceId: 'ws1',
    spaceId: opts.spaceId,
    // store a fresh clone so a read-time edge mutation never bleeds across calls
    body: JSON.parse(JSON.stringify(atom)) as ManifestEntry,
    reverted: opts.reverted ?? atom.reverted,
    updatedAt: new Date(ISO),
  };
}

/** Stable content key for a cross-manifest edge (createdAt deliberately omitted). */
function edgeKey(e: Edge): string {
  return `${e.targetId}|${e.type}|${e.weight}`;
}

function edgesById(atoms: ManifestEntry[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const a of atoms) m.set(a.id, a.edges.map(edgeKey).sort());
  return m;
}

// ─── Tests ───

describe('KnowledgeGraphService: kg_atoms read path', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('getWorkspaceManifestSnapshotFromDb', () => {
    it('returns null for a workspace with no live atoms', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(kg, makeFakePrisma([]));
      const snap = await kg.getWorkspaceManifestSnapshotFromDb({
        workspaceId: 'ws1',
      });
      expect(snap).toBeNull();
    });

    it('splits ws (spaceId null) vs space atoms and counts distinct spaces', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(
        kg,
        makeFakePrisma([
          row(mk({ type: 'convention', id: 'ka_c1' }), { spaceId: null }),
          row(mk({ type: 'run-outcome', id: 'ka_t1' }), { spaceId: 'proj1' }),
          row(mk({ type: 'run-outcome', id: 'ka_t2' }), { spaceId: 'proj2' }),
          row(mk({ type: 'run-outcome', id: 'ka_d1' }), { spaceId: 'proj2' }),
        ])
      );

      const snap = await kg.getWorkspaceManifestSnapshotFromDb({
        workspaceId: 'ws1',
      });

      expect(snap).not.toBeNull();
      expect(snap!.atoms.map((a) => a.id).sort()).toEqual([
        'ka_c1',
        'ka_d1',
        'ka_t1',
        'ka_t2',
      ]);
      expect(snap!.spaceCount).toBe(2);
    });

    it('excludes reverted atoms (mirrors "present in the live manifest")', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(
        kg,
        makeFakePrisma([
          row(mk({ type: 'convention', id: 'ka_live' }), { spaceId: null }),
          row(mk({ type: 'convention', id: 'ka_dead' }), {
            spaceId: null,
            reverted: true,
          }),
        ])
      );

      const snap = await kg.getWorkspaceManifestSnapshotFromDb({
        workspaceId: 'ws1',
      });

      expect(snap!.atoms.map((a) => a.id)).toEqual(['ka_live']);
    });

    it('recomputes cross-manifest tag-overlap edges (ws space)', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(
        kg,
        makeFakePrisma([
          row(mk({ type: 'convention', id: 'ka_c', tags: ['auth', 'jwt'] }), {
            spaceId: null,
          }),
          row(mk({ type: 'run-outcome', id: 'ka_t', tags: ['auth', 'jwt'] }), {
            spaceId: 'proj1',
          }),
        ])
      );

      const snap = await kg.getWorkspaceManifestSnapshotFromDb({
        workspaceId: 'ws1',
      });

      const conv = snap!.atoms.find((a) => a.id === 'ka_c')!;
      const task = snap!.atoms.find((a) => a.id === 'ka_t')!;
      // identical tag sets → jaccard 1.0 → an edge both ways
      expect(conv.edges).toEqual([
        expect.objectContaining({
          targetId: 'ka_t',
          type: 'tag-overlap',
          weight: 1,
        }),
      ]);
      expect(task.edges).toEqual([
        expect.objectContaining({
          targetId: 'ka_c',
          type: 'tag-overlap',
          weight: 1,
        }),
      ]);
    });

    it('strips scope: tags from the workspace side before overlap', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(
        kg,
        makeFakePrisma([
          // only shared "real" tag would be scope:* → stripped → no edge
          row(
            mk({
              type: 'convention',
              id: 'ka_c',
              tags: ['scope:project:proj1'],
            }),
            { spaceId: null }
          ),
          row(
            mk({
              type: 'run-outcome',
              id: 'ka_t',
              tags: ['scope:project:proj1'],
            }),
            {
              spaceId: 'proj1',
            }
          ),
        ])
      );

      const snap = await kg.getWorkspaceManifestSnapshotFromDb({
        workspaceId: 'ws1',
      });
      expect(snap!.atoms.every((a) => a.edges.length === 0)).toBe(true);
    });
  });

  describe('getManifestSnapshotFromDb (single space)', () => {
    it('returns null when the space has no live atoms', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(kg, makeFakePrisma([]));
      expect(
        await kg.getManifestSnapshotFromDb({
          workspaceId: 'ws1',
          spaceId: 'proj1',
        })
      ).toBeNull();
    });

    it('returns the space atoms (reverted filtered) as a KnowledgeManifest', async () => {
      const kg = new KnowledgeGraphService({} as never);
      withPrisma(
        kg,
        makeFakePrisma([
          row(mk({ type: 'run-outcome', id: 'ka_t1' }), { spaceId: 'proj1' }),
          row(mk({ type: 'run-outcome', id: 'ka_dead' }), {
            spaceId: 'proj1',
            reverted: true,
          }),
          row(mk({ type: 'run-outcome', id: 'ka_other' }), {
            spaceId: 'proj2',
          }),
        ])
      );

      const manifest = await kg.getManifestSnapshotFromDb({
        workspaceId: 'ws1',
        spaceId: 'proj1',
      });

      expect(manifest).not.toBeNull();
      expect(manifest!.schemaVersion).toBe(KG_SCHEMA_VERSION);
      expect(manifest!.spaceId).toBe('proj1');
      expect(manifest!.atoms.map((a) => a.id)).toEqual(['ka_t1']);
    });
  });

  describe('the object-store path and the Postgres path agree', () => {
    // A corpus that exercises every edge condition: overlapping tags (edge),
    // disjoint tags (no edge), a scope-only ws atom (stripped → no edge), and a
    // reverted space atom (excluded from PG; skipped by the object-store edge loop).
    const wsAtoms: ManifestEntry[] = [
      mk({ type: 'convention', id: 'ka_c1', tags: ['auth', 'jwt'] }),
      mk({ type: STORED_FACT_ATOM_TYPE, id: 'ka_s1', tags: ['deploy'] }),
      mk({
        type: STORED_FACT_ATOM_TYPE,
        id: 'ka_m1',
        tags: ['scope:project:proj1'],
      }),
    ];
    const proj1Atoms: ManifestEntry[] = [
      mk({ type: 'run-outcome', id: 'ka_t1', tags: ['auth', 'jwt', 'login'] }),
      mk({ type: 'run-outcome', id: 'ka_d1', tags: ['unrelated'] }),
    ];
    const proj2Atoms: ManifestEntry[] = [
      mk({ type: 'run-outcome', id: 'ka_t2', tags: ['deploy', 'ci'] }),
    ];

    function clone<T>(v: T): T {
      return JSON.parse(JSON.stringify(v)) as T;
    }

    it('same atom set + same cross-manifest edge content', async () => {
      // ── object-store path: stub the three loaders with cloned manifests ──
      const storeKg = new KnowledgeGraphService({} as never);
      const wsManifest: WorkspaceKnowledgeManifest = {
        schemaVersion: KG_SCHEMA_VERSION,
        workspaceId: 'ws1',
        updatedAt: ISO,
        atoms: clone(wsAtoms) as WorkspaceKnowledgeManifest['atoms'],
      };
      const projManifests: Record<string, KnowledgeManifest> = {
        proj1: {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId: 'proj1',
          updatedAt: ISO,
          atoms: clone(proj1Atoms),
        },
        proj2: {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId: 'proj2',
          updatedAt: ISO,
          atoms: clone(proj2Atoms),
        },
      };
      const storeInternals = storeKg as unknown as {
        loadWorkspaceManifest: (ws: string) => Promise<unknown>;
        listSpaceIdsWithManifest: (ws: string) => Promise<string[]>;
        loadManifest: (ws: string, p: string) => Promise<unknown>;
      };
      storeInternals.loadWorkspaceManifest = () =>
        Promise.resolve({ manifest: wsManifest, etag: 'e' });
      storeInternals.listSpaceIdsWithManifest = () =>
        Promise.resolve(['proj1', 'proj2']);
      storeInternals.loadManifest = (_ws: string, p: string) =>
        Promise.resolve({ manifest: projManifests[p], etag: 'e' });

      const storeSnap = await storeKg.getWorkspaceManifestSnapshot({
        workspaceId: 'ws1',
      });

      // ── PG path: the same corpus as kg_atoms rows ──
      const pgKg = new KnowledgeGraphService({} as never);
      withPrisma(
        pgKg,
        makeFakePrisma([
          ...wsAtoms.map((a) => row(a, { spaceId: null })),
          ...proj1Atoms.map((a) => row(a, { spaceId: 'proj1' })),
          ...proj2Atoms.map((a) => row(a, { spaceId: 'proj2' })),
        ])
      );
      const pgSnap = await pgKg.getWorkspaceManifestSnapshotFromDb({
        workspaceId: 'ws1',
      });

      expect(storeSnap).not.toBeNull();
      expect(pgSnap).not.toBeNull();

      // Same atom id set
      expect(pgSnap!.atoms.map((a) => a.id).sort()).toEqual(
        storeSnap!.atoms.map((a) => a.id).sort()
      );
      // Same spaceCount
      expect(pgSnap!.spaceCount).toBe(storeSnap!.spaceCount);
      // Same cross-manifest edge content, per atom (createdAt excluded)
      expect(edgesById(pgSnap!.atoms)).toEqual(edgesById(storeSnap!.atoms));

      // Sanity: the corpus actually produced the expected edges, so the parity
      // assertion isn't vacuously comparing two empty edge sets.
      const pgEdges = edgesById(pgSnap!.atoms);
      expect(pgEdges.get('ka_c1')).toEqual(['ka_t1|tag-overlap|0.67']);
      expect(pgEdges.get('ka_s1')).toEqual(['ka_t2|tag-overlap|0.5']);
      expect(pgEdges.get('ka_m1')).toEqual([]); // scope-only → stripped
      expect(pgEdges.get('ka_d1')).toEqual([]); // disjoint tags → no edge
    });
  });
});
