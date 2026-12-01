/**
 * Nightly reconciliation cron for the knowledge graph.
 *
 * Covers every eventual-consistency gap in the KG:
 *   1. For every DB space, run `runReconciliationForSpace()`:
 *      prune atoms whose source is gone, log spaceId mismatches,
 *      strip dangling back-references.
 *   2. For every object store space prefix whose space does not exist in the DB,
 *      cascade-delete via `deleteSpaceAtoms()`.
 *   3. For every workspace, `healScopeTagDrift()`: re-derive each workspace
 *      atom's `scope:` tags from its row and repair the ones that disagree.
 *   4. For every workspace, `healManifestMembershipDrift()`: revoke live
 *      atoms whose row is gone, revive ACTIVE rows whose atom is gone.
 *
 * Why (3) is here and not on the read path: the other reconcile
 * (`reconcileWorkspaceAtoms`) diffs which atoms are listed only and, under PG-truth, is not
 * reached at all, since `kg.controller.ts` returns the PG snapshot above it
 * (reads never write). The only place a content invariant can be held is a
 * cron.
 *
 * (4) is here for the same reason. `reconcileWorkspaceAtoms` is not called
 * under PG-truth, and it loads `prev` from the object store, an async DR projection and so a
 * different store than the one recall reads. A reconcile that reads a different
 * store than recall is not a reconcile.
 */

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter, histogram } from '@/lib/utils/metrics.util';
import { serviceRegistry } from '@/services/service-registry';

const HEAL_FAILED_LOG = '[KnowledgeReconciliationJob] mirror heal failed';

interface KnowledgeReconciliationSummary {
  workspacesProcessed: number;
  spacesReconciled: number;
  totalOrphanedPruned: number;
  totalSpaceIdMismatches: number;
  totalDanglingBackRefs: number;
  deletedSpacePrefixesCleaned: number;
  /** Atoms whose `scope:` tags disagreed with their row and were re-derived. */
  totalScopeTagsHealed: number;
  /** Personal atoms whose row names a different author - refused, not healed. */
  totalScopeUserMovesSkipped: number;
  /**
   * The two listing directions, and they are two fields on purpose.
   * `activeRows − liveAtoms` nets them to nearly zero on a workspace carrying
   * both (our own workspace read −3 against 8 + 11), so anything that adds these two
   * numbers has re-created the instrument this slice replaced.
   */
  totalAtomsRevoked: number;
  totalAtomsRevived: number;
  /** ACTIVE rows whose atom is reverted on purpose (atom cap / retention) -
   *  reported so the refusal is visible, never healed. */
  totalRevivesSkippedReverted: number;
  durationMs: number;
}

export async function runKnowledgeReconciliationJob(): Promise<KnowledgeReconciliationSummary> {
  const startedAt = Date.now();
  counter('kg.reconcile.runs');
  logger.info(
    '[KnowledgeReconciliationJob] Starting nightly KG reconciliation...'
  );

  const kg = serviceRegistry.getKnowledgeGraphService();

  const summary: KnowledgeReconciliationSummary = {
    workspacesProcessed: 0,
    spacesReconciled: 0,
    totalOrphanedPruned: 0,
    totalSpaceIdMismatches: 0,
    totalDanglingBackRefs: 0,
    deletedSpacePrefixesCleaned: 0,
    totalScopeTagsHealed: 0,
    totalScopeUserMovesSkipped: 0,
    totalAtomsRevoked: 0,
    totalAtomsRevived: 0,
    totalRevivesSkippedReverted: 0,
    durationMs: 0,
  };

  const workspaces = await prisma.workspace.findMany({ select: { id: true } });

  for (const workspace of workspaces) {
    const workspaceId = workspace.id;

    // (3) The scope-tag invariant. Its own try/catch and ABOVE the
    // `liveSpaces.length === 0` early-continue below: a workspace with no
    // spaces still has workspace atoms, and a reach repair must not be
    // skipped because the space loop had nothing to do.
    try {
      const heal = await kg.healScopeTagDrift({ workspaceId });
      summary.totalScopeTagsHealed += heal.healed;
      summary.totalScopeUserMovesSkipped += heal.skippedUserMove;
      if (heal.healed > 0 || heal.skippedUserMove > 0) {
        logger.warn('[KnowledgeReconciliationJob] scope-tag drift repaired', {
          workspaceId,
          healed: heal.healed,
          skippedUserMove: heal.skippedUserMove,
          byDirection: heal.byDirection,
        });
      }
    } catch (error) {
      logger.error('[KnowledgeReconciliationJob] scope-tag heal failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }

    // (4) The listing invariant. Its own try/catch and above the same
    // early-continue: a workspace with no spaces still has the rules, and the
    // revive arm is the one that puts a withheld rule back into recall.
    try {
      const mirror = await kg.healManifestMembershipDrift({ workspaceId });
      summary.totalAtomsRevoked += mirror.revoked;
      summary.totalAtomsRevived += mirror.revived;
      summary.totalRevivesSkippedReverted +=
        mirror.skippedReverted.capArchived + mirror.skippedReverted.other;
      if (mirror.revoked > 0 || mirror.revived > 0) {
        logger.warn(
          '[KnowledgeReconciliationJob] manifest listing drift repaired',
          {
            workspaceId,
            revoked: mirror.revoked,
            revived: mirror.revived,
            reviveFailures: mirror.reviveFailures,
            byType: mirror.byType,
          }
        );
      }
    } catch (error) {
      logger.error(HEAL_FAILED_LOG, {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }

    try {
      const liveSpaces = await prisma.space.findMany({
        where: { workspaceId },
        select: { id: true },
      });
      const liveSpaceIds = new Set(liveSpaces.map((p) => p.id));

      const storeSpaceIds = await kg.listSpaceIdsWithManifest(workspaceId);

      // Cascade-delete prefixes for spaces that do not exist in DB.
      const orphanPrefixes = storeSpaceIds.filter(
        (id) => !liveSpaceIds.has(id)
      );
      for (const orphanedSpaceId of orphanPrefixes) {
        try {
          await kg.deleteSpaceAtoms({
            workspaceId,
            spaceId: orphanedSpaceId,
          });
          summary.deletedSpacePrefixesCleaned += 1;
          counter('kg.reconcile.deleted_project_prefixes_cleaned', {
            workspaceId,
            spaceId: orphanedSpaceId,
          });
        } catch (error) {
          logger.error(
            '[KnowledgeReconciliationJob] Orphan prefix delete failed',
            {
              workspaceId,
              spaceId: orphanedSpaceId,
              error: error instanceof Error ? error.message : 'unknown',
            }
          );
        }
      }

      if (liveSpaces.length === 0) {
        summary.workspacesProcessed += 1;
        continue;
      }

      const liveStoreSpaces = storeSpaceIds.filter((id) =>
        liveSpaceIds.has(id)
      );
      for (const spaceId of liveStoreSpaces) {
        try {
          const res = await kg.runReconciliationForSpace({
            workspaceId,
            spaceId,
          });
          summary.spacesReconciled += 1;
          summary.totalOrphanedPruned += res.orphanedPruned;
          summary.totalSpaceIdMismatches += res.spaceIdMismatches;
          summary.totalDanglingBackRefs += res.danglingBackRefs;
        } catch (error) {
          logger.error('[KnowledgeReconciliationJob] Per-space failed', {
            workspaceId,
            spaceId,
            error: error instanceof Error ? error.message : 'unknown',
          });
        }
      }

      summary.workspacesProcessed += 1;
    } catch (error) {
      logger.error('[KnowledgeReconciliationJob] Per-workspace failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  summary.durationMs = Date.now() - startedAt;
  histogram('kg.reconcile.duration_ms', summary.durationMs);
  logger.info('[KnowledgeReconciliationJob] Complete', summary);

  return summary;
}
