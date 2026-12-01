// The object-store manifests: loads for recall, compare-and-swap mutations and the search index cache.

import MiniSearch from 'minisearch';

import { type RecallPrincipal, type Redacted } from '@/lib/kg/atom-acl';
import { type KgLedgerCause } from '@/lib/kg/corpus-ledger';
import {
  manifestWithSpaceNames,
  withSpaceNames,
} from '@/lib/kg/legacy-space-names';
import {
  STORED_FACT_REVOKE_WRITER,
  STORED_FACT_UPSERT_WRITER,
  STORED_MIRROR_HEAL_WRITER,
} from '@/lib/kg/stored-values';
import {
  KG_STORE_PATHS,
  KG_SCHEMA_VERSION,
  type KnowledgeManifest,
  type ManifestEntry,
  type WorkspaceKnowledgeManifest,
  type WorkspaceManifestEntry,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter, gauge, histogram } from '@/lib/utils/metrics.util';

import {
  atomWritesToForceIds,
  OUTBOX_BACKED_WORKSPACE_WRITERS,
  INDEX_TTL_MS,
  RECALL_SNAPSHOT_TTL_MS,
  CAS_BASE_BACKOFF_MS,
  CAS_MAX_RETRIES,
  RECALL_SNAPSHOT_MAX_SCOPES,
  isPgSourceOfTruthEnabled,
} from './storage';
import type {
  IndexDoc,
  AtomWrite,
  ManifestAdmit,
  RecallSnapshot,
} from './storage';
import {
  searchableBody,
  searchableTagsText,
  defaultTokenize,
  sleep,
} from './text';
import { KGManifestRetryExhausted } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';
import { StorePreconditionFailedError } from '../storage/object-types';

// ─────────────────────────── internal helpers ───────────────────────────

/**
 * The recall-path space loader (PG-first, the object store
 * fallback). Sibling of `loadWorkspaceManifestForRecall`;
 * `getManifestSnapshotFromDb` is the parity-verified space read. Kept
 * separate from `loadManifest` (raw the object store) so the DR reconcile still sees the object store.
 */
export async function loadManifestForRecall(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string,
  /**
   * Required. Not `principal?:`: an
   * optional principal means the default is silent, and a forgotten argument
   * becomes an unfiltered read. The `Redacted<>` return type is what stops a
   * recall path from reaching for `loadManifest` instead.
   */
  principal: RecallPrincipal
): Promise<{
  manifest: Redacted<KnowledgeManifest>;
  etag: string;
  fromCache: boolean;
  /** Atoms the ACL removed, so an empty recall can say why. */
  redactedCount: number;
} | null> {
  const redact = (
    loaded: {
      manifest: KnowledgeManifest;
      etag: string;
      fromCache: boolean;
    } | null
  ): {
    manifest: Redacted<KnowledgeManifest>;
    etag: string;
    fromCache: boolean;
    redactedCount: number;
  } | null => {
    if (loaded === null) return null;
    const { atoms, redactedCount } = this.redactForPrincipal(
      loaded.manifest.atoms,
      principal
    );
    return {
      ...loaded,
      manifest: {
        ...loaded.manifest,
        atoms,
      } as Redacted<KnowledgeManifest>,
      redactedCount,
    };
  };

  if (isPgSourceOfTruthEnabled()) {
    const fromPg = await this.loadScopeAtomsForRecall(
      workspaceId,
      spaceId,
      () => this.getManifestSnapshotFromDb({ workspaceId, spaceId })
    );
    if (fromPg) {
      return redact({
        manifest: {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId,
          updatedAt: fromPg.updatedAt,
          atoms: fromPg.atoms,
        },
        etag: `pg:${fromPg.updatedAt}`,
        fromCache: false,
      });
    }
    // See `scopeKnownToPg`: every row revoked is an empty scope, not a cold one.
    if (await this.scopeKnownToPg(workspaceId, spaceId)) {
      return redact({
        manifest: {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId,
          updatedAt: new Date(0).toISOString(),
          atoms: [],
        },
        etag: 'pg:empty',
        fromCache: false,
      });
    }
  }
  return redact(await this.loadManifest(workspaceId, spaceId));
}

export async function loadManifest(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string
): Promise<{
  manifest: KnowledgeManifest;
  etag: string;
  fromCache: boolean;
} | null> {
  const key = KG_STORE_PATHS.manifest(workspaceId, spaceId);
  const res = await this.s3.getObjectWithEtag(key);
  if (!res) return null;
  let manifest: KnowledgeManifest;
  try {
    manifest = manifestWithSpaceNames(
      JSON.parse(res.body.toString('utf-8'))
    ) as KnowledgeManifest;
  } catch (error) {
    logger.error('[kg] manifest parse failed', {
      workspaceId,
      spaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return null;
  }
  return { manifest, etag: res.etag, fromCache: false };
}

export async function mutateManifest(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    writerType:
      | 'ingest'
      | 'revert'
      | 'reinforcement'
      | 'decay'
      | 'retention-sweep'
      | 'cap-sweep'
      | 'reconcile'
      | 'migrate'
      | 'doc-upsert'
      | 'run-outcome-upsert'
      | 'run-outcome-revoke'
      | 'mark-seed'
      | 'session-usage'
      | 'capture-dedupe'
      | 'outcome-ledger'
      | 'embedding-backfill'
      | 'acl-backfill';
    /** See the workspace funnel; the same override, for space atoms. */
    ledgerCause?: KgLedgerCause;
    mutator: (prev: KnowledgeManifest | null) => {
      next: KnowledgeManifest;
      atomWrites: AtomWrite[];
      noChange?: boolean;
    };
  }
): Promise<void> {
  const { workspaceId, spaceId, writerType, ledgerCause, mutator } = args;
  const manifestKey = KG_STORE_PATHS.manifest(workspaceId, spaceId);
  counter('kg.manifest.write_attempts', { spaceId, writerType });

  // PG-truth is the default write path (one PG txn, the object store
  // demoted to async DR). The store-etag-CAS loop below is the kill-switch fallback
  // (`KG_PG_SOURCE_OF_TRUTH=false`).
  if (isPgSourceOfTruthEnabled()) {
    return this.runPgTruthMutation({
      workspaceId,
      spaceId,
      writerType,
      ...(ledgerCause ? { ledgerCause } : {}),
      mutator,
    });
  }

  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
    const loaded = await this.loadManifest(workspaceId, spaceId);
    // See the workspace funnel: `prevAtoms` must be a snapshot taken
    // before the mutator, or an in-place splice makes the delta empty.
    const prevAtomsSnapshot = loaded ? [...loaded.manifest.atoms] : [];
    const { next, atomWrites, noChange } = mutator(loaded?.manifest ?? null);

    if (noChange) {
      histogram('kg.manifest.retry_count', attempt, {
        spaceId,
        writerType,
      });
      return;
    }

    // Redact free-text secrets from the manifest blob before it lands in the object store.
    // The per-atom `.md` writes (`atomWrites`) are already redacted by
    // `serializeAtomFile`; this covers the atom bodies the manifest inlines.
    // A non-mutating copy: `next.atoms` flows on to `persistAtomsToDb`, which
    // redacts independently.
    const body = JSON.stringify({
      ...next,
      atoms: next.atoms.map((a) => this.redactAtomSecrets(a)),
    });

    try {
      await Promise.all(
        atomWrites.map((w) =>
          this.s3.uploadFile({
            key: w.key,
            body: Buffer.from(w.body, 'utf-8'),
            contentType: 'text/markdown',
          })
        )
      );

      if (loaded) {
        await this.s3.putObjectConditional({
          key: manifestKey,
          body,
          contentType: 'application/json',
          ifMatch: loaded.etag,
        });
      } else {
        await this.s3.putObjectConditional({
          key: manifestKey,
          body,
          contentType: 'application/json',
          ifNoneMatch: '*',
        });
      }

      histogram('kg.manifest.retry_count', attempt, {
        spaceId,
        writerType,
      });
      gauge('kg.manifest.size_bytes', Buffer.byteLength(body, 'utf-8'), {
        spaceId,
      });
      // Invalidate the store-read cache up front: the manifest already changed,
      // and this must hold whatever the PG projection does below.
      this.invalidateIndex(workspaceId, spaceId);
      // the object store is the source of record for the space path. It has no retry-backed caller,
      // so a PG failure is swallowed (counted) and healed by the reconcile backstop.
      // `forceIds` make the projection of the atom(s) this event wrote deterministic on
      // every write.
      try {
        const delta = await this.persistAtomsToDb({
          workspaceId,
          spaceId,
          prevAtoms: prevAtomsSnapshot,
          nextAtoms: next.atoms,
          forceIds: atomWritesToForceIds(atomWrites),
        });
        // The ledger, only when the projection landed. Same argument as
        // the workspace funnel next door.
        await this.recordLedger({
          workspaceId,
          spaceId,
          delta,
          writerType,
          ledgerCause,
        });
      } catch (pgError) {
        counter('kg.pg_shadow_write.failures', { spaceId, writerType });
        logger.error(
          '[kg] PG shadow-write failed (object-store manifest already committed)',
          {
            workspaceId,
            spaceId,
            writerType,
            error: pgError instanceof Error ? pgError.message : 'unknown',
          }
        );
      }
      return;
    } catch (error) {
      if (error instanceof StorePreconditionFailedError) {
        const backoff =
          CAS_BASE_BACKOFF_MS * 2 ** attempt + Math.floor(Math.random() * 50);
        await sleep(backoff);
        continue;
      }
      throw error;
    }
  }

  counter('kg.manifest.write_retries_exhausted', { spaceId, writerType });
  throw new KGManifestRetryExhausted(spaceId, writerType);
}

// ─────────────── workspace manifest infrastructure (v2) ───────────────

/**
 * Cheap HEAD-only ETag of a workspace's object-store manifest: the reconcile backstop's
 * per-workspace watermark. `null` when the workspace has no manifest yet. No body
 * transfer.
 */
export async function getWorkspaceManifestEtag(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<string | null> {
  return this.s3.headObjectEtag(KG_STORE_PATHS.workspaceManifest(workspaceId));
}

/**
 * The reconcile backstop's per-workspace skip watermark, direction-aware (mirrors
 * `reconcileWorkspaceToDb`). The rolling pass skips a workspace whose watermark is
 * unchanged, so it must track the source store's change signal.
 *   - PG-truth (default): the watermark is the scope's `MAX(updatedAt)` in
 *     `kg_atoms`. An object-store ETag would be wrong: a write can commit to PG while a failed
 *     object-store projection leaves the ETag unchanged, skipping the workspace whose object-store copy
 *     needs healing.
 *   - Kill switch (store-truth): the watermark is the object-store manifest's ETag.
 * `null` means the scope has no data in the source store yet. A mode flip just
 * changes the watermark shape, so the workspace reconciles once and re-baselines.
 */
export async function getWorkspaceReconcileWatermark(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<string | null> {
  if (isPgSourceOfTruthEnabled()) {
    return this.getWorkspaceScopePgWatermark(workspaceId);
  }
  return this.getWorkspaceManifestEtag(workspaceId);
}

/**
 * `MAX(kg_atoms.updatedAt)` over a workspace's workspace-scope atoms
 * (`spaceId = null`) - the PG change-signal the rolling reconcile skips on
 * when PG is the source of truth. Indexed aggregate, no bodies. Covers revokes
 * too (a revoke bumps the row's `@updatedAt`). `null` when the scope is empty.
 */
export async function getWorkspaceScopePgWatermark(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<string | null> {
  const agg = await this.prisma.kgAtom.aggregate({
    where: { workspaceId, spaceId: null },
    _max: { updatedAt: true },
  });
  return agg._max.updatedAt?.toISOString() ?? null;
}

/**
 * The recall-path workspace loader: reads from Postgres (the source of truth), not
 * the async object-store mirror, so recall never lags a write or embedding backfill.
 * `loadScopeAtomsFromDb` matches the object-store workspace manifest (revokes splice, so a
 * `reverted:false` PG read is the live manifest). The object-store fallback covers a cold or
 * un-backfilled workspace (no rows) and the `=false` kill switch. Separate from
 * `loadWorkspaceManifest` (raw the object store) because the store-from-PG reconcile must read the
 * raw object-store blob to detect drift.
 */
export async function loadWorkspaceManifestForRecall(
  this: KnowledgeGraphService,
  workspaceId: string,
  /** Required: see `loadManifestForRecall`. */
  principal: RecallPrincipal
): Promise<{
  manifest: Redacted<WorkspaceKnowledgeManifest>;
  etag: string;
  /** Atoms the ACL removed, so an empty recall can say why. */
  redactedCount: number;
} | null> {
  const redact = (
    loaded: { manifest: WorkspaceKnowledgeManifest; etag: string } | null
  ): {
    manifest: Redacted<WorkspaceKnowledgeManifest>;
    etag: string;
    redactedCount: number;
  } | null => {
    if (loaded === null) return null;
    const { atoms, redactedCount } = this.redactForPrincipal(
      loaded.manifest.atoms,
      principal
    );
    return {
      ...loaded,
      manifest: {
        ...loaded.manifest,
        atoms,
      } as Redacted<WorkspaceKnowledgeManifest>,
      redactedCount,
    };
  };

  if (isPgSourceOfTruthEnabled()) {
    const fromPg = await this.loadScopeAtomsForRecall(workspaceId, null, () =>
      this.loadScopeAtomsFromDb({ workspaceId, spaceId: null })
    );
    if (fromPg) {
      return redact({
        manifest: {
          schemaVersion: KG_SCHEMA_VERSION,
          workspaceId,
          updatedAt: fromPg.updatedAt,
          atoms: fromPg.atoms as WorkspaceManifestEntry[],
        },
        etag: `pg:${fromPg.updatedAt}`,
      });
    }
    if (await this.scopeKnownToPg(workspaceId, null)) {
      return redact({
        manifest: {
          schemaVersion: KG_SCHEMA_VERSION,
          workspaceId,
          updatedAt: new Date(0).toISOString(),
          atoms: [],
        },
        etag: 'pg:empty',
      });
    }
  }
  return redact(await this.loadWorkspaceManifest(workspaceId));
}

/**
 * Whether Postgres holds any atom for this scope, revoked ones included.
 *
 * The object-store fallback is for a scope Postgres has never seen (cold, not yet backfilled).
 * A scope whose every atom was revoked also reads no live rows, but must not fall
 * back: the object-store copy is rewritten by the outbox seconds later, or never if that job
 * fails, so a revoked rule would come back in the next recall. A revoke keeps its row
 * (`reverted: true`), so any row means "empty, not cold". `spaceId` `undefined`
 * asks about the whole workspace, every scope in it.
 */
export async function scopeKnownToPg(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string | null | undefined
): Promise<boolean> {
  try {
    const row = await this.prisma.kgAtom.findFirst({
      where: {
        workspaceId,
        ...(spaceId === undefined ? {} : { spaceId }),
      },
      select: { id: true },
    });
    return row !== null;
  } catch (error) {
    // A failed read must not fail recall: fall back to the object store.
    logger.warn(
      '[kg] could not tell an empty scope from a cold one; reading the object store',
      {
        workspaceId,
        spaceId: spaceId ?? '_workspace',
        error: error instanceof Error ? error.message : String(error),
      }
    );
    return false;
  }
}

/**
 * The read-side snapshot. `loader` is the scope's own PG read; the cache only
 * decides whether to run it. A fresh copy of the atoms array goes out each time so a
 * caller that sorts or splices in place cannot reorder what the next request reads.
 *
 * A write refreshes, it does not reload: a stale or expired snapshot reads every
 * live row's id and `updatedAt`, fetches only the new or changed rows and drops the
 * gone ones. The full `loader` runs only when nothing is cached. One read per scope
 * in flight: calls that miss together share the first read, so a burst across cold
 * workspaces cannot start many full reads at once. A call that arrives after a
 * write does not join a read that began before it.
 */
export async function loadScopeAtomsForRecall(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string | null,
  loader: () => Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null>
): Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null> {
  const scope = spaceId ?? '_workspace';
  const key = `${workspaceId}/${scope}`;
  const cached = this.recallSnapshotCache.get(key);
  if (
    cached &&
    !cached.stale &&
    Date.now() - cached.loadedAt < RECALL_SNAPSHOT_TTL_MS
  ) {
    counter('kg.recall_snapshot.cache_hit', { scope });
    if (cached.loaded === null) return null;
    return {
      atoms: [...cached.loaded.atoms],
      updatedAt: cached.loaded.updatedAt,
    };
  }
  const writes = this.recallSnapshotWrites.get(workspaceId) ?? 0;
  const inFlight = this.recallSnapshotReads.get(key);
  let loaded: { atoms: ManifestEntry[]; updatedAt: string } | null;
  if (inFlight && inFlight.writesAtStart === writes) {
    counter('kg.recall_snapshot.read_shared', { scope });
    loaded = await inFlight.read;
  } else {
    const entry = {
      read: this.readScopeSnapshot(workspaceId, spaceId, cached, loader),
      writesAtStart: writes,
    };
    this.recallSnapshotReads.set(key, entry);
    try {
      loaded = await entry.read;
    } finally {
      // A newer read may have taken the key after a write; leave it be.
      if (this.recallSnapshotReads.get(key) === entry) {
        this.recallSnapshotReads.delete(key);
      }
    }
  }
  if (!loaded) return null;
  return { atoms: [...loaded.atoms], updatedAt: loaded.updatedAt };
}

/**
 * The read behind {@link loadScopeAtomsForRecall}: a refresh of `cached` when
 * there is one, the full `loader` when there is not. Stores what it read in
 * the snapshot cache and returns that same object, which the caller copies.
 */
export async function readScopeSnapshot(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string | null,
  cached: RecallSnapshot | undefined,
  loader: () => Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null>
): Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null> {
  const scope = spaceId ?? '_workspace';
  const key = `${workspaceId}/${scope}`;
  const mode = cached?.loaded ? 'refresh' : 'full';
  counter('kg.recall_snapshot.cache_miss', { scope, mode });
  const writesAtStart = this.recallSnapshotWrites.get(workspaceId) ?? 0;
  const startedAt = Date.now();
  // The versions are read BEFORE the bodies, so a row written in between
  // carries a body newer than its version and is fetched again next time,
  // never the other way round.
  const rows = await this.prisma.kgAtom.findMany({
    where: { workspaceId, spaceId, reverted: false },
    select: { id: true, updatedAt: true },
  });
  const versions = new Map(rows.map((r) => [r.id, r.updatedAt.getTime()]));
  let loaded: { atoms: ManifestEntry[]; updatedAt: string } | null;
  let fetched: number;
  if (cached?.loaded) {
    const changedIds = rows
      .filter((r) => cached.versions.get(r.id) !== r.updatedAt.getTime())
      .map((r) => r.id);
    const changed = new Map<string, ManifestEntry>();
    if (changedIds.length > 0) {
      const bodies = await this.prisma.kgAtom.findMany({
        where: { workspaceId, id: { in: changedIds } },
        select: { id: true, body: true },
      });
      for (const b of bodies)
        changed.set(b.id, withSpaceNames(b.body) as unknown as ManifestEntry);
    }
    // Kept rows hold their place, so the order a full load gave is kept too.
    // New rows go last, which is where a creation-ordered read puts them.
    const atoms: ManifestEntry[] = [];
    for (const atom of cached.loaded.atoms) {
      if (!versions.has(atom.id)) continue;
      atoms.push(changed.get(atom.id) ?? atom);
      changed.delete(atom.id);
    }
    atoms.push(...changed.values());
    fetched = changedIds.length;
    let latest = 0;
    for (const v of versions.values()) if (v > latest) latest = v;
    loaded =
      atoms.length === 0
        ? null
        : { atoms, updatedAt: new Date(latest).toISOString() };
  } else {
    loaded = await loader();
    fetched = loaded?.atoms.length ?? 0;
  }
  const ms = Date.now() - startedAt;
  histogram('kg.recall_snapshot.load_ms', ms, { scope, mode });
  logger.info('[kg] recall snapshot loaded', {
    workspaceId,
    scope,
    mode,
    ms,
    rows: rows.length,
    fetched,
  });
  // The empty result is cached, not dropped. Deleting the key would make an empty
  // scope a permanent miss: one Postgres round trip per recall, forever, to re-learn
  // the same nothing.
  if (
    !this.recallSnapshotCache.has(key) &&
    this.recallSnapshotCache.size >= RECALL_SNAPSHOT_MAX_SCOPES
  ) {
    let oldestKey: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [k, v] of this.recallSnapshotCache) {
      if (v.loadedAt < oldestAt) {
        oldestAt = v.loadedAt;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) this.recallSnapshotCache.delete(oldestKey);
  }
  this.recallSnapshotCache.set(key, {
    loaded,
    loadedAt: Date.now(),
    versions: loaded ? versions : new Map(),
    // A write that committed while this read ran may be missing from it.
    stale: (this.recallSnapshotWrites.get(workspaceId) ?? 0) !== writesAtStart,
  });
  return loaded;
}

export async function loadWorkspaceManifest(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<{
  manifest: WorkspaceKnowledgeManifest;
  etag: string;
} | null> {
  const key = KG_STORE_PATHS.workspaceManifest(workspaceId);
  const res = await this.s3.getObjectWithEtag(key);
  if (!res) return null;
  try {
    const manifest = manifestWithSpaceNames(
      JSON.parse(res.body.toString('utf-8'))
    ) as WorkspaceKnowledgeManifest;
    return { manifest, etag: res.etag };
  } catch (error) {
    logger.error('[kg] workspace manifest parse failed', {
      workspaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return null;
  }
}

export async function mutateWorkspaceManifest(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** See `ManifestAdmit`. */
    admit?: ManifestAdmit;
    writerType:
      | 'convention-upsert'
      | 'convention-revoke'
      | 'legacy-skill-revoke'
      | typeof STORED_FACT_UPSERT_WRITER
      | typeof STORED_FACT_REVOKE_WRITER
      | 'memory-chunk-upsert'
      | 'memory-chunk-revoke'
      | 'reinforcement-workspace'
      | 'cap-sweep'
      | 'mark-seed'
      | 'session-usage-workspace'
      | 'capture-dedupe-workspace'
      | 'outcome-ledger-workspace'
      | 'embedding-backfill'
      // Labels atoms, never admits or retires one.
      | 'help-kind-label'
      // Derives path anchors, never admits or retires one.
      | 'path-anchor-label'
      // Cards rules, never admits or retires
      // one. Not governance-only: the reader reads the card off the recall
      // snapshot, so the snapshot must be rebuilt to carry it.
      | 'rule-card'
      // Labels rules, never admits or
      // retires one. Not governance-only, for `rule-card`'s reason:
      // `actionGuardRules` reads the label off the recall snapshot.
      | 'action-guard-label'
      | 'scope-tag-heal'
      | typeof STORED_MIRROR_HEAL_WRITER;
    /**
     * The cause this act can support, when `writerType` cannot name it.
     * The four `*-revoke` writers cover a human archive, the connector expiry
     * sweep, `archiveContradicting` and the nightly reconcile, so their default
     * is `unspecified` and the caller is expected to say which
     * (`lib/kg/corpus-ledger.ts`, rule 3).
     */
    ledgerCause?: KgLedgerCause;
    mutator: (prev: WorkspaceKnowledgeManifest | null) => {
      next: WorkspaceKnowledgeManifest;
      atomWrites: AtomWrite[];
      noChange?: boolean;
    };
  }
): Promise<void> {
  const { workspaceId, writerType, ledgerCause, mutator, admit } = args;
  const manifestKey = KG_STORE_PATHS.workspaceManifest(workspaceId);
  counter('kg.workspace_manifest.write_attempts', {
    workspaceId,
    writerType,
  });

  // PG-truth is the default (workspace scope, so spaceId
  // null). The object-store loop below is the kill-switch fallback.
  if (isPgSourceOfTruthEnabled()) {
    return this.runPgTruthMutation({
      workspaceId,
      spaceId: null,
      writerType,
      ...(ledgerCause ? { ledgerCause } : {}),
      ...(admit ? { admit } : {}),
      mutator,
    });
  }

  // The object store kill-switch path has no lock to ask under; asking once up front
  // still refuses a write whose row has already moved on.
  if (admit && !(await admit(this.prisma))) return;

  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
    const loaded = await this.loadWorkspaceManifest(workspaceId);
    // Snapshot the loaded atom set before the mutation, as the PG-truth path does. The
    // revoke mutators splice `prev.atoms` in place and return `next: prev`, so afterwards
    // the two arrays are the same object, `persistAtomsToDb`'s `revokedIds = prev - next`
    // is empty, and the revoked atom's row is never marked `reverted: true`. Under the
    // kill switch nothing is served wrong, but flipping `KG_PG_SOURCE_OF_TRUTH` back on
    // would resurrect every rule revoked while it was off.
    const prevAtomsSnapshot = loaded ? [...loaded.manifest.atoms] : [];
    const { next, atomWrites, noChange } = mutator(loaded?.manifest ?? null);

    if (noChange) {
      histogram('kg.workspace_manifest.retry_count', attempt, {
        workspaceId,
        writerType,
      });
      return;
    }

    // Redact free-text secrets from the manifest blob before it lands in the object store;
    // see the space-scope writer above for the rationale.
    const body = JSON.stringify({
      ...next,
      atoms: next.atoms.map((a) => this.redactAtomSecrets(a)),
    });

    try {
      await Promise.all(
        atomWrites.map((w) =>
          this.s3.uploadFile({
            key: w.key,
            body: Buffer.from(w.body, 'utf-8'),
            contentType: 'text/markdown',
          })
        )
      );

      if (loaded) {
        await this.s3.putObjectConditional({
          key: manifestKey,
          body,
          contentType: 'application/json',
          ifMatch: loaded.etag,
        });
      } else {
        await this.s3.putObjectConditional({
          key: manifestKey,
          body,
          contentType: 'application/json',
          ifNoneMatch: '*',
        });
      }

      histogram('kg.workspace_manifest.retry_count', attempt, {
        workspaceId,
        writerType,
      });
      gauge(
        'kg.workspace_manifest.size_bytes',
        Buffer.byteLength(body, 'utf-8'),
        {
          workspaceId,
        }
      );
      // Invalidate the store-read cache up front: the manifest already changed,
      // and this must hold even when the PG projection rethrows below.
      this.invalidateIndex(workspaceId, '_workspace');
      // the object store is the source of record for workspace-scoped atoms (spaceId = null). For the
      // outbox-backed human writers a PG failure rethrows so the outbox row stays PENDING
      // and retries until the row lands; `forceIds` make that retry heal a missing row.
      // All other writers swallow and lean on the reconcile backstop.
      try {
        const delta = await this.persistAtomsToDb({
          workspaceId,
          spaceId: null,
          prevAtoms: prevAtomsSnapshot,
          nextAtoms: next.atoms,
          forceIds: atomWritesToForceIds(atomWrites),
        });
        // The ledger follows the PG write on this path too, and only
        // when it landed: on the store-truth path the projection can fail while
        // the object store already holds the change, and a ledger row for a move `kg_atoms`
        // never recorded would make the flow disagree with the stock in the
        // one direction that is not a lost row.
        await this.recordLedger({
          workspaceId,
          spaceId: null,
          delta,
          writerType,
          ledgerCause,
        });
      } catch (pgError) {
        counter('kg.pg_shadow_write.failures', { workspaceId, writerType });
        logger.error(
          '[kg] PG shadow-write failed (object-store workspace manifest already committed)',
          {
            workspaceId,
            writerType,
            error: pgError instanceof Error ? pgError.message : 'unknown',
          }
        );
        if (OUTBOX_BACKED_WORKSPACE_WRITERS.has(writerType)) throw pgError;
      }
      return;
    } catch (error) {
      if (error instanceof StorePreconditionFailedError) {
        const backoff =
          CAS_BASE_BACKOFF_MS * 2 ** attempt + Math.floor(Math.random() * 50);
        await sleep(backoff);
        continue;
      }
      throw error;
    }
  }

  counter('kg.workspace_manifest.write_retries_exhausted', {
    workspaceId,
    writerType,
  });
  throw new KGManifestRetryExhausted(`_workspace:${workspaceId}`, writerType);
}

/**
 * The cache dimension the ACL adds. Every MiniSearch index is built from a manifest
 * already redacted for one principal. Without this in the key, the first searcher's
 * filtered index would be handed to the next searcher until the entry expires:
 * under-recall for anyone who can see more, and non-deterministic (it depends on who
 * searched first). The cost is one index build per active principal per space per
 * TTL, bounded by concurrent searchers, not by workspace size.
 */
export function principalCacheKey(
  this: KnowledgeGraphService,
  principal: RecallPrincipal
): string {
  switch (principal.kind) {
    case 'user':
      return `u:${principal.userId}`;
    case 'system':
      return 'system';
  }
}

export async function getOrBuildIndex(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string,
  loaded: { manifest: KnowledgeManifest; etag: string },
  principal: RecallPrincipal
): Promise<MiniSearch<IndexDoc>> {
  const cacheKey = `${workspaceId}/${spaceId}|${this.principalCacheKey(principal)}`;
  const cached = this.indexCache.get(cacheKey);
  const fresh =
    cached &&
    cached.etag === loaded.etag &&
    Date.now() - cached.builtAt.getTime() < INDEX_TTL_MS;
  if (fresh) {
    counter('kg.manifest.cache_hit', { spaceId });
    return cached.index;
  }
  counter('kg.manifest.cache_miss', { spaceId });

  const index = new MiniSearch<IndexDoc>({
    fields: ['body', 'tagsText'],
    storeFields: ['id'],
    tokenize: defaultTokenize,
    processTerm: (term) => this.normalizeTag(term),
  });
  const docs: IndexDoc[] = loaded.manifest.atoms
    .filter((a) => !a.reverted)
    .map((a) => ({
      id: a.id,
      body: searchableBody(a.body),
      tagsText: searchableTagsText(a.tags),
    }));
  index.addAll(docs);

  this.indexCache.set(cacheKey, {
    index,
    etag: loaded.etag,
    builtAt: new Date(),
  });
  return index;
}

export function invalidateIndex(
  this: KnowledgeGraphService,
  workspaceId: string,
  spaceId: string
): void {
  // Every index cache key now carries a `|<principal>` suffix (see
  // `principalCacheKey`), so these must be PREFIX deletes. An exact delete
  // would silently miss every per-principal variant and leave stale indexes
  // serving results for up to INDEX_TTL_MS after a write.
  for (const key of this.indexCache.keys()) {
    if (
      key.startsWith(`${workspaceId}/${spaceId}|`) ||
      key.startsWith(`ws:${workspaceId}|`)
    ) {
      this.indexCache.delete(key);
    }
  }
  for (const key of this.mergedIndexCache.keys()) {
    if (key.startsWith(`${workspaceId}/`)) {
      this.mergedIndexCache.delete(key);
    }
  }
  // The recall snapshot goes stale on the same trigger and scope as the
  // index, so a content write can never leave the two disagreeing. Stale, not
  // deleted: the next read fetches only what changed.
  this.recallSnapshotWrites.set(
    workspaceId,
    (this.recallSnapshotWrites.get(workspaceId) ?? 0) + 1
  );
  for (const [key, snapshot] of this.recallSnapshotCache) {
    if (key.startsWith(`${workspaceId}/`)) {
      this.recallSnapshotCache.set(key, { ...snapshot, stale: true });
    }
  }
}
