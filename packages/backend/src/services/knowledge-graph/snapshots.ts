// Read-only snapshots of a space's or workspace's atoms, from the store or the database.

import { withSpaceNames } from '@/lib/kg/legacy-space-names';
import {
  KG_SCHEMA_VERSION,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceManifestEntry,
  type WorkspaceManifestSnapshot,
} from '@/lib/types/knowledge-graph';
import { timeSpan, timeSpanSync } from '@/lib/utils/perf-timing';

import {
  isPgSourceOfTruthEnabled,
  recordKgReadFallback,
  stripEmbeddingsIfAsked,
  keepReachable,
} from './storage';
import { jaccard, round2 } from './text';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/** Bump `lastAccessedAt` + `confidence` after successful injection. */
/**
 * Dev-only manifest snapshot. Returns the raw manifest (atoms + edges)
 * for inspection via the dev explorer page. Read-through, no cache.
 */
export async function getManifestSnapshot(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
  }
): Promise<KnowledgeManifest | null> {
  const loaded = await timeSpan('s3-get-proj-manifest', () =>
    this.loadManifest(args.workspaceId, args.spaceId)
  );
  return loaded ? loaded.manifest : null;
}

/**
 * Workspace-level manifest aggregation. Returns all atoms + edges across
 * all spaces in the workspace, merged into a single view. For dev
 * explorer graph visualization.
 */
export async function getWorkspaceManifestSnapshot(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /**
     * The Spaces the caller reaches, from `visibleSpaceIds`.
     * Every read that serves a person passes it; see {@link keepReachable}.
     */
    readableSpaceIds?: readonly string[];
  }
): Promise<WorkspaceManifestSnapshot | null> {
  const { workspaceId, readableSpaceIds } = args;

  const [allSpaceIds, wsManifest] = await Promise.all([
    timeSpan('s3-list-spaces', () =>
      this.listSpaceIdsWithManifest(workspaceId)
    ),
    timeSpan('s3-get-ws-manifest', () =>
      this.loadWorkspaceManifest(workspaceId)
    ),
  ]);

  if (allSpaceIds.length === 0 && !wsManifest) {
    return null;
  }

  // A per-space manifest's Space is its key, so an unreachable one
  // is never read.
  const spaceIds = readableSpaceIds
    ? allSpaceIds.filter((id) => readableSpaceIds.includes(id))
    : allSpaceIds;

  const wsAtoms: ManifestEntry[] = [];
  const projAtoms: ManifestEntry[] = [];
  let latestUpdatedAt = '';

  if (wsManifest) {
    for (const atom of wsManifest.manifest.atoms) {
      wsAtoms.push(atom as ManifestEntry);
    }
    if (wsManifest.manifest.updatedAt > latestUpdatedAt) {
      latestUpdatedAt = wsManifest.manifest.updatedAt;
    }
  }

  // One span per space object-store GET so the sequential
  // `for … await loadManifest` fan-out is visible in Server-Timing.
  for (const spaceId of spaceIds) {
    const loaded = await timeSpan('s3-get-proj-manifest', () =>
      this.loadManifest(workspaceId, spaceId)
    );
    if (!loaded) continue;

    for (const atom of loaded.manifest.atoms) {
      projAtoms.push(atom);
    }

    if (
      loaded.manifest.updatedAt &&
      loaded.manifest.updatedAt > latestUpdatedAt
    ) {
      latestUpdatedAt = loaded.manifest.updatedAt;
    }
  }

  const visible = keepReachable({ wsAtoms, projAtoms }, readableSpaceIds);

  // Timed as `edge-compute`: the O(n²) Jaccard recompute is the costliest step
  // of this read. Shared with the Postgres read sibling so both produce
  // byte-identical cross-manifest edges by construction.
  timeSpanSync('edge-compute', () =>
    this.applyCrossManifestEdges(visible.wsAtoms, visible.projAtoms)
  );

  return {
    workspaceId,
    updatedAt: latestUpdatedAt || new Date().toISOString(),
    atoms: [...visible.wsAtoms, ...visible.projAtoms],
    spaceCount: spaceIds.length,
  };
}

/**
 * Cross-manifest tag-overlap edges (workspace atoms to space atoms), mutated onto
 * the atoms' `edges` arrays in place. Shared by the store-backed
 * `getWorkspaceManifestSnapshot` and the Postgres-backed
 * `getWorkspaceManifestSnapshotFromDb` so they produce identical edges. Edge
 * `createdAt` is not stable across calls, so the parity script compares edge content
 * ({targetId, type, weight}). Scope-tags are stripped from the workspace side;
 * `weight` is `round2(jaccard)` above the 0.15 cutoff.
 */
export function applyCrossManifestEdges(
  this: KnowledgeGraphService,
  wsAtoms: ManifestEntry[],
  projAtoms: ManifestEntry[]
): void {
  if (wsAtoms.length === 0 || projAtoms.length === 0) return;

  const createdAt = new Date().toISOString();
  for (const ws of wsAtoms) {
    const wsTags = new Set(ws.tags.filter((t) => !t.startsWith('scope:')));
    if (wsTags.size === 0) continue;

    for (const proj of projAtoms) {
      if (proj.reverted) continue;
      const projTags = new Set(proj.tags);
      const overlap = jaccard(wsTags, projTags);
      if (overlap < 0.15) continue;

      ws.edges.push({
        targetId: proj.id,
        type: 'tag-overlap',
        weight: round2(overlap),
        createdAt,
      });
      proj.edges.push({
        targetId: ws.id,
        type: 'tag-overlap',
        weight: round2(overlap),
        createdAt,
      });
    }
  }
}

/**
 * The workspace's live atom rows with the embedding vector removed by Postgres, for
 * {@link getWorkspaceManifestSnapshotFromDb}'s `omitEmbeddings` arm.
 *
 * `body - 'embedding'` needs `body` to be `jsonb`, not `json`: the minus operator is
 * not defined on `json` and a mismatch fails at runtime (`42883`), which a mocked
 * test cannot see. The `WHERE` matches the Prisma `findMany` it replaces
 * (`workspaceId` + `reverted = false`), and the projection returns the three fields
 * the caller's loop reads. Adding a field to that loop means adding it to this
 * `SELECT`; the shared return type makes tsc say so.
 */
export async function readWorkspaceAtomRowsWithoutEmbeddings(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<Array<{ spaceId: string | null; body: unknown; updatedAt: Date }>> {
  return this.prisma.$queryRaw<
    Array<{ spaceId: string | null; body: unknown; updatedAt: Date }>
  >`
      SELECT "spaceId", body - 'embedding' AS body, "updatedAt"
      FROM kg_atoms
      WHERE "workspaceId" = ${workspaceId} AND reverted = false
    `;
}

/**
 * Postgres-backed sibling of `getWorkspaceManifestSnapshot`. Reads the workspace's
 * atoms from the indexed `kg_atoms` table (no object store) and reconstructs the same DTO the
 * object-store path returns: atoms split into workspace-scoped (`spaceId = null`) and
 * space-scoped, with cross-manifest tag-overlap edges recomputed at read via
 * `applyCrossManifestEdges`. Gated by the per-workspace `KG_POSTGRES_READ_ENABLED`
 * flag in the controller. `reverted: false` mirrors "present in the current the object store
 * manifest": every revoke path splices the atom out and the dual-write marks the
 * row `reverted = true`. Reads never write, so this is purely a SELECT.
 */
export async function getWorkspaceManifestSnapshotFromDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /**
     * Drop each atom's `embedding` in SQL, for the reads that render a graph rather than
     * search one. Off by default, which is the safety argument: `kg-pg-parity.ts` diffs
     * this DTO against the object store atom by atom, and the recall paths score against
     * `atom.embedding`, so a snapshot that silently lost its vectors would rank on an
     * `undefined` field. Only a caller that has proven it never reads the vector may
     * pass `true`. The vectors dominate the payload (the browser parses and discards
     * them). Stripped in SQL, not after the read, because doing it in JS would still pay
     * for Postgres reading the vectors out of the jsonb, shipping them and parsing them.
     */
    omitEmbeddings?: boolean;
    /** See {@link getWorkspaceManifestSnapshot}. */
    readableSpaceIds?: readonly string[];
  }
): Promise<WorkspaceManifestSnapshot | null> {
  const { workspaceId, omitEmbeddings = false, readableSpaceIds } = args;

  const rows = omitEmbeddings
    ? await this.readWorkspaceAtomRowsWithoutEmbeddings(workspaceId)
    : await this.prisma.kgAtom.findMany({
        where: { workspaceId, reverted: false },
      });
  // Empty before the Space filter, not after. `null` sends the caller to
  // the object-store fallback, and a caller who reaches none of the rows must get an
  // empty graph from Postgres, not a second read of the same atoms.
  if (rows.length === 0) return null;

  const wsAtoms: ManifestEntry[] = [];
  const projAtoms: ManifestEntry[] = [];
  const spaceIds = new Set<string>();
  let latestUpdatedAt = '';

  for (const row of rows) {
    // A per-space row's Space is its column.
    if (
      row.spaceId &&
      readableSpaceIds &&
      !readableSpaceIds.includes(row.spaceId)
    ) {
      continue;
    }
    const atom = withSpaceNames(row.body) as unknown as ManifestEntry;
    if (row.spaceId) {
      projAtoms.push(atom);
      spaceIds.add(row.spaceId);
    } else {
      wsAtoms.push(atom);
    }
    const rowUpdatedAt = row.updatedAt.toISOString();
    if (rowUpdatedAt > latestUpdatedAt) latestUpdatedAt = rowUpdatedAt;
  }

  const visible = keepReachable({ wsAtoms, projAtoms }, readableSpaceIds);
  this.applyCrossManifestEdges(visible.wsAtoms, visible.projAtoms);

  return {
    workspaceId,
    updatedAt: latestUpdatedAt || new Date().toISOString(),
    atoms: [...visible.wsAtoms, ...visible.projAtoms],
    spaceCount: spaceIds.size,
  };
}

/**
 * The single read switch, shared by every surface that needs the workspace
 * snapshot (`/context` sync-status + `/context/graph`). When PG is the source of
 * truth (default) and the workspace has `kg_atoms` rows, serves from the indexed
 * table (no cold object-store GET); otherwise (kill switch engaged, or an un-backfilled
 * workspace with no rows yet) falls back to the object-store manifest so the result is
 * always correct. Does not reconcile (reads never write).
 */
export async function getWorkspaceManifestSnapshotPreferred(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** See {@link getWorkspaceManifestSnapshotFromDb}. Default off. */
    omitEmbeddings?: boolean;
    /** See {@link getWorkspaceManifestSnapshot}. */
    readableSpaceIds?: readonly string[];
  }
): Promise<WorkspaceManifestSnapshot | null> {
  if (isPgSourceOfTruthEnabled()) {
    const fromDb = await this.getWorkspaceManifestSnapshotFromDb(args);
    if (fromDb) return fromDb;
    // Every row revoked is an empty workspace, not a cold one (`scopeKnownToPg`).
    if (await this.scopeKnownToPg(args.workspaceId, undefined)) return null;
    // PG empty under PG-truth → object-store fallback. Flag it if the object store has atoms (drift).
    const fromStore = await this.getWorkspaceManifestSnapshot(args);
    recordKgReadFallback(
      { workspaceId: args.workspaceId },
      fromStore?.atoms.length ?? 0
    );
    return stripEmbeddingsIfAsked(fromStore, args.omitEmbeddings);
  }
  return stripEmbeddingsIfAsked(
    await this.getWorkspaceManifestSnapshot(args),
    args.omitEmbeddings
  );
}

/**
 * The atoms `/graph` shows when a Space is picked.
 *
 * A Space access lives in the atom's `scope:project:` tag, never in the
 * `kg_atoms.spaceId` column, which is null for workspace-scoped atoms
 * (convention, `Fact`, memory-chunk). The per-space manifest is therefore
 * empty for every Space. This is the `computeFleetReach` shape, and recall reads the
 * same way (`filterWorkspaceAtomsByScope`), so `/graph` agrees with what an agent
 * receives. It is separate from `getManifestSnapshotFromDb`, which is on the recall
 * hot path and diffed against the object store. A `scope:workspace` atom reaches every Space, so a
 * Space's graph is its own atoms plus the workspace-wide ones.
 */
export async function getSpaceGraphSnapshot(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    /** See {@link getWorkspaceManifestSnapshotFromDb}. Default OFF. */
    omitEmbeddings?: boolean;
  }
): Promise<KnowledgeManifest | null> {
  const { workspaceId, spaceId } = args;

  const snapshot = await this.getWorkspaceManifestSnapshotPreferred({
    workspaceId,
    omitEmbeddings: args.omitEmbeddings,
  });
  if (!snapshot) return null;

  const atoms = this.filterWorkspaceAtomsByScope(
    snapshot.atoms as WorkspaceManifestEntry[],
    { workspaceId, spaceId }
  );
  // An empty result is `null`, not an empty manifest: the controller and the
  // renderer both read `manifest === null` as "no graph here", and a Space that
  // genuinely holds nothing must land on that state rather than on a canvas
  // drawing zero nodes.
  if (atoms.length === 0) return null;

  return {
    schemaVersion: KG_SCHEMA_VERSION,
    spaceId,
    updatedAt: snapshot.updatedAt,
    atoms,
  };
}

/**
 * How many atoms each Space's graph would draw, for the `/graph` space dropdown's
 * enabled state and count. One load, N filters (the `computeFleetReach` contract):
 * the workspace is read once and filtered in memory, instead of one manifest read
 * per space. Reads with `omitEmbeddings` because it returns counts and never
 * touches a vector.
 */
export async function countAtomsBySpaceScope(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceIds: readonly string[];
  }
): Promise<Map<string, number>> {
  const { workspaceId, spaceIds } = args;

  const counts = new Map<string, number>();
  if (spaceIds.length === 0) return counts;

  const snapshot = await this.getWorkspaceManifestSnapshotPreferred({
    workspaceId,
    omitEmbeddings: true,
  });
  const atoms = (snapshot?.atoms ?? []) as WorkspaceManifestEntry[];

  for (const spaceId of new Set(spaceIds)) {
    counts.set(
      spaceId,
      this.filterWorkspaceAtomsByScope(atoms, { workspaceId, spaceId }).length
    );
  }
  return counts;
}

/**
 * Postgres-backed sibling of `getManifestSnapshot` (single space).
 * Reads the space's live atoms from `kg_atoms`; no cross-manifest edges (the
 * the object store `getManifestSnapshot` returns the raw space manifest with only its
 * persisted intra-manifest edges, so this does too). `schemaVersion` is fixed
 * and `updatedAt` is the most-recent row write (the manifest-level timestamp is
 * not reconstructable from atoms-only PG; parity compares atom + edge content,
 * not this metadata, exactly as it excludes edge `createdAt`).
 */
export async function getManifestSnapshotFromDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
  }
): Promise<KnowledgeManifest | null> {
  const { workspaceId, spaceId } = args;

  const rows = await this.prisma.kgAtom.findMany({
    where: { workspaceId, spaceId, reverted: false },
  });
  if (rows.length === 0) return null;

  let latestUpdatedAt = '';
  const atoms = rows.map((row) => {
    const rowUpdatedAt = row.updatedAt.toISOString();
    if (rowUpdatedAt > latestUpdatedAt) latestUpdatedAt = rowUpdatedAt;
    return withSpaceNames(row.body) as unknown as ManifestEntry;
  });

  return {
    schemaVersion: KG_SCHEMA_VERSION,
    spaceId,
    updatedAt: latestUpdatedAt || new Date().toISOString(),
    atoms,
  };
}
