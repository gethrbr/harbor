// Chat-staging corroboration + sweep cron.
//
// Runs once a day:
//   1. Walks every unresolved staged memory chunk and asks
//      `findCorroboratingTaskAtoms` whether a task-source atom within the
//      14-day sliding window semantically matches it. If so, the chunk is
//      promoted with `mode: "corroboration"` and the atom id is recorded
//      on the row so future audits can trace why a chunk became visible.
//   2. Expires any staged chunk past its 30-day TTL via
//      `stagingService.expireOldChunks`. Sweep runs after promotion so a
//      chunk that gets corroborated on its last day isn't accidentally
//      expired in the same tick.
//
// The job is best-effort: a single workspace's failure must not poison the
// rest of the loop, so each chunk is wrapped in its own try/catch. Counts
// roll up into the log line at the end for ops visibility.

import { prisma } from '@/lib/utils/db';
import { trackKgEvent } from '@/lib/utils/kg-telemetry';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

interface RunResult {
  readonly examined: number;
  readonly corroborated: number;
  readonly promotionErrors: number;
  readonly expired: number;
}

export async function runStagingCorroborationJob(
  now: Date = new Date()
): Promise<RunResult> {
  const stagingService = serviceRegistry.getStagingService();
  const kgService = serviceRegistry.getKnowledgeGraphService();

  const chunks = await stagingService.listUnresolved(now);
  if (chunks.length === 0) {
    const expired = await stagingService.expireOldChunks(now);
    if (expired > 0) {
      trackKgEvent('kg_staging_discarded', {
        mode: 'expired',
        count: expired,
      });
    }
    logger.info('[staging-corroboration] no unresolved chunks', { expired });
    return { examined: 0, corroborated: 0, promotionErrors: 0, expired };
  }

  // Cache workspace owners - promoteChunk needs a userId to stamp the
  // frontmatter `updatedBy` field, but the cron has no real authoring
  // identity. We attribute to the workspace owner and tag the row with
  // `suggestMode: "corroboration"` so downstream auditors can distinguish
  // human writes from machine promotions.
  const ownerCache = new Map<string, string>();
  async function resolveOwnerId(workspaceId: string): Promise<string> {
    const cached = ownerCache.get(workspaceId);
    if (cached) return cached;
    const ws = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { ownerId: true },
    });
    const ownerId = ws?.ownerId ?? 'system';
    ownerCache.set(workspaceId, ownerId);
    return ownerId;
  }

  let corroborated = 0;
  let promotionErrors = 0;

  for (const chunk of chunks) {
    try {
      const matches = await kgService.findCorroboratingTaskAtoms({
        workspaceId: chunk.workspaceId,
        content: chunk.content,
        windowDays: 14,
        limit: 1,
      });
      if (matches.length === 0) continue;

      const top = matches[0]!;
      const ownerId = await resolveOwnerId(chunk.workspaceId);
      await stagingService.promoteChunk({
        id: chunk.id,
        workspaceId: chunk.workspaceId,
        userId: ownerId,
        mode: 'corroboration',
        corroboratedByAtomId: top.id,
      });
      corroborated++;
      logger.info('[staging-corroboration] promoted via corroboration', {
        chunkId: chunk.id,
        workspaceId: chunk.workspaceId,
        atomId: top.id,
        atomType: top.type,
        score: top.score,
      });
      trackKgEvent('kg_staging_promoted', {
        chunkId: chunk.id,
        workspaceId: chunk.workspaceId,
        mode: 'corroboration',
        kind: chunk.kind ?? null,
        corroboratedByAtomId: top.id,
        score: top.score,
      });
    } catch (err) {
      promotionErrors++;
      logger.warn('[staging-corroboration] chunk processing failed', {
        chunkId: chunk.id,
        workspaceId: chunk.workspaceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const expired = await stagingService.expireOldChunks(now);
  if (expired > 0) {
    trackKgEvent('kg_staging_discarded', {
      mode: 'expired',
      count: expired,
    });
  }

  logger.info('[staging-corroboration] run complete', {
    examined: chunks.length,
    corroborated,
    promotionErrors,
    expired,
  });

  return {
    examined: chunks.length,
    corroborated,
    promotionErrors,
    expired,
  };
}
