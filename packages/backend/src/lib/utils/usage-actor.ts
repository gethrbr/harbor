/**
 * Who a background or system LLM call is logged against.
 *
 * `TokenUsage.userId` is a non-null FK to `User`, but background ops (connector
 * distill, contradiction checks, dashboard intelligence, KG building) have no
 * human initiator. Their usage is tracked for the per-workspace cost ceiling,
 * so we attribute it to the workspace owner.
 *
 * Returns `null` when the workspace / owner can't be resolved; callers then
 * skip metering. This is intentionally fail-open: a usage lookup must never
 * block background work, and a dropped ceiling row is preferable to an aborted
 * job (the ceiling is a safety net, not an accounting ledger).
 *
 * Fail-open, but never fail-quiet: every skip logs a warning and bumps a
 * counter, so "is the meter dropping rows?" can be answered without
 * re-deriving it from the provider's bill.
 */
import type { PrismaClient } from '@prisma/client';

import { prisma as defaultPrisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';

/**
 * Process-lifetime count of metering rows dropped because no actor resolved,
 * by reason. Read by {@link getUsageActorSkips}; reset only by a restart.
 */
const skipCounts: Record<UsageActorSkipReason, number> = {
  workspace_not_found: 0,
  workspace_has_no_owner: 0,
  lookup_failed: 0,
};

type UsageActorSkipReason =
  | 'workspace_not_found'
  | 'workspace_has_no_owner'
  | 'lookup_failed';

function recordSkip(
  reason: UsageActorSkipReason,
  workspaceId: string,
  detail?: string
): null {
  skipCounts[reason] += 1;
  logger.warn('[meter] metering skipped: no usage actor resolved', {
    workspaceId,
    reason,
    detail,
    // Running total so a single log line answers "how bad is this?" without
    // needing the whole history grepped back out.
    skippedSoFar: skipCounts[reason],
    alertCategory: 'usage_tracking_skip',
  });
  return null;
}

export async function resolveWorkspaceUsageActor(
  workspaceId: string,
  client: PrismaClient = defaultPrisma
): Promise<string | null> {
  try {
    const workspace = await client.workspace.findUnique({
      where: { id: workspaceId },
      select: { ownerId: true },
    });
    if (!workspace) return recordSkip('workspace_not_found', workspaceId);
    if (!workspace.ownerId)
      return recordSkip('workspace_has_no_owner', workspaceId);
    return workspace.ownerId;
  } catch (error) {
    return recordSkip(
      'lookup_failed',
      workspaceId,
      error instanceof Error ? error.message : String(error)
    );
  }
}
