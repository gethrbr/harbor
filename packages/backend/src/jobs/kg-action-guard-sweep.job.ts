/**
 * Hourly action-guard sweep.
 *
 * Labels each workspace's live rules with the agent actions they govern
 * (`lib/kg/action-guard-label.ts`), so `GET /context/action-rules` can hand an
 * agent the workspace's rule at the command that takes the action. The same pass is
 * the backfill and the steady state: a new or edited rule is not served for an
 * action until the next run labels it.
 *
 * Reads the indexed `kg_atoms` projection to find the workspaces with work, so
 * a fully labelled workspace costs nothing: no manifest load, no model call.
 * Each workspace labels at most `ACTION_GUARD_SWEEP_LIMIT` rules a run.
 * Idempotent: a concurrent second run re-checks each atom under the manifest
 * CAS and labels nothing twice.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { ACTION_GUARD_LABEL_VERSION } from '@/lib/kg/action-guard-label';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

interface ActionGuardSweepSummary {
  workspacesWithWork: number;
  workspacesFailed: number;
  totalLabelled: number;
  durationMs: number;
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Workspaces with at least one live rule that has text and no action-guard
 * label, or one from an older label prompt: the test `atomNeedsActionGuard`
 * applies to the manifest, kept in step with it on purpose.
 */
export async function workspacesNeedingActionGuards(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ workspaceId: string }>>`
    SELECT DISTINCT "workspaceId"
    FROM kg_atoms
    WHERE type = 'convention'
      AND reverted = false
      AND (
        NOT (body ? 'actionGuard')
        OR coalesce((body->>'actionGuardV')::int, 1) < ${ACTION_GUARD_LABEL_VERSION}
      )
      AND btrim(coalesce(body->>'body', '')) <> ''
  `;
  return rows.map((row) => row.workspaceId);
}

export async function runKgActionGuardSweepJob(): Promise<ActionGuardSweepSummary> {
  const start = Date.now();
  const workspaceIds = await workspacesNeedingActionGuards(prisma);
  const kg = serviceRegistry.getKnowledgeGraphService();

  let workspacesFailed = 0;
  let totalLabelled = 0;
  for (const workspaceId of workspaceIds) {
    try {
      const { labelled } = await kg.labelWorkspaceActionGuards(workspaceId);
      totalLabelled += labelled;
    } catch (error) {
      workspacesFailed += 1;
      logger.error('[kg-action-guard-sweep] per-workspace sweep failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  const summary: ActionGuardSweepSummary = {
    workspacesWithWork: workspaceIds.length,
    workspacesFailed,
    totalLabelled,
    durationMs: Date.now() - start,
  };
  if (workspaceIds.length > 0) {
    logger.info('[kg-action-guard-sweep] action-guard sweep complete', summary);
  }
  return summary;
}
