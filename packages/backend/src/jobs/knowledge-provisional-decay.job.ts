/**
 * Weekly provisional-decay cron for the knowledge graph.
 *
 * Iterates every workspace and calls
 * `KnowledgeGraphService.runProvisionalDecayForWorkspace()`, the earn-or-die
 * pass for unproven, auto-inserted shared conventions (Tier B/C). A provisional
 * convention that has gone `PROVISIONAL_DECAY_STALE_DAYS` without a genuine
 * reinforcement is archived (status ARCHIVED, dropped from recall, object-store body
 * kept). Human-curated and graduated rules never carry the marker, so this
 * touches only unproven auto rules.
 *
 * Runs alongside the confidence-decay job (`knowledge-decay.job`), which
 * decays episodic PROJECT atoms; this one archives unproven WORKSPACE
 * conventions.
 *
 * Off unless `KG_PROVISIONAL_DECAY=on`. A retirement is automatic when evidence
 * outside the corpus decides it, and only proposed when it rests on statistics
 * about the corpus, because a ranking bug can make a good rule look dead.
 * `/review` proposes rules no agent was sent, and someone with manage rights can turn on retiring
 * unused rules by name.
 */

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import { serviceRegistry } from '@/services/service-registry';

export async function runProvisionalDecayJob(): Promise<{
  workspacesProcessed: number;
  workspacesSkipped: number;
  totalArchived: number;
}> {
  if (process.env.KG_PROVISIONAL_DECAY !== 'on') {
    logger.info('[ProvisionalDecayJob] Off, nothing archived');
    return { workspacesProcessed: 0, workspacesSkipped: 0, totalArchived: 0 };
  }

  const startedAt = Date.now();
  logger.info(
    '[ProvisionalDecayJob] Starting weekly KG provisional-decay run...'
  );

  const workspaces = await prisma.workspace.findMany({ select: { id: true } });

  const kg = serviceRegistry.getKnowledgeGraphService();

  let workspacesProcessed = 0;
  let workspacesSkipped = 0;
  let totalArchived = 0;

  for (const ws of workspaces) {
    try {
      const { archived } = await kg.runProvisionalDecayForWorkspace({
        workspaceId: ws.id,
      });
      workspacesProcessed += 1;
      totalArchived += archived;
    } catch (error) {
      workspacesSkipped += 1;
      counter('kg.provisional_decay.errors', {
        workspaceId: ws.id,
        errorCode: 'job-level',
      });
      logger.error('[ProvisionalDecayJob] Per-workspace decay failed', {
        workspaceId: ws.id,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  logger.info('[ProvisionalDecayJob] Complete', {
    workspacesProcessed,
    workspacesSkipped,
    totalArchived,
    durationMs: Date.now() - startedAt,
  });

  return { workspacesProcessed, workspacesSkipped, totalArchived };
}
