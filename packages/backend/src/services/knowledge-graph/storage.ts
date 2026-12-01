// Shapes and constants of the manifest store: caches, writes, snapshots and the outbox.

import { Prisma, ContextOutboxKind, ContextOutboxStatus } from '@prisma/client';
import MiniSearch from 'minisearch';

import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';
import {
  STORED_FACT_REVOKE_WRITER,
  STORED_FACT_UPSERT_WRITER,
} from '@/lib/kg/stored-values';
import {
  EXTERNAL_EDGE_TYPES,
  type ManifestEntry,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import { evaluateScopeTags } from '../scope-tags';

export interface PrismaLike {
  convention: {
    updateMany: (args: {
      where: { id: { in: string[] }; autoProvisional?: boolean };
      // Either bump injection counts (reinforcement) or flip the provisional
      // marker on graduation. Distinct data shapes, one method.
      data:
        | { injectionCount: { increment: number } }
        | { autoProvisional: boolean };
    }) => Promise<unknown>;
    findMany: (args: {
      where: {
        workspaceId: string;
        status?: { in: Array<'ACTIVE' | 'DRAFT' | 'ARCHIVED'> };
      };
      select?: Record<string, unknown>;
    }) => Promise<unknown[]>;
  };
  kGEvent: {
    createMany: (args: {
      data: {
        workspaceId: string;
        spaceId?: string | null;
        type: 'INJECTION' | 'RETRIEVAL' | 'REVIEW_CATCH' | 'REINFORCEMENT';
        atomId: string;
        taskAtomId?: string | null;
        weight?: number | null;
      }[];
      skipDuplicates?: boolean;
    }) => Promise<unknown>;
  };
  stagedMemoryChunk?: {
    findMany: (args: {
      where: Record<string, unknown>;
      select?: Record<string, unknown>;
    }) => Promise<unknown[]>;
  };
  // reinforceFromCompletion enqueues the durable
  // `CONVENTION_GRADUATE` flip here (inline on the passed client, like the
  // STORE_MANIFEST_SPACE write, to avoid the KG-outbox service cycle).
  contextOutboxEvent: {
    create: (args: {
      data: {
        workspaceId: string;
        kind: ContextOutboxKind;
        payload: Prisma.JsonObject;
      };
    }) => Promise<unknown>;
  };
}

export interface CachedIndex {
  index: MiniSearch<IndexDoc>;
  etag: string;
  builtAt: Date;
}

export interface CachedMergedIndex {
  index: MiniSearch<IndexDoc>;
  wsEtag: string;
  projEtag: string;
  builtAt: Date;
}

export interface IndexDoc {
  id: string;
  body: string;
  tagsText: string;
}

export interface AtomWrite {
  key: string;
  body: string;
}

/**
 * Recover an atom id from its object-store `.md` key. Both `KG_STORE_PATHS.atom` and
 * `.workspaceAtom` end in `.../atoms/{atomId}.md`, so the same matcher serves
 * space- and workspace-scoped writes. It turns a mutator's `atomWrites` into the
 * `forceIds` set `persistAtomsToDb` force-upserts, without threading ids through
 * every mutator's return shape.
 */
function atomIdFromKey(key: string): string | null {
  const match = /\/atoms\/(.+)\.md$/.exec(key);
  return match ? match[1] : null;
}

export function atomWritesToForceIds(
  atomWrites: readonly AtomWrite[]
): Set<string> {
  const ids = new Set<string>();
  for (const w of atomWrites) {
    const id = atomIdFromKey(w.key);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Workspace-manifest writerTypes whose only live caller is the retry-backed outbox
 * dispatch (CONVENTION/FACT upsert and revoke). For these a PG shadow-write
 * failure rethrows out of `mutateWorkspaceManifest` so the outbox row stays PENDING
 * and retries on its backoff schedule until `kg_atoms` has the row. Every other
 * writer (memory-chunk, the space path, reinforcement, decay, session-usage)
 * keeps swallowing the error, since there is no retry to feed, and is healed by
 * the scheduled reconcile. Mirrors `ContextOutboxKind`.
 */
export const OUTBOX_BACKED_WORKSPACE_WRITERS: ReadonlySet<string> = new Set([
  'convention-upsert',
  'convention-revoke',
  STORED_FACT_UPSERT_WRITER,
  STORED_FACT_REVOKE_WRITER,
]);

/**
 * Typed back-references denormalized out of an atom's `body` into indexed
 * `kg_atoms` columns. They give the filter paths (`WHERE conventionId = ?`) and
 * the join keys the reconcile query LEFT JOINs against. Everything not extracted
 * here still lives in the verbatim JSON `body`.
 *
 * This interface is spread straight into `db.kgAtom.upsert()`, so every key must be
 * a real column: a stale key makes the upsert throw `Unknown argument` on every
 * prose atom, and `tsc` cannot catch it because it checks no excess properties in
 * a spread.
 */
interface AtomBackRefs {
  conventionId: string | null;
  factId: string | null;
  agentRunId: string | null;
  filePath: string | null;
  userId: string | null;
}

export function extractAtomBackRefs(atom: ManifestEntry): AtomBackRefs {
  const refs: AtomBackRefs = {
    conventionId: null,
    factId: null,
    agentRunId: null,
    filePath: null,
    userId: null,
  };
  switch (atom.type) {
    case 'convention':
      refs.conventionId = atom.conventionId;
      break;
    case STORED_FACT_ATOM_TYPE:
      refs.factId = atom[STORED_FACT_ID_KEY];
      break;
    case 'memory-chunk':
      refs.filePath = atom.filePath;
      break;
    case 'run-outcome':
      refs.agentRunId = atom.agentRunId;
      break;
  }
  return refs;
}

/**
 * How long a built MiniSearch index may be reused.
 *
 * Deliberately not shared with `RECALL_SNAPSHOT_TTL_MS` below. These entries are
 * keyed per principal (`principalCacheKey`) and hold manifest content already
 * redacted for that principal, so this number is also the window in which someone
 * whose access was just revoked keeps being served an index built while they had
 * it. The snapshot caches the scope's raw rows and is redacted per call, so it can
 * afford a longer TTL and this cannot.
 */
export const INDEX_TTL_MS = 5 * 60 * 1000;

/**
 * How long the recall snapshot (the scope's raw rows, pre-redaction) may be reused.
 *
 * A backstop, not the correctness mechanism. Every content write calls
 * `invalidateIndex` for its scope (governance-only writers skip it, see
 * `GOVERNANCE_ONLY_WRITER_TYPES`), so a new atom reaches the next recall whatever
 * this says. The TTL bounds the one write invalidation cannot see: one committed
 * by a different task during a rolling deploy. `loadScopeAtomsForRecall` is slow
 * on a miss (it re-reads the whole workspace manifest), so the TTL is long.
 * Do not raise it while the service can run more than one task.
 */
export const RECALL_SNAPSHOT_TTL_MS = 30 * 60 * 1000;
export const CAS_BASE_BACKOFF_MS = 50;
export const CAS_MAX_RETRIES = 5;

/**
 * How many atom `.md` uploads the async object-store DR projector keeps in flight. The
 * projection is background work behind an already-committed PG write, so it
 * trades wall-clock for staying off the request path's back: nothing waits on
 * it, and the outbox retries a failure.
 */
export const STORE_DR_UPLOAD_CONCURRENCY = 8;

/**
 * How long a governance-only write's object-store DR projection waits, so the writes in that
 * window share one projection of the scope (`runPgTruthMutation`).
 *
 * Each projection re-PUTs the whole scope manifest, and most writes are
 * governance-only (serve touches, session usage) that move only `confidence` and
 * the serve clocks. Their readers are provisional decay (windows of days) and the
 * no-context top-K, so minutes of lag change neither. Content writes still
 * space at once.
 */
export const GOVERNANCE_DR_DEFER_MS = 10 * 60 * 1000;

/**
 * A check a manifest write asks right before it
 * writes, under the scope's advisory lock. `false` skips the write.
 */
export type ManifestAdmit = (
  client: Prisma.TransactionClient
) => Promise<boolean>;

/**
 * Is a projection of this scope already queued for LATER? Only a row not yet
 * due counts: one due now may already be reading PG, before this write commits.
 * The scope lives in the JSON payload, so it is matched in JS over the few
 * pending rows, as `ContextOutboxService.hasNewerPendingProjection` does.
 */
export async function hasDeferredProjection(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  spaceId: string | null
): Promise<boolean> {
  const pending = await tx.contextOutboxEvent.findMany({
    where: {
      workspaceId,
      kind: ContextOutboxKind.STORE_MANIFEST_SPACE,
      status: ContextOutboxStatus.PENDING,
      nextAttemptAt: { gt: new Date() },
    },
    select: { payload: true },
  });
  return pending.some((row) => {
    const payload = row.payload as Prisma.JsonObject;
    const rowSpaceId =
      typeof payload.spaceId === 'string' ? payload.spaceId : null;
    return rowSpaceId === spaceId;
  });
}

/**
 * Object tag on every write of the PG→store DR projection (`spaceScopeToStore`). A
 * lifecycle rule on the uploads bucket (`expire-noncurrent-kg-dr-projection`) keys
 * on it to expire superseded versions sooner than the bucket default. Only these
 * objects, because Postgres is their source of truth: an old version is never the
 * only copy of anything, and the whole-scope manifest is re-PUT on every KG write.
 */
export const KG_DR_PROJECTION_TAGS: Readonly<Record<string, string>> = {
  'harbor-retention': 'kg-dr-projection',
};

/**
 * The writer types whose `prev` must include plan-archived atoms, and nothing
 * else. Both are bidirectional and non-destructive: they mark an atom
 * `reverted: true` plus a marker (`planArchivedAt` / `capArchivedAt`) while keeping
 * it in the manifest, then later clear both. The restore direction can only see its
 * own archived atoms if the write-path loader stops filtering them out (see
 * `loadScopeAtomsFromDb`'s `includeArchived`). Add a writer here only if it is
 * bidirectional over its own marker; otherwise it would get reverted atoms back in
 * its `prev` with no gate to stop it re-admitting them.
 */
export const PLAN_FENCE_WRITER_TYPES: ReadonlySet<string> = new Set([
  'retention-sweep',
  'cap-sweep',
]);

/**
 * Writers that only move governance numbers
 * (`confidence`, `lastAccessedAt`) and touch nothing the retrieval index or
 * the recall snapshot is built from: body, tags, presence in the live set, scope. A commit by
 * one of these evicts neither. Two authors: `recordSuccessfulInjection` (the
 * +0.01 retrieval touch) and `applyPositiveReinforce` (session usage, capture
 * dedupe). Keep the set in step with what those mutators spread onto the atom;
 * a writer that starts editing `tags` or `body` must leave it.
 */
const GOVERNANCE_ONLY_WRITER_TYPES: ReadonlySet<string> = new Set([
  'reinforcement',
  'reinforcement-workspace',
  'session-usage',
  'session-usage-workspace',
  'capture-dedupe',
  'capture-dedupe-workspace',
]);

export function isGovernanceOnlyWriter(writerType: string): boolean {
  return GOVERNANCE_ONLY_WRITER_TYPES.has(writerType);
}

/**
 * How many scopes the recall snapshot keeps in memory. Prod is one workspace on
 * one 1 GB task and a parsed 12 MB manifest is tens of MB of objects, so this is
 * a ceiling against a multi-tenant surprise, not a working set.
 */
export const RECALL_SNAPSHOT_MAX_SCOPES = 8;

export interface RecallSnapshot {
  /**
   * The scope's atoms, or `null` when the scope genuinely has none.
   *
   * A cached `null` is a FACT, not a missing entry. "We looked and this scope
   * is empty" is exactly as cacheable as a list of atoms, and `invalidateIndex`
   * marks the whole workspace stale on any content write, so a scope that gains
   * its first atom re-reads it on the next recall.
   */
  readonly loaded: { atoms: ManifestEntry[]; updatedAt: string } | null;
  readonly loadedAt: number;
  /**
   * Each atom's row `updatedAt` (ms) when it was read: what a refresh compares
   * against to fetch only the rows that changed. Empty when `loaded` is null.
   */
  readonly versions: ReadonlyMap<string, number>;
  /**
   * A content write landed since this was read (`invalidateIndex`). The next
   * read refreshes the changed rows before serving, instead of reloading the
   * whole scope.
   */
  readonly stale: boolean;
}

// The embedding model for prose semantic recall lives in the shared
// `@/lib/kg/embedding-model` module so the contradiction detector pins the same
// literal (no cross-subsystem model drift). Stored on the atom
// so a model change is detectable + re-embeddable; passed explicitly at every
// embed call below so the stored `embeddingModel` tag is truthful, not a bet on
// the package default matching.

// Postgres is the transactional source of truth for the KG: writes commit to PG
// (one transaction: advisory lock, load, mutate, persist, enqueue object-store projection),
// reads serve PG, and the object store is async DR. On by default; `KG_PG_SOURCE_OF_TRUTH=false`
// is the emergency kill switch that falls back to the store-etag-CAS write and object-store read
// path. Read at call time so a flip takes effect without a restart.
export const isPgSourceOfTruthEnabled = (): boolean =>
  process.env.KG_PG_SOURCE_OF_TRUTH !== 'false';

// Observability for the PG→store read fallback. A fallback that yields a non-empty the object store
// result means PG was unexpectedly empty for a scope the object store still has atoms for (a
// missing backfill or PG drift), which must be seen rather than silently served
// stale. The empty/empty case (a new scope) emits nothing. The fallback still
// returns the object-store data.
export const recordKgReadFallback = (
  scope: { workspaceId: string; spaceId?: string | null },
  storeAtomCount: number
): void => {
  if (storeAtomCount <= 0) return;
  counter('kg.read.pg_empty_s3_fallback', {
    workspaceId: scope.workspaceId,
    spaceId: scope.spaceId ?? '_workspace',
  });
  logger.warn(
    '[kg] PG read empty but the object store has atoms: serving object-store fallback (possible missing backfill / PG drift)',
    {
      workspaceId: scope.workspaceId,
      spaceId: scope.spaceId ?? null,
      storeAtomCount,
    }
  );
};

/**
 * The JS half of `omitEmbeddings`, for the object-store arm only.
 *
 * The PG arm strips in SQL (`body - 'embedding'`); this gives the DTO the same
 * shape whichever store answered. Returns a new atom array: the object-store loader caches
 * its manifests, so deleting the key in place would poison the cached entry for the
 * recall paths that need it.
 */
export function stripEmbeddingsIfAsked<
  T extends { atoms: ManifestEntry[] } | null,
>(snapshot: T, omitEmbeddings?: boolean): T {
  if (!snapshot || !omitEmbeddings) return snapshot;
  return {
    ...snapshot,
    atoms: snapshot.atoms.map(({ embedding: _embedding, ...rest }) => rest),
  };
}

interface SnapshotAtoms {
  wsAtoms: ManifestEntry[];
  projAtoms: ManifestEntry[];
}

/**
 * Security: the atoms of a workspace snapshot that a caller reaching
 * `readableSpaceIds` may see.
 *
 * A Space lives in an atom's `scope:project:` tags (see `getSpaceGraphSnapshot`),
 * read with the ladder recall uses: no scope tag or `scope:workspace` reaches
 * everyone, space tags reach their Spaces, an unrecognized tag reaches no one. An
 * edge into an atom the caller cannot see goes too, since the id alone names it.
 * Returns new atoms for the reason {@link stripEmbeddingsIfAsked} gives.
 * `undefined` leaves the snapshot whole, for readers that serve no person.
 */
export function keepReachable(
  atoms: SnapshotAtoms,
  readableSpaceIds: readonly string[] | undefined
): SnapshotAtoms {
  if (!readableSpaceIds) return atoms;
  const chain = { spaceIds: readableSpaceIds };
  const reaches = (atom: ManifestEntry): boolean =>
    evaluateScopeTags(atom.tags, chain).allowed;
  const wsAtoms = atoms.wsAtoms.filter(reaches);
  const projAtoms = atoms.projAtoms.filter(reaches);

  const visible = new Set([...wsAtoms, ...projAtoms].map((atom) => atom.id));
  const withVisibleEdges = (atom: ManifestEntry): ManifestEntry => ({
    ...atom,
    edges: atom.edges.filter(
      (edge) =>
        EXTERNAL_EDGE_TYPES.includes(edge.type) || visible.has(edge.targetId)
    ),
  });
  return {
    wsAtoms: wsAtoms.map(withVisibleEdges),
    projAtoms: projAtoms.map(withVisibleEdges),
  };
}

/** An atom file: YAML front matter, then the body. */
export const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
