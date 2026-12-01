// Scheduled upkeep: reconciliation, decay, retention, atom caps and space deletes.

import { ConventionStatus } from '@prisma/client';

import { isAtomPastRetention } from '@/lib/kg/atom-retention';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';
import {
  KG_STORE_PATHS,
  KG_SCHEMA_VERSION,
  PROVISIONAL_DECAY_STALE_DAYS,
  RETIRED_ATOM_TYPES,
  type KnowledgeManifest,
  isSeedAtom,
} from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import { KGManifestRetryExhausted } from './types';
import type { KnowledgeGraphService } from '../knowledge-graph.service';

/**
 * Reconcile one space's manifest. Belt-and-suspenders for the event hooks: prunes
 * orphaned atoms, logs spaceId mismatches (an atom filed under the wrong space),
 * and strips dangling back-references (edges pointing at atom IDs absent from the
 * manifest).
 */
export async function runReconciliationForSpace(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
  }
): Promise<{
  orphanedPruned: number;
  spaceIdMismatches: number;
  danglingBackRefs: number;
}> {
  const { workspaceId, spaceId } = args;

  let orphanedPruned = 0;
  let spaceIdMismatches = 0;
  let danglingBackRefs = 0;
  const deletedAtomKeys: string[] = [];

  try {
    await this.mutateManifest({
      workspaceId,
      spaceId,
      writerType: 'reconcile',
      mutator: (prev) => {
        if (!prev || prev.atoms.length === 0) {
          return {
            next: prev ?? {
              schemaVersion: KG_SCHEMA_VERSION,
              spaceId,
              updatedAt: new Date().toISOString(),
              atoms: [],
            },
            atomWrites: [],
            noChange: true,
          };
        }

        orphanedPruned = 0;
        spaceIdMismatches = 0;
        danglingBackRefs = 0;
        deletedAtomKeys.length = 0;

        const prunedIds = new Set<string>();

        const kept = prev.atoms.filter((a) => {
          // Reaps by retired VOCABULARY (`RETIRED_ATOM_TYPES`), not by a type
          // guard: an entry of a retired type left in a manifest would otherwise
          // score as an unlabelled LONG atom, since the BM25 split asks "not
          // SHORT" rather than "in LONG". A pre-v1.1 entry with no `type` field
          // at all is reaped too; no read-side coercion re-types it.
          const atomType = (a as { type?: string }).type;
          if (atomType === undefined || RETIRED_ATOM_TYPES.includes(atomType)) {
            prunedIds.add(a.id);
            deletedAtomKeys.push(a.storeKey);
            orphanedPruned += 1;
            return false;
          }
          return true;
        });

        const surviving = kept.map((a) => {
          const survivingIds = new Set(kept.map((k) => k.id));
          const cleanedEdges = a.edges.filter((e) => {
            if (prunedIds.has(e.targetId)) {
              danglingBackRefs += 1;
              return false;
            }
            if (!survivingIds.has(e.targetId)) {
              danglingBackRefs += 1;
              return false;
            }
            return true;
          });
          if (cleanedEdges.length === a.edges.length) return a;
          return { ...a, edges: cleanedEdges };
        });

        if (
          orphanedPruned === 0 &&
          spaceIdMismatches === 0 &&
          danglingBackRefs === 0
        ) {
          return { next: prev, atomWrites: [], noChange: true };
        }

        const next: KnowledgeManifest = {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId,
          updatedAt: new Date().toISOString(),
          atoms: surviving,
        };
        return { next, atomWrites: [] };
      },
    });

    if (deletedAtomKeys.length > 0) {
      await this.s3.deleteFiles(deletedAtomKeys).catch((err) => {
        logger.warn('[kg] reconcile: atom.md deletes failed', {
          spaceId,
          count: deletedAtomKeys.length,
          error: err instanceof Error ? err.message : 'unknown',
        });
      });
    }

    if (orphanedPruned > 0) {
      counter('kg.reconcile.orphaned_atoms_pruned', {
        spaceId,
        count: orphanedPruned,
      });
    }
    if (spaceIdMismatches > 0) {
      counter('kg.reconcile.project_id_mismatches', {
        spaceId,
        count: spaceIdMismatches,
      });
      logger.error('[kg] reconcile: spaceId mismatch detected', {
        spaceId,
        mismatchCount: spaceIdMismatches,
      });
    }
    if (danglingBackRefs > 0) {
      counter('kg.reconcile.dangling_back_refs', {
        spaceId,
        count: danglingBackRefs,
      });
    }
  } catch (error) {
    logger.error('[kg] reconcile: write failed', {
      spaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }

  return { orphanedPruned, spaceIdMismatches, danglingBackRefs };
}

/**
 * Scan the object store for every space manifest present under the workspace
 * prefix. Returns the set of spaceIds. Used by the reconciliation
 * job to find orphan space subtrees where the DB space row has
 * been deleted but the object store still holds atoms.
 */
export async function listSpaceIdsWithManifest(
  this: KnowledgeGraphService,
  workspaceId: string
): Promise<string[]> {
  const prefix = KG_STORE_PATHS.workspacePrefix(workspaceId);
  const ids = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const page = await this.s3.listObjects({
      prefix,
      continuationToken,
      maxKeys: 1000,
    });
    for (const obj of page.objects) {
      if (!obj.key.endsWith('/_manifest.json')) continue;
      const rest = obj.key.slice(prefix.length);
      const spaceId = rest.split('/')[0];
      if (spaceId) ids.add(spaceId);
    }
    continuationToken = page.isTruncated
      ? page.nextContinuationToken
      : undefined;
  } while (continuationToken);
  return [...ids];
}

/**
 * Weekly decay pass over one space's manifest. Scope: non-reverted atoms only.
 * Single CAS write per space, batched per run, not per atom.
 *   - An atom with `lastAccessedAt` older than `unusedThresholdDays` loses 0.05
 *     `confidence`.
 *   - An atom with `confidence < 0.3` and `created` older than `pruneAfterDays` is
 *     archived: marked `reverted` (dropped from recall, back-refs cleaned) but never
 *     hard-deleted, so the object-store body stays inspectable and restorable.
 * Returns a summary for the cron's log line.
 */
export async function runDecayForSpace(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    now?: Date;
    unusedThresholdDays?: number;
    pruneAfterDays?: number;
    pruneConfidenceThreshold?: number;
  }
): Promise<{ decayed: number; pruned: number }> {
  const {
    workspaceId,
    spaceId,
    now = new Date(),
    unusedThresholdDays = 7,
    pruneAfterDays = 60,
    pruneConfidenceThreshold = 0.3,
  } = args;
  counter('kg.decay.runs', { spaceId });

  const unusedMs = unusedThresholdDays * 24 * 60 * 60 * 1000;
  const pruneMs = pruneAfterDays * 24 * 60 * 60 * 1000;
  const nowMs = now.getTime();

  let decayed = 0;
  let pruned = 0;

  try {
    await this.mutateManifest({
      workspaceId,
      spaceId,
      writerType: 'decay',
      mutator: (prev) => {
        if (!prev || prev.atoms.length === 0) {
          return {
            next: prev ?? {
              schemaVersion: KG_SCHEMA_VERSION,
              spaceId,
              updatedAt: now.toISOString(),
              atoms: [],
            },
            atomWrites: [],
            noChange: true,
          };
        }

        decayed = 0;
        pruned = 0;
        const prunedIds = new Set<string>();

        const afterDecay = prev.atoms.map((a) => {
          if (a.reverted) return a;
          // Seed atoms (demo/fixture/test) are exempt from the flywheel: never
          // decayed, never pruned. They
          // exist for onboarding/fixtures and `isSeed`'s documented contract
          // is "persists for fixtures, never pruned". Keying off the dedicated
          // flag (not the overloaded `source` field) matches the retrieval
          // guards.
          if (isSeedAtom(a)) return a;
          // Decay on *reinforcement* recency, not injection recency. A mere
          // injection touch bumps `lastAccessedAt`, so keying decay off it would let an
          // atom that's injected often but never actually *used* dodge decay
          // forever and self-reinforce as noise. `lastReinforcedAt` only moves on
          // a genuine outcome (`reinforceFromCompletion`) or at creation; an
          // atom without it falls back to `created`.
          const reinforcedAt = a.lastReinforcedAt ?? a.created;
          const unusedFor = nowMs - new Date(reinforcedAt).getTime();
          if (unusedFor > unusedMs) {
            decayed += 1;
            return {
              ...a,
              confidence: Math.max(0, a.confidence - 0.05),
            };
          }
          return a;
        });

        // Never hard-delete. A low-confidence, aged-out atom is archived (marked `reverted`,
        // dropping out of recall, its object-store body kept) rather than pruned and the object store-deleted.
        const afterPrune = afterDecay.map((a) => {
          if (a.reverted) return a;
          // Seed atoms are prune-exempt (see the decay-map guard above).
          if (isSeedAtom(a)) return a;
          const ageMs = nowMs - new Date(a.created).getTime();
          if (a.confidence < pruneConfidenceThreshold && ageMs > pruneMs) {
            prunedIds.add(a.id);
            pruned += 1;
            return { ...a, reverted: true };
          }
          return a;
        });

        const cleaned =
          prunedIds.size === 0
            ? afterPrune
            : afterPrune.map((a) =>
                prunedIds.has(a.id)
                  ? a
                  : {
                      ...a,
                      edges: a.edges.filter((e) => !prunedIds.has(e.targetId)),
                    }
              );

        if (decayed === 0 && pruned === 0) {
          return { next: prev, atomWrites: [], noChange: true };
        }

        const next: KnowledgeManifest = {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId,
          updatedAt: now.toISOString(),
          atoms: cleaned,
        };
        return { next, atomWrites: [] };
      },
    });

    if (decayed > 0)
      counter('kg.decay.atoms_decayed', { spaceId, count: decayed });
    if (pruned > 0)
      counter('kg.decay.atoms_pruned', { spaceId, count: pruned });
  } catch (error) {
    counter('kg.decay.errors', {
      spaceId,
      errorCode:
        error instanceof KGManifestRetryExhausted
          ? 'manifest-retry-exhausted'
          : 'unknown',
    });
    logger.error('[kg] decay: write failed', {
      spaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }

  return { decayed, pruned };
}

/**
 * The earn-or-die pass for unproven, auto-inserted shared conventions. Mirrors
 * `runDecayForSpace`'s weekly cadence over the workspace manifest, scoped to
 * `autoProvisional` atoms: one that has gone `staleDays` without a genuine
 * reinforcement (`lastReinforcedAt`, falling back to `created`) and without being
 * served on any surface (`lastServedAt`) is archived (status ARCHIVED, removed from
 * recall via the revoke path, object-store body kept). Human-curated and graduated rules never
 * carry the marker. A Postgres re-check (ACTIVE and autoProvisional) guards against
 * manifest drift. The weekly job only calls this when `KG_PROVISIONAL_DECAY=on`.
 */
export async function runProvisionalDecayForWorkspace(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    now?: Date;
    staleDays?: number;
  }
): Promise<{ archived: number }> {
  const {
    workspaceId,
    now = new Date(),
    staleDays = PROVISIONAL_DECAY_STALE_DAYS,
  } = args;
  const staleMs = staleDays * 24 * 60 * 60 * 1000;
  const nowMs = now.getTime();
  counter('kg.provisional_decay.runs', { workspaceId });

  const wsLoaded = await this.loadWorkspaceManifest(workspaceId).catch(
    () => null
  );
  if (!wsLoaded || wsLoaded.manifest.atoms.length === 0) {
    return { archived: 0 };
  }

  // Candidate: a live provisional convention atom that has gone the window with
  // neither a reinforcement nor a serve. `lastReinforcedAt` falls back to `created`,
  // so a fresh atom is spared until it has sat unproven for a window. A serve on any
  // surface counts: reinforcement is written only by a CLI hook session that closed
  // cleanly, so a rule served through MCP or an ask would otherwise be archived while
  // agents still cite it. This is the only reader of `lastServedAt`.
  const staleConventionIds: string[] = [];
  const staleMemoryIds: string[] = [];
  for (const atom of wsLoaded.manifest.atoms) {
    if (atom.type !== 'convention' && atom.type !== STORED_FACT_ATOM_TYPE)
      continue;
    if (atom.reverted || atom.autoProvisional !== true) continue;
    const lastUsedMs = Math.max(
      new Date(atom.lastReinforcedAt ?? atom.created).getTime(),
      atom.lastServedAt ? new Date(atom.lastServedAt).getTime() : 0
    );
    if (nowMs - lastUsedMs <= staleMs) continue;
    if (atom.type === 'convention') {
      staleConventionIds.push(atom.conventionId);
    } else {
      staleMemoryIds.push(atom[STORED_FACT_ID_KEY]);
    }
  }
  const archivedMemories = await this.archiveStaleProvisionalMemories(
    workspaceId,
    staleMemoryIds
  );
  if (staleConventionIds.length === 0) return { archived: archivedMemories };

  // Authoritative drift guard - only archive rows Postgres still agrees are
  // ACTIVE + provisional (a graduation may have flipped the column ahead of the
  // manifest, or a human may have archived the row already). The column is the
  // source of truth for "is provisional"; the manifest gave us only the clock.
  const confirmed = await this.prisma.convention.findMany({
    where: {
      workspaceId,
      id: { in: staleConventionIds },
      status: 'ACTIVE',
      autoProvisional: true,
    },
    select: { id: true },
  });
  if (confirmed.length === 0) return { archived: archivedMemories };
  const confirmedIds = confirmed.map((c) => c.id);

  // Archive the rows (source of truth) then drop the atoms from recall. Postgres
  // first: if a manifest drop fails, the nightly reconcile heals it. The write
  // re-asserts the guard predicate (status ACTIVE and provisional), not just the id
  // set: the guard read above is a separate query, so a graduation or a human archive
  // landing in between would otherwise be archived anyway. Putting the predicate in
  // the WHERE closes that race, which multi-pod deploys widen.
  const archiveResult = await this.prisma.convention.updateMany({
    where: {
      id: { in: confirmedIds },
      status: 'ACTIVE',
      autoProvisional: true,
    },
    data: { status: 'ARCHIVED' },
  });

  // Drive the atom revoke off rows Postgres now reports ARCHIVED (this pass plus any
  // concurrent human archive), not the stale `confirmedIds`. A row that graduated
  // between the guard read and the write is still ACTIVE, so it is excluded and keeps
  // its recall atom, never revoked out from under a just-earned promotion.
  const archivedRows = await this.prisma.convention.findMany({
    where: {
      workspaceId,
      id: { in: confirmedIds },
      status: 'ARCHIVED',
    },
    select: { id: true },
  });
  for (const { id } of archivedRows) {
    // Per-atom guard: a transient revoke failure (e.g. the object store) for one atom must not
    // abort the loop and strand its siblings' recall atoms: the DB row is already
    // ARCHIVED (source of truth), and the nightly kg-pg reconcile heals any manifest
    // lag ("in manifest but not DB ACTIVE → revoke"). Continue + count the rest.
    try {
      await this.revokeConventionAtom({
        conventionId: id,
        workspaceId,
        // The provisional-decay pass: an auto-inserted rule that never
        // earned its place. `decay` rather than `human`.
        cause: 'decay',
      });
    } catch (err) {
      logger.warn(
        '[kg] provisional-decay revoke failed (reconcile will heal)',
        {
          workspaceId,
          conventionId: id,
          error: err instanceof Error ? err.message : 'unknown',
        }
      );
    }
  }

  counter('kg.provisional_decay.archived', {
    workspaceId,
    count: archiveResult.count,
  });
  logger.info('[kg] provisional decay archived unproven auto-atoms', {
    workspaceId,
    archived: archiveResult.count,
    archivedMemories,
  });
  return { archived: archiveResult.count + archivedMemories };
}

/**
 * The memory half of `runProvisionalDecayForWorkspace`,
 * with the same three steps and the same guards: Postgres confirms the row is
 * still ACTIVE and on trial, the archive re-asserts that predicate in its
 * WHERE, and only rows Postgres now reports ARCHIVED lose their atom. The object store
 * body is kept, so Restore on /knowledge brings one back.
 *
 * @returns how many memories were archived.
 */
export async function archiveStaleProvisionalMemories(
  this: KnowledgeGraphService,
  workspaceId: string,
  staleMemoryIds: string[]
): Promise<number> {
  if (staleMemoryIds.length === 0) return 0;
  const onTrial = {
    workspaceId,
    id: { in: staleMemoryIds },
    status: ConventionStatus.ACTIVE,
    autoProvisional: true,
  };
  const archiveResult = await this.prisma.fact.updateMany({
    where: onTrial,
    data: { status: ConventionStatus.ARCHIVED },
  });
  if (archiveResult.count === 0) return 0;

  const archivedRows = await this.prisma.fact.findMany({
    where: {
      workspaceId,
      id: { in: staleMemoryIds },
      status: ConventionStatus.ARCHIVED,
    },
    select: { id: true },
  });
  for (const { id } of archivedRows) {
    try {
      await this.revokeFactAtom({
        [STORED_FACT_ID_KEY]: id,
        workspaceId,
        cause: 'decay',
      });
    } catch (err) {
      logger.warn(
        '[kg] provisional-decay memory revoke failed (reconcile will heal)',
        {
          workspaceId,
          factId: id,
          error: err instanceof Error ? err.message : 'unknown',
        }
      );
    }
  }
  counter('kg.provisional_decay.archived_memories', {
    workspaceId,
    count: archiveResult.count,
  });
  return archiveResult.count;
}

/**
 * Reconcile one space manifest to the workspace's retention window. Episodic
 * space atoms (task, doc, run-outcome, user-activity) past the window are
 * archived out of recall (`reverted: true` plus `planArchivedAt`, object-store body kept,
 * never deleted); retention-archived atoms back inside the window are restored.
 * Standing rules live in the workspace manifest and are exempt: they are bounded by
 * the atom cap (`reconcileAtomCapForManifest`), not by time.
 *
 * Bidirectional and idempotent: a no-op when nothing crosses the boundary. A
 * correctness revert (decay, issue-undo) has `reverted` but no `planArchivedAt`, so
 * it is never touched here. `windowDays = Infinity` only ever restores.
 */
export async function reconcileRetentionForSpace(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
    windowDays: number;
    now?: Date;
  }
): Promise<{ archived: number; restored: number }> {
  const { workspaceId, spaceId, windowDays, now = new Date() } = args;
  const nowMs = now.getTime();
  let archived = 0;
  let restored = 0;

  try {
    await this.mutateManifest({
      workspaceId,
      spaceId,
      writerType: 'retention-sweep',
      mutator: (prev) => {
        if (!prev || prev.atoms.length === 0) {
          return {
            next: prev ?? {
              schemaVersion: KG_SCHEMA_VERSION,
              spaceId,
              updatedAt: now.toISOString(),
              atoms: [],
            },
            atomWrites: [],
            noChange: true,
          };
        }

        archived = 0;
        restored = 0;

        const nextAtoms = prev.atoms.map((a) => {
          // Seeds are lifecycle-exempt (mirrors decay): never archived/restored.
          if (isSeedAtom(a)) return a;

          const past = isAtomPastRetention(a, windowDays, nowMs);

          // Restore: a plan-archived atom that is back inside the window.
          if (a.planArchivedAt && !past) {
            restored += 1;
            const next = { ...a, reverted: false };
            delete (next as { planArchivedAt?: string }).planArchivedAt;
            return next;
          }

          // Archive: a live (non-reverted) atom that has aged past the window.
          // Only touch atoms we could own - a correctness revert has `reverted`
          // but no `planArchivedAt`, so it is excluded by the `!a.reverted` gate.
          if (!a.reverted && past) {
            archived += 1;
            return {
              ...a,
              reverted: true,
              planArchivedAt: now.toISOString(),
            };
          }

          return a;
        });

        if (archived === 0 && restored === 0) {
          return { next: prev, atomWrites: [], noChange: true };
        }

        const next: KnowledgeManifest = {
          schemaVersion: KG_SCHEMA_VERSION,
          spaceId,
          updatedAt: now.toISOString(),
          atoms: nextAtoms,
        };
        return { next, atomWrites: [] };
      },
    });

    if (archived > 0)
      counter('kg.retention.archived', { spaceId, count: archived });
    if (restored > 0)
      counter('kg.retention.restored', { spaceId, count: restored });
  } catch (error) {
    counter('kg.retention.errors', {
      spaceId,
      errorCode:
        error instanceof KGManifestRetryExhausted
          ? 'manifest-retry-exhausted'
          : 'unknown',
    });
    logger.error('[kg] retention sweep: write failed', {
      spaceId,
      workspaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }

  return { archived, restored };
}

/**
 * In-place archive/restore transform shared by the cap reconcile across both
 * manifest shapes (space `ManifestEntry` and workspace `WorkspaceManifestEntry`).
 * It is keyed on the cap marker (`capArchivedAt`), disjoint from `planArchivedAt`,
 * so the two fences never touch each other's atoms.
 *   - Archive: a live atom whose id the sweep picked as over-cap LRU becomes
 *     `reverted: true` plus `capArchivedAt` (object-store body kept, never deleted).
 *   - Restore: a cap-archived atom the sweep picked (workspace back under cap)
 *     becomes `reverted: false`, marker cleared.
 * Seeds are lifecycle-exempt. Idempotent: an id in the wrong state is left
 * untouched, so re-runs and CAS retries converge.
 */
export function applyCapMarkers<
  T extends {
    id: string;
    reverted: boolean;
    capArchivedAt?: string;
    isSeed?: boolean;
  },
>(
  this: KnowledgeGraphService,
  atoms: readonly T[],
  archiveIds: ReadonlySet<string>,
  restoreIds: ReadonlySet<string>,
  nowIso: string
): { nextAtoms: T[]; archived: number; restored: number } {
  let archived = 0;
  let restored = 0;

  const nextAtoms = atoms.map((a): T => {
    if (isSeedAtom(a)) return a;

    // Restore: only a cap-archived atom (has the marker) the sweep selected.
    if (restoreIds.has(a.id) && a.reverted && a.capArchivedAt) {
      restored += 1;
      const next = { ...a, reverted: false };
      delete (next as { capArchivedAt?: string }).capArchivedAt;
      return next as T;
    }

    // Archive: only a live atom the sweep selected as over-cap LRU. A
    // retention-archived atom (`reverted`, no `capArchivedAt`) is excluded by
    // the `!a.reverted` gate, so the cap fence never steals it from retention.
    if (archiveIds.has(a.id) && !a.reverted) {
      archived += 1;
      return { ...a, reverted: true, capArchivedAt: nowIso } as T;
    }

    return a;
  });

  return { nextAtoms, archived, restored };
}

/**
 * Apply one manifest's slice of an atom-cap sweep decision. The workspace-wide LRU
 * selection lives in the sweep job (it needs the cross-manifest PG view); this
 * method is PG-read-free and flips the chosen ids in one manifest (`spaceId ===
 * null` is the workspace manifest, else a space manifest) under the same
 * CAS/dual-write as the other writers. Mirrors `reconcileRetentionForSpace`:
 * archival is non-destructive (`reverted` plus `capArchivedAt`, object-store body kept),
 * restore is its inverse, and a no-op costs only a read.
 */
export async function reconcileAtomCapForManifest(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    /** `null` = the workspace (curated) manifest; otherwise a space manifest. */
    spaceId: string | null;
    /** Live atom ids to archive (over-cap LRU excess). */
    archiveIds: ReadonlySet<string>;
    /** Cap-archived atom ids to restore (workspace back under cap). */
    restoreIds: ReadonlySet<string>;
    now?: Date;
  }
): Promise<{ archived: number; restored: number }> {
  const {
    workspaceId,
    spaceId,
    archiveIds,
    restoreIds,
    now = new Date(),
  } = args;
  if (archiveIds.size === 0 && restoreIds.size === 0)
    return { archived: 0, restored: 0 };

  const nowIso = now.toISOString();
  const scopeTag = spaceId ?? 'workspace';
  let archived = 0;
  let restored = 0;

  try {
    if (spaceId === null) {
      await this.mutateWorkspaceManifest({
        workspaceId,
        writerType: 'cap-sweep',
        mutator: (prev) => {
          if (!prev || prev.atoms.length === 0) {
            return {
              next: prev ?? {
                schemaVersion: KG_SCHEMA_VERSION,
                workspaceId,
                updatedAt: nowIso,
                atoms: [],
              },
              atomWrites: [],
              noChange: true,
            };
          }
          const r = this.applyCapMarkers(
            prev.atoms,
            archiveIds,
            restoreIds,
            nowIso
          );
          archived = r.archived;
          restored = r.restored;
          if (archived === 0 && restored === 0)
            return { next: prev, atomWrites: [], noChange: true };
          return {
            next: {
              schemaVersion: KG_SCHEMA_VERSION,
              workspaceId,
              updatedAt: nowIso,
              atoms: r.nextAtoms,
            },
            atomWrites: [],
          };
        },
      });
    } else {
      await this.mutateManifest({
        workspaceId,
        spaceId,
        writerType: 'cap-sweep',
        mutator: (prev) => {
          if (!prev || prev.atoms.length === 0) {
            return {
              next: prev ?? {
                schemaVersion: KG_SCHEMA_VERSION,
                spaceId,
                updatedAt: nowIso,
                atoms: [],
              },
              atomWrites: [],
              noChange: true,
            };
          }
          const r = this.applyCapMarkers(
            prev.atoms,
            archiveIds,
            restoreIds,
            nowIso
          );
          archived = r.archived;
          restored = r.restored;
          if (archived === 0 && restored === 0)
            return { next: prev, atomWrites: [], noChange: true };
          return {
            next: {
              schemaVersion: KG_SCHEMA_VERSION,
              spaceId,
              updatedAt: nowIso,
              atoms: r.nextAtoms,
            },
            atomWrites: [],
          };
        },
      });
    }

    if (archived > 0)
      counter('kg.cap.archived', { spaceId: scopeTag, count: archived });
    if (restored > 0)
      counter('kg.cap.restored', { spaceId: scopeTag, count: restored });
  } catch (error) {
    counter('kg.cap.errors', {
      spaceId: scopeTag,
      errorCode:
        error instanceof KGManifestRetryExhausted
          ? 'manifest-retry-exhausted'
          : 'unknown',
    });
    logger.error('[kg] cap sweep: write failed', {
      workspaceId,
      spaceId,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }

  return { archived, restored };
}

/**
 * Delete every atom + the manifest for a space. Called on space
 * delete. Prisma cascades the DB rows; this clears the object store.
 */
export async function deleteSpaceAtoms(
  this: KnowledgeGraphService,
  args: {
    workspaceId: string;
    spaceId: string;
  }
): Promise<void> {
  const { workspaceId, spaceId } = args;
  counter('kg.delete.attempts', { spaceId });

  const prefix = KG_STORE_PATHS.spacePrefix(workspaceId, spaceId);
  try {
    let continuationToken: string | undefined;
    let totalDeleted = 0;
    do {
      const page = await this.s3.listObjects({
        prefix,
        continuationToken,
        maxKeys: 1000,
      });
      if (page.objects.length > 0) {
        const keys = page.objects.map((o) => o.key);
        await this.s3.deleteFiles(keys);
        totalDeleted += keys.length;
      }
      continuationToken = page.isTruncated
        ? page.nextContinuationToken
        : undefined;
    } while (continuationToken);

    this.invalidateIndex(workspaceId, spaceId);
    counter('kg.delete.success', { spaceId, deletedCount: totalDeleted });
  } catch (error) {
    counter('kg.delete.failures', {
      errorCode: 'unknown',
    });
    logger.error('[kg] delete: prefix cleanup failed', {
      workspaceId,
      spaceId,
      prefix,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}
