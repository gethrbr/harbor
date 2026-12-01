/**
 * Hourly help-kind sweep.
 *
 * Labels each workspace's live rules and facts that have no help kind yet, so
 * the hook can keep process advice and style out of its ranked slots. The
 * same pass is the backfill and the steady state: a new or edited atom ranks as
 * it always has until the next run labels it.
 *
 * Reads the indexed `kg_atoms` projection to find the workspaces with work, so a
 * fully labelled workspace costs nothing: no manifest load, no model call. Each
 * workspace labels at most `HELP_KIND_SWEEP_LIMIT` atoms a run; a large backlog
 * drains over a few hours. Idempotent: a concurrent second run re-checks each
 * atom under the manifest CAS and labels nothing twice.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { HELP_KIND_LABEL_VERSION } from '@/lib/kg/help-kind';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

interface HelpKindSweepSummary {
  workspacesWithWork: number;
  workspacesFailed: number;
  totalLabelled: number;
  durationMs: number;
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Workspaces with at least one live rule or fact that has text and no help
 * kind, or a kind from an older label set, the same test `atomNeedsHelpKind`
 * applies to the manifest. Kept in
 * step with it on purpose: a workspace this picks that the sweep then finds
 * nothing in would be loaded every hour for nothing.
 */
export async function workspacesNeedingHelpKinds(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ workspaceId: string }>>`
    SELECT DISTINCT "workspaceId"
    FROM kg_atoms
    WHERE type IN ('convention', ${STORED_FACT_ATOM_TYPE})
      AND reverted = false
      AND (
        NOT (body ? 'helpKind')
        OR coalesce((body->>'helpKindV')::int, 1) < ${HELP_KIND_LABEL_VERSION}
      )
      AND btrim(coalesce(body->>'body', '')) <> ''
  `;
  return rows.map((row) => row.workspaceId);
}

export async function runKgHelpKindSweepJob(): Promise<HelpKindSweepSummary> {
  const start = Date.now();
  const workspaceIds = await workspacesNeedingHelpKinds(prisma);
  const kg = serviceRegistry.getKnowledgeGraphService();

  let workspacesFailed = 0;
  let totalLabelled = 0;
  for (const workspaceId of workspaceIds) {
    try {
      const { labelled } = await kg.labelWorkspaceHelpKinds(workspaceId);
      totalLabelled += labelled;
    } catch (error) {
      workspacesFailed += 1;
      logger.error('[kg-help-kind-sweep] per-workspace sweep failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  const summary: HelpKindSweepSummary = {
    workspacesWithWork: workspaceIds.length,
    workspacesFailed,
    totalLabelled,
    durationMs: Date.now() - start,
  };
  if (workspaceIds.length > 0) {
    logger.info('[kg-help-kind-sweep] help-kind sweep complete', summary);
  }
  return summary;
}
