// Scheduled object store to `kg_atoms` reconcile backstop.
//
// Defense in depth behind the live durable dual-write: even if a write path
// slips an atom past the outbox retry, this sweep re-spaces it from the object store
// manifest (the source of record) so the graph converges within a bounded
// window. Two modes:
//
//   - 'rolling' (hourly): read each workspace's direction-aware watermark and
//     skip any unchanged since the last reconcile (the `kg_reconcile_state`
//     watermark). The watermark tracks the source store's change signal:
//     `MAX(kg_atoms.updatedAt)` under PG-truth, the object-store manifest ETag under
//     store-truth (`KG_PG_SOURCE_OF_TRUTH=false`, see `getWorkspaceReconcileWatermark`). Keying it on
//     the object-store ETag under PG-truth would skip exactly the workspace whose object-store DR
//     copy a failed projection left behind. Only changed workspaces are
//     diffed, workspace-scope only. A quiet fleet costs one indexed read per
//     workspace.
//   - 'full' (nightly): reconcile every workspace including every space
//     manifest, regardless of watermark. This restores an out-of-band-deleted
//     row and covers space-scoped drift the rolling pass skips. Bounded per
//     run; logs if the cap is hit (no silent truncation).
//
// The id-diff and heal live in `KnowledgeGraphService.reconcileWorkspaceToDb`;
// this job is the scheduler, watermark bookkeeping and drift summary.

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter, histogram } from '@/lib/utils/metrics.util';
import { serviceRegistry } from '@/services/service-registry';

type KgPgReconcileMode = 'rolling' | 'full';

// Generous cap so a large backlog never monopolises a single full run;
// workspaces are taken oldest-reconciled-first so coverage rotates. A backstop,
// not a steady-state limit.
const MAX_WORKSPACES_PER_FULL_RUN = 2000;

interface KgPgReconcileSummary {
  mode: KgPgReconcileMode;
  workspacesScanned: number;
  workspacesReconciled: number;
  workspacesSkipped: number;
  totalMissingUpserts: number;
  totalExtraRevokes: number;
  errors: number;
  capped: boolean;
  durationMs: number;
}

export async function runKgPgReconcileJob(
  mode: KgPgReconcileMode
): Promise<KgPgReconcileSummary> {
  const start = Date.now();
  counter('kg.pg_reconcile.runs', { mode });
  logger.info('[KgPgReconcile] starting', { mode });

  const kg = serviceRegistry.getKnowledgeGraphService();

  // Full pass takes least-recently-reconciled workspaces first so a capped run
  // rotates coverage; rolling skips unchanged ETags so order barely matters.
  const states = await prisma.kgReconcileState.findMany({
    select: { workspaceId: true, lastReconciledAt: true },
  });
  const lastReconciledAt = new Map(
    states.map((s) => [s.workspaceId, s.lastReconciledAt])
  );
  const workspaces = await prisma.workspace.findMany({ select: { id: true } });
  workspaces.sort((a, b) => {
    // Never-reconciled (null) first, then oldest reconcile first.
    const ta = lastReconciledAt.get(a.id)?.getTime() ?? -Infinity;
    const tb = lastReconciledAt.get(b.id)?.getTime() ?? -Infinity;
    return ta - tb;
  });

  const capped =
    mode === 'full' && workspaces.length > MAX_WORKSPACES_PER_FULL_RUN;
  const batch =
    mode === 'full'
      ? workspaces.slice(0, MAX_WORKSPACES_PER_FULL_RUN)
      : workspaces;

  const summary: KgPgReconcileSummary = {
    mode,
    workspacesScanned: 0,
    workspacesReconciled: 0,
    workspacesSkipped: 0,
    totalMissingUpserts: 0,
    totalExtraRevokes: 0,
    errors: 0,
    capped,
    durationMs: 0,
  };

  for (const { id: workspaceId } of batch) {
    summary.workspacesScanned += 1;
    try {
      // Direction-aware change-signal: PG `MAX(updatedAt)` under PG-truth, the object store
      // manifest ETag under store-truth. Stored in `lastEtag` either way
      // (an opaque watermark string the skip compares for equality).
      const watermark = await kg.getWorkspaceReconcileWatermark(workspaceId);

      // Rolling: skip workspaces whose source-store watermark is unchanged since
      // the last reconcile. A null watermark (no data yet) with no prior state is
      // also skipped: nothing to converge.
      if (mode === 'rolling') {
        const state = await prisma.kgReconcileState.findUnique({
          where: { workspaceId },
        });
        const unchanged =
          state?.lastEtag != null &&
          watermark != null &&
          state.lastEtag === watermark;
        const neverHadData = watermark == null && !state?.lastReconciledAt;
        if (unchanged || neverHadData) {
          summary.workspacesSkipped += 1;
          continue;
        }
      }

      const res = await kg.reconcileWorkspaceToDb({
        workspaceId,
        includeSpaces: mode === 'full',
      });
      summary.workspacesReconciled += 1;
      summary.totalMissingUpserts += res.missingUpserts;
      summary.totalExtraRevokes += res.extraRevokes;

      await prisma.kgReconcileState.upsert({
        where: { workspaceId },
        create: {
          workspaceId,
          lastEtag: watermark,
          lastReconciledAt: new Date(),
        },
        update: { lastEtag: watermark, lastReconciledAt: new Date() },
      });
    } catch (error) {
      summary.errors += 1;
      logger.error('[KgPgReconcile] per-workspace failed', {
        workspaceId,
        mode,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  summary.durationMs = Date.now() - start;
  histogram('kg.pg_reconcile.duration_ms', summary.durationMs, { mode });
  if (capped) {
    logger.warn(
      '[KgPgReconcile] full run hit the per-run cap: remaining workspaces roll to the next run',
      { cap: MAX_WORKSPACES_PER_FULL_RUN, total: workspaces.length }
    );
  }
  logger.info('[KgPgReconcile] complete', summary);
  return summary;
}
