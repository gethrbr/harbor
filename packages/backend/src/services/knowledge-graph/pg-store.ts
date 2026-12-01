// The database as the source of truth: atom writes, ledger rows, projection to the object store and reconciles.

import { Prisma, ContextOutboxKind } from '@prisma/client';

import {
  type AtomMembershipDelta,
  diffLiveMembership,
  type KgLedgerCause,
  type KgLedgerContext,
  recordCorpusLedger,
} from '@/lib/kg/corpus-ledger';
import {
  manifestWithSpaceNames,
  withSpaceNames,
} from '@/lib/kg/legacy-space-names';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_DRIFT_GAUGE,
} from '@/lib/kg/stored-values';
import {
  KG_STORE_PATHS,
  KG_SCHEMA_VERSION,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
} from '@/lib/types/knowledge-graph';
import { counter, gauge } from '@/lib/utils/metrics.util';

import {
  atomWritesToForceIds,
  extractAtomBackRefs,
  STORE_DR_UPLOAD_CONCURRENCY,
  GOVERNANCE_DR_DEFER_MS,
  hasDeferredProjection,
  KG_DR_PROJECTION_TAGS,
  PLAN_FENCE_WRITER_TYPES,
  isGovernanceOnlyWriter,
  isPgSourceOfTruthEnabled,
} from './storage';
import type { AtomWrite, ManifestAdmit } from './storage';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * The three funnels' one call into the corpus ledger.
 *
 * A funnel is the right host and `persistAtomsToDb` is not, even though the
 * delta is computed there: the funnel is the SEMANTIC act (it knows the writer
 * and can carry a cause), while `persistAtomsToDb` is also the projection
 * repairs' workhorse, and those pass `prevAtoms: []` - under them every healed
 * row reads as an admission. Three funnels ledger; three repairs do not, and
 * `knowledge-graph.corpus-ledger.test.ts` pins both halves.
 */
export async function recordLedger(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
    delta: AtomMembershipDelta;
    writerType: string;
    ledgerCause?: KgLedgerCause;
  }
): Promise<void> {
  const { workspaceId, spaceId, delta, writerType, ledgerCause } = args;
  if (delta.admittedIds.length === 0 && delta.retiredIds.length === 0) return;
  await recordCorpusLedger({
    db: this.prisma,
    workspaceId,
    spaceId,
    delta,
    ledger: {
      writerType,
      ...(ledgerCause ? { cause: ledgerCause } : {}),
    } satisfies KgLedgerContext,
  });
}

/**
 * Shadow-write the prev to next atom delta into the `kg_atoms` Postgres table after
 * the object-store manifest CAS succeeds. the object store stays the source of record; this is a projection
 * over the delta (not the whole `next` manifest), so a single-atom write touches one
 * row. Callers wrap it so a Postgres failure never breaks the committed object-store write.
 *
 * It also returns the live-set delta it wrote: the one place that sees an
 * atom enter or leave recall, on both write paths and scopes. The semantic funnels
 * turn it into `ADMITTED`/`RETIRED` ledger rows after their write commits; the
 * projection repairs ignore it, since they pass `prevAtoms: []` and every healed
 * row would read as an admission. See `diffLiveMembership`.
 */
export async function persistAtomsToDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
    prevAtoms: readonly ManifestEntry[];
    nextAtoms: readonly ManifestEntry[];
    /**
     * Atom ids the caller actually wrote this event (derived from the mutator's
     * `atomWrites`). They are upserted unconditionally, even when byte-identical to
     * `prevAtoms`, so an outbox retry after a PG blip re-creates a row that drifted out
     * of `kg_atoms` while the object store holds it. Peers (edge back-refs) and the bulk backfill stay
     * delta-gated, so writes stay proportional to real change.
     */
    forceIds?: ReadonlySet<string>;
    /**
     * Optional enclosing transaction. When the
     * PG-truth write path passes a `tx`, the atom upserts/revokes participate in
     * the caller's single transaction (advisory-lock → load → mutate → persist →
     * enqueue → commit) so the authoritative write is atomic. When absent (the
     * store-truth path and the other callers) this self-transacts via
     * `this.prisma.$transaction(ops)`.
     */
    tx?: Prisma.TransactionClient;
  }
): Promise<AtomMembershipDelta> {
  const { workspaceId, spaceId, forceIds, tx } = args;
  const db = tx ?? this.prisma;

  // Redact free-text secrets before they reach `kgAtom.body`. Both sides
  // are redacted so the `JSON.stringify(prev) === JSON.stringify(atom)`
  // skip-check stays consistent regardless of whether `prevAtoms` came from an
  // already-redacted store (object-store manifest / PG) or an in-memory mutator result;
  // redaction is idempotent, so a clean atom is unchanged.
  const prevAtoms = args.prevAtoms.map((a) => this.redactAtomSecrets(a));
  const nextAtoms = args.nextAtoms.map((a) => this.redactAtomSecrets(a));

  const prevById = new Map<string, ManifestEntry>();
  for (const atom of prevAtoms) prevById.set(atom.id, atom);

  // The ledger's delta, taken over LIVE atoms and taken BEFORE the ops
  // are built, because the two questions are different: `ops` is "what has to
  // be written", this is "what entered or left recall". An atom whose
  // `reverted` flipped in place is one op and one retirement; an unchanged
  // atom the caller force-upserts is one op and neither.
  const delta = diffLiveMembership(prevAtoms, nextAtoms);

  const nextIds = new Set<string>();
  const ops: Prisma.PrismaPromise<unknown>[] = [];

  for (const atom of nextAtoms) {
    nextIds.add(atom.id);
    const prev = prevById.get(atom.id);
    // Unchanged atom → skip; keeps writes proportional to actual change.
    // Except atoms the caller wrote this event (`forceIds`): always upsert so a
    // retry heals a PG row that's missing/stale while object-store-prev has it identical.
    if (
      !forceIds?.has(atom.id) &&
      prev &&
      JSON.stringify(prev) === JSON.stringify(atom)
    )
      continue;

    const data = {
      workspaceId,
      spaceId,
      type: atom.type,
      body: atom as unknown as Prisma.InputJsonValue,
      tags: atom.tags ?? [],
      confidence: atom.confidence,
      reverted: atom.reverted,
      isSeed: atom.isSeed ?? false,
      ...extractAtomBackRefs(atom),
      storeKey: atom.storeKey ?? null,
      atomCreatedAt: atom.created ? new Date(atom.created) : null,
      lastAccessedAt: atom.lastAccessedAt
        ? new Date(atom.lastAccessedAt)
        : null,
      lastReinforcedAt: atom.lastReinforcedAt
        ? new Date(atom.lastReinforcedAt)
        : null,
      // Mirror the cap-archive marker to a top-level column
      // so the daily sweep can find restore candidates without scanning bodies.
      capArchivedAt: atom.capArchivedAt ? new Date(atom.capArchivedAt) : null,
      // Mirror the source-ACL stamp so the coverage gauge and the backfill sweep can find
      // atoms without scanning bodies. A pure mirror: `?? null`, not `?? 'WORKSPACE'`.
      // Defaulting here would make the column disagree with the body (the source of
      // record) and make "nobody stamped this" indistinguishable from "a writer proved it
      // is workspace-wide".
      sourceVisibility: atom.sourceVisibility ?? null,
      aclPrincipals: atom.aclPrincipals ?? [],
      aclVersion: atom.aclVersion ?? null,
    };

    // Identity is composite (workspaceId, id): atom ids are not globally unique
    // (memory-chunk ids repeat across workspaces for same-named files), so the selector
    // must include workspaceId or a write could clobber another tenant.
    ops.push(
      db.kgAtom.upsert({
        where: { workspaceId_id: { workspaceId, id: atom.id } },
        create: { id: atom.id, ...data },
        update: data,
      })
    );
  }

  // Atoms dropped from the manifest entirely → revoke (atoms are reverted, never
  // hard-deleted; reverted-in-place atoms are caught above as "changed").
  // Scoped by workspaceId so a revoke can only ever touch this tenant's rows.
  const revokedIds = [...prevById.keys()].filter((id) => !nextIds.has(id));
  if (revokedIds.length > 0) {
    ops.push(
      db.kgAtom.updateMany({
        where: { workspaceId, id: { in: revokedIds } },
        data: { reverted: true },
      })
    );
  }

  if (ops.length === 0) return delta;
  // With an injected `tx` the ops already belong to the caller's transaction:
  // await them directly (sequentially, to stay safe inside an interactive txn).
  // Without one, self-transact (the store-truth path).
  if (tx) {
    for (const op of ops) await op;
    return delta;
  }
  await this.prisma.$transaction(ops);
  return delta;
}

/**
 * The raw-PG write-path loader. Reconstructs the manifest-shaped `prev` a mutator
 * expects, reading only `kg_atoms` (no object store) for one scope, under the advisory lock.
 *   - Filters `reverted: false` for every writer except the two plan fences: an
 *     ordinary revoke splices the atom out of the manifest and `persistAtomsToDb`
 *     marks the row `reverted = true`. The plan fences keep a `reverted: true` atom
 *     in the manifest so the archive is restorable; see `includeArchived`.
 *   - `body` is the whole atom including persisted intra-scope edges.
 *   - Order is `atomCreatedAt asc, id asc`, matching the object-store manifest.
 * Returns `null` for a cold scope; mutators then build a fresh empty manifest.
 */
export async function loadScopeAtomsFromDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
    /**
     * The enclosing PG-truth transaction. Must be passed on the write path so the load
     * runs on the same transaction the advisory lock serializes: reading via
     * `this.prisma` would escape the lock and could observe a racing writer.
     */
    tx?: Prisma.TransactionClient;
    /**
     * Load `reverted` atoms into `prev` as well. Defaults to false: "the manifest" means
     * the live set to every ordinary writer, and widening that would hand revoked
     * atoms back to recall.
     *
     * Only the two plan-fence sweeps (`retention-sweep`, `cap-sweep`) may set it. Their
     * archive half marks an atom `reverted: true` and keeps it in the manifest, so
     * without this flag an archived atom is absent from `prev` and the restore half,
     * which scans `prev.atoms` for its own marker, finds nothing. Not a general "see
     * everything" switch: a correctness revert (decay, revoke) carries no marker, so it
     * matches neither sweep gate and is never resurrected.
     */
    includeArchived?: boolean;
  }
): Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null> {
  const { workspaceId, spaceId, tx, includeArchived = false } = args;
  const db = tx ?? this.prisma;

  const rows = await db.kgAtom.findMany({
    where: {
      workspaceId,
      spaceId,
      ...(includeArchived ? {} : { reverted: false }),
    },
    orderBy: [{ atomCreatedAt: 'asc' }, { id: 'asc' }],
  });
  if (rows.length === 0) return null;

  let latestUpdatedAt = '';
  const atoms = rows.map((row) => {
    const rowUpdatedAt = row.updatedAt.toISOString();
    if (rowUpdatedAt > latestUpdatedAt) latestUpdatedAt = rowUpdatedAt;
    return withSpaceNames(row.body) as unknown as ManifestEntry;
  });

  return { atoms, updatedAt: latestUpdatedAt || new Date().toISOString() };
}

/**
 * The PG-truth write core, shared by both mutate funnels (space: `spaceId` set;
 * workspace: `spaceId = null`). One Postgres transaction:
 *   1. `pg_advisory_xact_lock(hashtext(scopeKey))` serializes writers per scope.
 *   2. Load the scope's atoms from `kg_atoms` into a manifest-shaped `prev`.
 *   3. `mutator(prev)` returns `{ next, atomWrites }`, as on the object-store path.
 *   4. `persistAtomsToDb(delta, tx)`: the authoritative write.
 *   5. Enqueue the object-store DR projection on the same transaction.
 *   6. Commit: the write is visible to the next PG read, with no drift.
 * the object store is not touched here; it follows asynchronously. A failure in steps 3 to 5 rolls
 * the whole operation back.
 */
export async function runPgTruthMutation<
  M extends KnowledgeManifest | WorkspaceKnowledgeManifest,
>(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
    writerType: string;
    /** An explicit ledger cause, for acts the writer type cannot name. */
    ledgerCause?: KgLedgerCause;
    /** See `ManifestAdmit`. Asked under the advisory lock. */
    admit?: ManifestAdmit;
    mutator: (prev: M | null) => {
      next: M;
      atomWrites: AtomWrite[];
      noChange?: boolean;
    };
  }
): Promise<void> {
  const { workspaceId, spaceId, writerType, ledgerCause, mutator, admit } =
    args;
  const scope = spaceId ?? '_workspace';
  const scopeKey = `${workspaceId}:${scope}`;
  counter('kg.manifest.pg_truth_attempts', { writerType, scope });

  // Filled inside the transaction, spent after it commits. Declared out here because
  // the ledger write must not ride the authoritative transaction: see the FK argument
  // on `recordCorpusLedger`.
  let delta: AtomMembershipDelta | null = null;
  // A governance-only write (the +0.01 retrieval touch, the +0.02 session
  // reinforcement) changes `confidence` and `lastAccessedAt` and nothing the retrieval
  // index or recall snapshot is built from, so it evicts neither. The snapshot's TTL
  // (`RECALL_SNAPSHOT_TTL_MS`) bounds how long recall serves the pre-touch numbers. The
  // touch never reads the snapshot: `runPgTruthMutation` builds `prev` inside its own
  // transaction under the advisory lock, so `shouldTouch` sees the current value.
  const governanceOnly = isGovernanceOnlyWriter(writerType);
  let mutated = false;

  await this.prisma.$transaction(async (tx) => {
    // (1) Per-scope advisory lock, the concurrency control in place of the object-store etag
    // CAS. hashtext(text) returns int4; collisions across scopeKeys only add harmless
    // serialization. Uses `$executeRaw`, not `$queryRaw`: `pg_advisory_xact_lock`
    // returns SQL `void`, which Prisma's `$queryRaw` cannot deserialize against a real
    // Postgres.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${scopeKey}))`;

    // (1.5) The caller's last word, asked under the
    // lock so no other write to this scope can land between the answer and
    // the write it guards.
    if (admit && !(await admit(tx))) return;

    // (2) Load the scope's atoms from PG (under the lock) → manifest-shaped prev.
    // The plan fences load the archived atoms too: they are the only writers
    // whose job is to find `reverted` atoms and put them back, and the live-only
    // filter hides exactly the rows they exist to restore. See
    // `loadScopeAtomsFromDb`'s `includeArchived`.
    const loaded = await this.loadScopeAtomsFromDb({
      workspaceId,
      spaceId,
      tx,
      includeArchived: PLAN_FENCE_WRITER_TYPES.has(writerType),
    });
    const prev = (
      loaded
        ? spaceId !== null
          ? {
              schemaVersion: KG_SCHEMA_VERSION,
              spaceId,
              updatedAt: loaded.updatedAt,
              atoms: loaded.atoms,
            }
          : {
              schemaVersion: KG_SCHEMA_VERSION,
              workspaceId,
              updatedAt: loaded.updatedAt,
              atoms: loaded.atoms,
            }
        : null
    ) as M | null;

    // (2.5) Snapshot the loaded atom set before the (possibly in-place) mutation. The
    // revoke mutators splice `prev.atoms` in place and return `next: prev`, so passing
    // `prev.atoms` as `prevAtoms` would make `revokedIds = prev - next` empty and the
    // revoked atom's row would never flip `reverted: true`. A shallow copy preserves the
    // pre-mutation atom set; upserts (via `forceIds`) and in-place field edits are
    // unaffected.
    const prevAtomsSnapshot = prev ? [...prev.atoms] : [];

    // (3) Mutate, in memory.
    const { next, atomWrites, noChange } = mutator(prev);
    if (noChange) return;
    mutated = true;

    // (4) Authoritative write on the same txn. No swallow: a PG failure rolls
    // the whole op back.
    delta = await this.persistAtomsToDb({
      workspaceId,
      spaceId,
      prevAtoms: prevAtomsSnapshot,
      nextAtoms: next.atoms,
      forceIds: atomWritesToForceIds(atomWrites),
      tx,
    });

    // (5) Enqueue the `STORE_MANIFEST_SPACE` DR projection on `tx` so it commits with the
    // authoritative write. It writes `contextOutboxEvent` directly, not through
    // ContextOutboxService.enqueue, to avoid the KG-outbox service cycle. The scope
    // rides in `payload.spaceId` (`null` means workspace). The worker coalesces to
    // latest. A governance-only write joins one deferred projection per scope
    // (`GOVERNANCE_DR_DEFER_MS`): later writes find it pending and add none.
    if (
      !governanceOnly ||
      !(await hasDeferredProjection(tx, workspaceId, spaceId))
    ) {
      await tx.contextOutboxEvent.create({
        data: {
          workspaceId,
          kind: ContextOutboxKind.STORE_MANIFEST_SPACE,
          payload: { spaceId },
          ...(governanceOnly
            ? { nextAttemptAt: new Date(Date.now() + GOVERNANCE_DR_DEFER_MS) }
            : {}),
        },
      });
    }
    // `kg.manifest.size_bytes` is not gauged here: serialising the whole scope inside
    // the transaction on every content write is costly. `spaceScopeToStore` reads it off
    // the buffer it uploads.
  });

  // (6) Commit succeeded, so visible to the next PG read. Drop the now-stale
  // in-memory retrieval index for this scope (same as the store-truth path),
  // unless nothing changed, or only governance numbers did (see
  // `governanceOnly` above).
  if (mutated && !governanceOnly) this.invalidateIndex(workspaceId, scope);
  counter('kg.manifest.pg_truth_commits', { writerType, scope });

  // (7) The ledger, after the commit. A row here means an atom really
  // entered or left recall: the transaction that moved it has landed, and a
  // rolled-back mutation reaches this line not at all.
  if (delta) {
    await this.recordLedger({
      workspaceId,
      spaceId,
      delta,
      writerType,
      ledgerCause,
    });
  }
}

/**
 * The async object-store DR projector. Rebuilds one scope's object-store artifacts (the manifest blob
 * and each live atom's `.md` file) from the current `kg_atoms` state and writes them
 * last-writer-wins (plain `uploadFile`, not the etag CAS), since on a PG-truth
 * workspace nothing reads the object store for correctness. Invoked by the outbox worker.
 *
 * Reading live PG state makes it coalesce to latest: each drain spaces the newest
 * committed state, so replaying a superseded event is a redundant idempotent write.
 * A failure (the object store down) throws so the outbox row stays PENDING and retries; the only
 * casualty is DR lag, which the reconcile backstop covers.
 */
export async function spaceScopeToStore(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
  }
): Promise<void> {
  const { workspaceId, spaceId } = args;
  const scope = spaceId ?? '_workspace';

  // Current live atoms = the source of truth (post-commit, no tx → newest).
  // A fully-revoked scope returns null, so space an empty manifest (matching
  // what the store-truth path wrote when the last atom was revoked).
  const loaded = await this.loadScopeAtomsFromDb({ workspaceId, spaceId });
  // Redact free-text secrets up front so both the rebuilt `.md` files and the
  // manifest blob below are clean, defensive even though `persistAtomsToDb`
  // already redacts on the way into PG, so an unredacted older row can't leak
  // through the DR rebuild. Idempotent re-redaction of clean atoms is a no-op.
  const atoms = (loaded?.atoms ?? []).map((a) => this.redactAtomSecrets(a));
  const updatedAt = loaded?.updatedAt ?? new Date().toISOString();

  const manifestKey =
    spaceId !== null
      ? KG_STORE_PATHS.manifest(workspaceId, spaceId)
      : KG_STORE_PATHS.workspaceManifest(workspaceId);

  // Rebuild each atom's `.md` file with the same serializer + key the live write path
  // used, so the DR copy is byte-identical. (Every persisted atom carries an
  // `storeKey`; the filter is defensive against a row without one.)
  const files = atoms
    .filter((atom) => atom.storeKey)
    .map((atom) => ({
      key: atom.storeKey as string,
      body: this.serializeAtomFile(atom),
    }));

  // Only write what the object store does not already hold. Rebuilding every atom on every drain
  // would make one recorded learning cost one PUT per atom, growing as atoms times
  // writes. The store-truth writers above do the same by passing only `atomWrites`.
  const projected = await this.loadProjectedAtomBodies(manifestKey);
  const stale = files.filter((file) => projected.get(file.key) !== file.body);

  // Bounded, so a large scope does not open one request per atom at once.
  await this.uploadWithConcurrency(stale, STORE_DR_UPLOAD_CONCURRENCY);

  // Rebuild + overwrite the manifest blob (last-writer-wins). Same shape the
  // store-truth path wrote, so a rollback to store-truth reads a faithful copy.
  // It is written last and only once every `.md` above resolved, which is the
  // invariant `loadProjectedAtomBodies` reads back: an atom listed in the
  // manifest is proof the object store holds that atom at that content.
  const manifest =
    spaceId !== null
      ? { schemaVersion: KG_SCHEMA_VERSION, spaceId, updatedAt, atoms }
      : { schemaVersion: KG_SCHEMA_VERSION, workspaceId, updatedAt, atoms };
  const manifestBody = Buffer.from(JSON.stringify(manifest), 'utf-8');
  await this.s3.uploadFile({
    key: manifestKey,
    body: manifestBody,
    contentType: 'application/json',
    tags: { ...KG_DR_PROJECTION_TAGS },
  });

  gauge('kg.manifest.size_bytes', manifestBody.length, { spaceId: scope });
  gauge('kg.store_dr.projected_atoms', atoms.length, { spaceId: scope });
  gauge('kg.store_dr.rewritten_atoms', stale.length, { spaceId: scope });
}

/**
 * The `.md` bodies the object store is already known to hold for one scope, keyed by object-store key.
 *
 * Read back from the scope's manifest rather than from the object store: a HEAD per atom would
 * cost the round trips this exists to avoid. Every writer uploads an atom's `.md`
 * before the manifest that lists it, and only after every upload resolved, so a
 * manifest entry cannot describe content the object store lacks. Returns an empty map when the
 * manifest is missing, unreadable or malformed, so the caller rebuilds the whole
 * scope: a wrong "already there" would leave the DR copy stale, a wrong "missing"
 * costs one redundant projection.
 */
export async function loadProjectedAtomBodies(
  this: KnowledgeGraphService,
  manifestKey: string
): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();
  try {
    const stored = await this.s3.getObjectWithEtag(manifestKey);
    if (!stored) return bodies;

    const parsed = manifestWithSpaceNames(
      JSON.parse(stored.body.toString('utf-8'))
    ) as {
      atoms?: ManifestEntry[];
    };
    for (const atom of parsed.atoms ?? []) {
      if (atom?.storeKey)
        bodies.set(atom.storeKey, this.serializeAtomFile(atom));
    }
    return bodies;
  } catch {
    return new Map();
  }
}

/**
 * Upload files at most `limit` at a time, rejecting on the first failure so
 * the caller's outbox row stays PENDING and retries. Workers already in
 * flight when one fails run to completion - every upload here is idempotent,
 * so that costs nothing and the retry covers the rest.
 */
export async function uploadWithConcurrency(
  this: KnowledgeGraphService,
  files: { key: string; body: string }[],
  limit: number
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const file = files[next++];
      await this.s3.uploadFile({
        key: file.key,
        body: Buffer.from(file.body, 'utf-8'),
        contentType: 'text/markdown',
        tags: { ...KG_DR_PROJECTION_TAGS },
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, files.length) }, worker)
  );
}

/**
 * Backfill: populate `kg_atoms` for one workspace from its existing the object store
 * manifests (workspace-scoped + every space). Reuses `persistAtomsToDb` with
 * `prevAtoms: []` so every atom is upserted; the composite-PK upsert makes this
 * idempotent (re-run = no dupes) and resumable. Backfilled rows are byte-identical
 * to dual-written ones because they go through the same mapping.
 */
export async function backfillWorkspaceToDb(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<{
  workspaceAtoms: number;
  spaceAtoms: number;
  spaces: number;
}> {
  const ws = await this.loadWorkspaceManifest(workspaceId);
  const wsAtoms = ws?.manifest.atoms ?? [];
  if (wsAtoms.length > 0) {
    await this.persistAtomsToDb({
      workspaceId,
      spaceId: null,
      prevAtoms: [],
      nextAtoms: wsAtoms,
    });
  }

  const spaceIds = await this.listSpaceIdsWithManifest(workspaceId);
  let spaceAtoms = 0;
  for (const spaceId of spaceIds) {
    const manifest = await this.getManifestSnapshot({
      workspaceId,
      spaceId,
    });
    const atoms = manifest?.atoms ?? [];
    if (atoms.length > 0) {
      await this.persistAtomsToDb({
        workspaceId,
        spaceId,
        prevAtoms: [],
        nextAtoms: atoms,
      });
      spaceAtoms += atoms.length;
    }
  }

  return {
    workspaceAtoms: wsAtoms.length,
    spaceAtoms,
    spaces: spaceIds.length,
  };
}

/**
 * Converge `kg_atoms` to the object-store manifest for one workspace by an id diff, not a
 * content re-copy. Per scope it compares the manifest's atom ids (and `reverted`
 * flags) against `SELECT id, reverted FROM kg_atoms` and heals only the delta:
 * missing or disagreeing ids are force-upserted from the manifest body, and active
 * PG rows the manifest does not list are revoked. When the dual-write kept PG in
 * sync this issues zero writes. `includeSpaces` is false for the hourly rolling
 * pass (workspace-scoped atoms only) and true for the nightly full pass. A
 * PG-truth workspace is reconciled the other way, by `reconcileWorkspaceStoreFromDb`.
 */
export async function reconcileWorkspaceToDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    includeSpaces: boolean;
  }
): Promise<{
  workspaceId: string;
  missingUpserts: number;
  extraRevokes: number;
  storeAtomCount: number;
  pgActiveCount: number;
  spacesScanned: number;
}> {
  const { workspaceId, includeSpaces } = args;

  // Direction: when PG is the source of truth, reconcile store←PG; the
  // store-truth kill switch reconciles PG←store. Never both for one workspace.
  if (isPgSourceOfTruthEnabled()) {
    return this.reconcileWorkspaceStoreFromDb({ workspaceId, includeSpaces });
  }

  let missingUpserts = 0;
  let extraRevokes = 0;
  let storeAtomCount = 0;
  let pgActiveCount = 0;
  let spacesScanned = 0;

  const accumulate = (res: {
    missingUpserts: number;
    extraRevokes: number;
    storeCount: number;
    pgActiveCount: number;
  }): void => {
    missingUpserts += res.missingUpserts;
    extraRevokes += res.extraRevokes;
    storeAtomCount += res.storeCount;
    pgActiveCount += res.pgActiveCount;
  };

  // Workspace-scoped atoms (spaceId null), the scope where drift costs most.
  // Guard: only reconcile a scope whose manifest actually loaded. An absent or
  // unparseable manifest (loadWorkspaceManifest → null) must never be treated
  // as "the object store has zero atoms", or a transient read glitch would mass-revoke every
  // PG row. Healing the forward direction (the object store has it, PG is missing it)
  // only needs a present manifest anyway.
  const ws = await this.loadWorkspaceManifest(workspaceId);
  if (ws) {
    accumulate(
      await this.reconcileScopeToDb({
        workspaceId,
        spaceId: null,
        manifestAtoms: ws.manifest.atoms,
      })
    );
  }

  if (includeSpaces) {
    const spaceIds = await this.listSpaceIdsWithManifest(workspaceId);
    for (const spaceId of spaceIds) {
      spacesScanned += 1;
      const loaded = await this.loadManifest(workspaceId, spaceId);
      if (!loaded) continue;
      accumulate(
        await this.reconcileScopeToDb({
          workspaceId,
          spaceId,
          manifestAtoms: loaded.manifest.atoms,
        })
      );
    }
  }

  // Structural drift gauges: the amount of divergence this pass had to heal. The
  // steady-state value is 0; a persistent non-zero means the live dual-write is
  // slipping and the backstop is carrying it.
  gauge('kg.pg_drift.missing_atoms', missingUpserts, { workspaceId });
  gauge('kg.pg_drift.extra_atoms', extraRevokes, { workspaceId });

  // Semantic drift gauge: active entity rows vs non-reverted atoms of that type. It
  // catches a dropped convention the moment it diverges.
  await this.emitEntityAtomDriftGauges(workspaceId);

  return {
    workspaceId,
    missingUpserts,
    extraRevokes,
    storeAtomCount,
    pgActiveCount,
    spacesScanned,
  };
}

/**
 * The inverse reconcile for PG-truth workspaces: converge the object-store DR copy to
 * `kg_atoms`, mirroring `reconcileWorkspaceToDb`'s id-diff shape with PG as the
 * source. For each scope it compares the live PG atom id-set against the object store
 * manifest's id-set; on any divergence it re-spaces the whole scope via
 * `spaceScopeToStore` (idempotent, last-writer-wins). A scope in sync issues zero object-store
 * writes. This is the DR-completeness backstop behind the outbox projector: it heals
 * an object-store copy left behind by a projection that exhausted its retries.
 * `missingUpserts` = atoms PG has that the object store lacks (the object store is behind); `extraRevokes` =
 * atoms object-store lists that PG does not have live (the object store is stale).
 */
export async function reconcileWorkspaceStoreFromDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    includeSpaces: boolean;
  }
): Promise<{
  workspaceId: string;
  missingUpserts: number;
  extraRevokes: number;
  storeAtomCount: number;
  pgActiveCount: number;
  spacesScanned: number;
}> {
  const { workspaceId, includeSpaces } = args;
  let missingUpserts = 0;
  let extraRevokes = 0;
  let storeAtomCount = 0;
  let pgActiveCount = 0;
  let spacesScanned = 0;

  const accumulate = (res: {
    missingUpserts: number;
    extraRevokes: number;
    storeCount: number;
    pgActiveCount: number;
  }): void => {
    missingUpserts += res.missingUpserts;
    extraRevokes += res.extraRevokes;
    storeAtomCount += res.storeCount;
    pgActiveCount += res.pgActiveCount;
  };

  // Workspace scope (spaceId null): always.
  accumulate(
    await this.reconcileScopeStoreFromDb({ workspaceId, spaceId: null })
  );

  if (includeSpaces) {
    // Enumerate space scopes from both stores: PG (the source, catches "the object store
    // behind") ∪ object-store manifests (catches a space emptied in PG but still listed
    // in a stale object-store manifest). A Set dedups the overlap.
    const spaceIds = new Set<string>([
      ...(await this.listSpaceIdsWithDbAtoms(workspaceId)),
      ...(await this.listSpaceIdsWithManifest(workspaceId)),
    ]);
    for (const spaceId of spaceIds) {
      spacesScanned += 1;
      accumulate(
        await this.reconcileScopeStoreFromDb({ workspaceId, spaceId })
      );
    }
  }

  // DR-lag alarm. A persistent nonzero means
  // the live outbox projector (`spaceScopeToStore`) is slipping and this backstop is
  // carrying object-store DR completeness.
  gauge('kg.store_dr.missing_atoms', missingUpserts, { workspaceId });
  gauge('kg.store_dr.extra_atoms', extraRevokes, { workspaceId });

  return {
    workspaceId,
    missingUpserts,
    extraRevokes,
    storeAtomCount,
    pgActiveCount,
    spacesScanned,
  };
}

/** Single-scope store←PG id-diff + re-space-on-drift. */
export async function reconcileScopeStoreFromDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
  }
): Promise<{
  missingUpserts: number;
  extraRevokes: number;
  storeCount: number;
  pgActiveCount: number;
}> {
  const { workspaceId, spaceId } = args;

  // PG side (source of truth): live atom ids (indexed, no bodies).
  const pgRows = await this.prisma.kgAtom.findMany({
    where: { workspaceId, spaceId, reverted: false },
    select: { id: true },
  });
  const pgIds = new Set(pgRows.map((row) => row.id));

  // object-store side (target): the manifest's live atom ids. Absent manifest, so the object store has
  // nothing yet (never-projected or lost scope) → every PG atom is missing.
  const manifestAtoms =
    spaceId !== null
      ? (await this.loadManifest(workspaceId, spaceId))?.manifest.atoms
      : (await this.loadWorkspaceManifest(workspaceId))?.manifest.atoms;
  const storeIds = new Set(
    (manifestAtoms ?? [])
      .filter((atom) => !atom.reverted)
      .map((atom) => atom.id)
  );

  let missingUpserts = 0; // in PG, not in the object store → the object store behind
  for (const id of pgIds) if (!storeIds.has(id)) missingUpserts += 1;
  let extraRevokes = 0; // in the object store, not in PG → the object store is stale
  for (const id of storeIds) if (!pgIds.has(id)) extraRevokes += 1;

  // Heal: any divergence, so re-space the whole scope from PG. spaceScopeToStore
  // rebuilds the manifest + atom .md from live kg_atoms, fixing both "behind"
  // and "stale" in one idempotent write. A scope already in sync writes nothing.
  if (missingUpserts > 0 || extraRevokes > 0) {
    await this.spaceScopeToStore({ workspaceId, spaceId });
  }

  return {
    missingUpserts,
    extraRevokes,
    storeCount: storeIds.size,
    pgActiveCount: pgIds.size,
  };
}

/**
 * Distinct space ids with at least one `kg_atoms` row: the PG-side scope
 * enumeration for the store←PG reconcile. Complements the object-store-side
 * `listSpaceIdsWithManifest`.
 */
export async function listSpaceIdsWithDbAtoms(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<string[]> {
  const rows = await this.prisma.kgAtom.findMany({
    where: { workspaceId, spaceId: { not: null } },
    select: { spaceId: true },
    distinct: ['spaceId'],
  });
  return rows
    .map((row) => row.spaceId)
    .filter((spaceId): spaceId is string => spaceId !== null);
}

/** Single-scope (workspace or one space) id-diff + heal for the reconcile. */
export async function reconcileScopeToDb(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string | null;
    manifestAtoms: readonly ManifestEntry[];
  }
): Promise<{
  missingUpserts: number;
  extraRevokes: number;
  storeCount: number;
  pgActiveCount: number;
}> {
  const { workspaceId, spaceId, manifestAtoms } = args;

  // PG side: id + reverted only (no bodies, fully indexed).
  const pgRows = await this.prisma.kgAtom.findMany({
    where: { workspaceId, spaceId },
    select: { id: true, reverted: true },
  });
  const pgRevertedById = new Map(pgRows.map((r) => [r.id, r.reverted]));
  const pgActiveCount = pgRows.reduce((n, r) => n + (r.reverted ? 0 : 1), 0);

  // object-store side: ids present in the manifest; flag the ones PG is missing or whose
  // reverted state disagrees so they get re-projected from the manifest body.
  const storeIds = new Set<string>();
  const needUpsert: ManifestEntry[] = [];
  for (const atom of manifestAtoms) {
    storeIds.add(atom.id);
    const pgReverted = pgRevertedById.get(atom.id);
    if (pgReverted === undefined || pgReverted !== Boolean(atom.reverted)) {
      needUpsert.push(atom);
    }
  }

  // Extra: active PG rows the manifest does not list at all are revoked.
  const extraIds = pgRows
    .filter((r) => !r.reverted && !storeIds.has(r.id))
    .map((r) => r.id);

  // Heal only the delta. `prevAtoms: []` + `forceIds` upserts every needy id
  // unconditionally and never triggers persistAtomsToDb's own revoke pass.
  if (needUpsert.length > 0) {
    await this.persistAtomsToDb({
      workspaceId,
      spaceId,
      prevAtoms: [],
      nextAtoms: needUpsert,
      forceIds: new Set(needUpsert.map((a) => a.id)),
    });
  }
  if (extraIds.length > 0) {
    await this.prisma.kgAtom.updateMany({
      where: { workspaceId, spaceId, id: { in: extraIds } },
      data: { reverted: true },
    });
  }

  return {
    missingUpserts: needUpsert.length,
    extraRevokes: extraIds.length,
    storeCount: manifestAtoms.length,
    pgActiveCount,
  };
}

/**
 * Emit the per-workspace count delta between ACTIVE entity rows and their
 * non-reverted `kg_atoms` projection, per type. A non-zero gauge means an active
 * convention or `Fact` row has no live atom.
 *
 * It cannot be a live-set defect detector on its own: it is
 * `activeRows - liveAtoms`, so the two defects cancel (a workspace can carry ACTIVE
 * rules with no atom and live atoms with no row and still read near 0). It stays as
 * the cheap continuity signal; the per-direction numbers come from
 * {@link healManifestMembershipDrift}, the nightly check of the invariant itself.
 */
export async function emitEntityAtomDriftGauges(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<void> {
  const [activeConventions, activeFacts, conventionAtoms, factAtoms] =
    await Promise.all([
      this.prisma.convention.count({
        where: { workspaceId, status: 'ACTIVE' },
      }),
      this.prisma.fact.count({
        where: { workspaceId, status: 'ACTIVE' },
      }),
      this.prisma.kgAtom.count({
        where: { workspaceId, type: 'convention', reverted: false },
      }),
      this.prisma.kgAtom.count({
        where: { workspaceId, type: STORED_FACT_ATOM_TYPE, reverted: false },
      }),
    ]);

  gauge(
    'kg.pg_drift.convention_count_delta',
    activeConventions - conventionAtoms,
    {
      workspaceId,
    }
  );
  gauge(STORED_FACT_DRIFT_GAUGE, activeFacts - factAtoms, {
    workspaceId,
  });
}
