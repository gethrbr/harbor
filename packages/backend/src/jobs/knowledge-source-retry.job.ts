// Knowledge-source retry sweep.
//
// Drains KnowledgeSource rows that failed extraction and are due for another
// attempt (status ERROR + nextRetryAt in the past). Each row is re-run via
// KnowledgeSourceService.triggerExtraction, which on success returns the
// source to ACTIVE and clears the retry cycle, and on failure reschedules the
// next backoff (or, once the attempt cap is hit, stops auto-retrying and
// notifies the owner). ERROR is therefore not terminal.
//
// Pod-safe: the claim uses SELECT … FOR UPDATE SKIP LOCKED + a short lease so
// multiple backend instances never re-run the same source on overlapping
// cron ticks (mirrors ContextOutboxService.claimBatch).

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { serviceRegistry } from '@/services/service-registry';

const RETRY_SWEEP_BATCH = Number(
  process.env.KNOWLEDGE_SOURCE_RETRY_BATCH ?? 25
);

// Lease window. After a row is claimed we push nextRetryAt forward so a
// concurrent pod won't re-claim it mid-flight. The extraction attempt
// overwrites it (success → null, failure → real backoff). The lease only
// matters if the pod crashes during extraction - the row becomes eligible
// again after the lease instead of being stranded.
const CLAIM_LEASE_MS = Number(
  process.env.KNOWLEDGE_SOURCE_RETRY_LEASE_MS ?? 10 * 60_000
);

interface KnowledgeSourceRetrySummary {
  claimed: number;
  succeeded: number;
  failedAgain: number;
  /** Rows skipped this sweep because the workspace is over its cost ceiling. */
  deferred: number;
  durationMs: number;
}

export async function runKnowledgeSourceRetryJob(
  now: Date = new Date()
): Promise<KnowledgeSourceRetrySummary> {
  const start = Date.now();
  const summary: KnowledgeSourceRetrySummary = {
    claimed: 0,
    succeeded: 0,
    failedAgain: 0,
    deferred: 0,
    durationMs: 0,
  };

  const leaseUntil = new Date(now.getTime() + CLAIM_LEASE_MS);
  const claimed = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; workspaceId: string }[]>`
      SELECT "id", "workspaceId"
      FROM "knowledge_sources"
      WHERE "status" = 'ERROR'
        AND "nextRetryAt" IS NOT NULL
        AND "nextRetryAt" <= ${now}
      ORDER BY "nextRetryAt" ASC
      LIMIT ${RETRY_SWEEP_BATCH}
      FOR UPDATE SKIP LOCKED
    `;
    if (rows.length === 0) return [];
    await tx.knowledgeSource.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { nextRetryAt: leaseUntil },
    });
    return rows;
  });

  summary.claimed = claimed.length;
  if (claimed.length === 0) {
    summary.durationMs = Date.now() - start;
    return summary;
  }

  const service = serviceRegistry.getKnowledgeSourceService();

  for (const row of claimed) {
    try {
      await service.triggerExtraction(row.id, row.workspaceId);
      summary.succeeded++;
    } catch {
      // triggerExtraction already recorded the failure (scheduled the next
      // backoff, or exhausted the cap and notified the owner). Nothing else
      // to do here - just keep the rest of the batch moving.
      summary.failedAgain++;
    }
  }

  summary.durationMs = Date.now() - start;
  logger.info('[knowledge-source-retry] sweep complete', summary);
  return summary;
}
