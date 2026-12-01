/**
 * Weekly decay cron for the knowledge graph.
 *
 * Iterates every space that has a KG manifest and calls
 * `KnowledgeGraphService.runDecayForSpace()` - which handles the
 * inner "nudge unused atoms, prune the stale & low-confidence ones"
 * policy.
 *
 * Scope: non-reverted atoms only. Reverts are hard-pruned at transition
 * time by the issue-service hook; confidence is the wrong knob for an
 * explicit unvalidation signal.
 */

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import { serviceRegistry } from '@/services/service-registry';

export async function runKnowledgeDecayJob(): Promise<{
  spacesProcessed: number;
  spacesSkipped: number;
  totalDecayed: number;
  totalPruned: number;
}> {
  const startedAt = Date.now();
  logger.info('[KnowledgeDecayJob] Starting weekly KG decay run...');

  const spaces = await prisma.space.findMany({
    select: { id: true, workspaceId: true },
  });

  const kg = serviceRegistry.getKnowledgeGraphService();

  let spacesProcessed = 0;
  let spacesSkipped = 0;
  let totalDecayed = 0;
  let totalPruned = 0;

  for (const space of spaces) {
    try {
      const result = await kg.runDecayForSpace({
        workspaceId: space.workspaceId,
        spaceId: space.id,
      });
      spacesProcessed += 1;
      totalDecayed += result.decayed;
      totalPruned += result.pruned;
    } catch (error) {
      spacesSkipped += 1;
      counter('kg.decay.errors', {
        spaceId: space.id,
        errorCode: 'job-level',
      });
      logger.error('[KnowledgeDecayJob] Per-space decay failed', {
        spaceId: space.id,
        workspaceId: space.workspaceId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  logger.info('[KnowledgeDecayJob] Complete', {
    spacesProcessed,
    spacesSkipped,
    totalDecayed,
    totalPruned,
    durationMs: Date.now() - startedAt,
  });

  return { spacesProcessed, spacesSkipped, totalDecayed, totalPruned };
}
