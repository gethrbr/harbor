/**
 * Hourly rule-card sweep.
 *
 * Writes each workspace's live rules and facts a card that says when the rule
 * applies, in the words of the task, for the reader to judge it by. The same
 * pass is the backfill and the steady state: a new or edited rule is read by
 * its body alone until the next run cards it.
 *
 * Reads the indexed `kg_atoms` projection to find the workspaces with work, so
 * a fully carded workspace costs nothing: no manifest load, no model call.
 * Each workspace cards at most `RULE_CARD_SWEEP_LIMIT` rules a run; a large
 * backlog drains over a few hours. Idempotent: a concurrent second run
 * re-checks each atom under the manifest CAS and cards nothing twice.
 */
import type { Prisma, PrismaClient } from '@prisma/client';

import { RULE_CARD_VERSION } from '@/lib/kg/rule-card';
import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

interface RuleCardSweepSummary {
  workspacesWithWork: number;
  workspacesFailed: number;
  totalCarded: number;
  durationMs: number;
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Workspaces with at least one live rule or fact that has text and no card,
 * or a card from an older card prompt: the test `atomNeedsCard` applies to the
 * manifest. Kept in step with it on purpose: a workspace this picks that the
 * sweep then finds nothing in would be loaded every hour for nothing.
 */
export async function workspacesNeedingRuleCards(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ workspaceId: string }>>`
    SELECT DISTINCT "workspaceId"
    FROM kg_atoms
    WHERE type IN ('convention', ${STORED_FACT_ATOM_TYPE})
      AND reverted = false
      AND (
        NOT (body ? 'card')
        OR coalesce((body->>'cardV')::int, 1) < ${RULE_CARD_VERSION}
      )
      AND btrim(coalesce(body->>'body', '')) <> ''
  `;
  return rows.map((row) => row.workspaceId);
}

export async function runKgRuleCardSweepJob(): Promise<RuleCardSweepSummary> {
  const start = Date.now();
  const workspaceIds = await workspacesNeedingRuleCards(prisma);
  const kg = serviceRegistry.getKnowledgeGraphService();

  let workspacesFailed = 0;
  let totalCarded = 0;
  for (const workspaceId of workspaceIds) {
    try {
      const { carded } = await kg.writeWorkspaceRuleCards(workspaceId);
      totalCarded += carded;
    } catch (error) {
      workspacesFailed += 1;
      logger.error('[kg-rule-card-sweep] per-workspace sweep failed', {
        workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  const summary: RuleCardSweepSummary = {
    workspacesWithWork: workspaceIds.length,
    workspacesFailed,
    totalCarded,
    durationMs: Date.now() - start,
  };
  if (workspaceIds.length > 0) {
    logger.info('[kg-rule-card-sweep] rule-card sweep complete', summary);
  }
  return summary;
}
