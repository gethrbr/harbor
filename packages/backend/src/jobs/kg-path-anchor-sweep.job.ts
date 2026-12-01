/**
 * Hourly path-anchor sweep.
 *
 * Derives, for each workspace's live rules and facts, the file patterns their
 * text names (`lib/kg/path-anchors.ts`), so the pull hook can hand a rule to an
 * agent the moment it touches such a file. The same pass is the backfill and
 * the steady state: a new or edited atom has no anchors until the next run, and
 * until then it reaches agents only through the prompt channel, as before.
 *
 * Reads the indexed `kg_atoms` projection to find the workspaces with work, so
 * a fully anchored workspace costs nothing: no manifest load. No model call is
 * made at all; the derivation is a regex over the body. Idempotent under the
 * manifest CAS, like the help-kind sweep it is modelled on.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { PATH_ANCHOR_VERSION } from '@/lib/kg/path-anchors';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

interface PathAnchorSweepSummary {
  workspacesWithWork: number;
  workspacesFailed: number;
  totalAnchored: number;
  totalWithPaths: number;
  durationMs: number;
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Workspaces with at least one live rule or fact that has text and no anchors
 * at the current derivation version: the same test `atomNeedsPathAnchors`
 * applies to the manifest, kept in step on purpose.
 */
async function workspacesNeedingPathAnchors(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ workspaceId: string }>>`
    SELECT DISTINCT "workspaceId"
    FROM kg_atoms
    WHERE type IN ('convention', ${STORED_FACT_ATOM_TYPE})
      AND reverted = false
      AND (
        NOT (body ? 'anchors')
        OR coalesce((body->'anchors'->>'v')::int, 0) < ${PATH_ANCHOR_VERSION}
      )
      AND btrim(coalesce(body->>'body', '')) <> ''
  `;
  return rows.map((row) => row.workspaceId);
}

export async function runKgPathAnchorSweepJob(): Promise<PathAnchorSweepSummary> {
  const start = Date.now();
  const workspaceIds = await workspacesNeedingPathAnchors(prisma);
  const kg = serviceRegistry.getKnowledgeGraphService();

  let workspacesFailed = 0;
  let totalAnchored = 0;
  let totalWithPaths = 0;
  for (const workspaceId of workspaceIds) {
    try {
      const { anchored, withPaths } =
        await kg.labelWorkspacePathAnchors(workspaceId);
      totalAnchored += anchored;
      totalWithPaths += withPaths;
    } catch (error) {
      workspacesFailed += 1;
      logger.error('[kg-path-anchor-sweep] per-workspace sweep failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  const summary: PathAnchorSweepSummary = {
    workspacesWithWork: workspaceIds.length,
    workspacesFailed,
    totalAnchored,
    totalWithPaths,
    durationMs: Date.now() - start,
  };
  if (workspaceIds.length > 0) {
    logger.info('[kg-path-anchor-sweep] path-anchor sweep complete', summary);
  }
  return summary;
}
