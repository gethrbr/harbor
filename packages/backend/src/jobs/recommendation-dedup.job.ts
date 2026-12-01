// Convention-emergence dedup
// post-factum.
//
// Two emergence checks can race when N-th paraphrase chunks land in two
// concurrent chat sessions. Each sees the cluster size cross
// the threshold, each calls createProposal - and bodyHash suppression is a
// best-effort check inside two separate inserts, not a unique constraint.
//
// Closing the race with a redlock would be honest but expensive (every
// emergence check pays the Redis hop even when no race exists). Instead we
// accept the duplicate write and collapse it here, nightly:
//
//   for each (workspaceId, type, bodyHash) group of PENDING Recommendations
//   where group.size > 1:
//     KEEP the oldest row (earliest createdAt - first writer wins, matches
//     the order an attentive operator would have inspected manually)
//     DISMISS the rest, attribute their participating-chunk counts to the
//     kept row via uniqueUserCount += sum(dupes.uniqueUserCount), preserve
//     the rest as DISMISSED rows for audit trail
//
// We deliberately do not touch linked Convention/Skill/Fact rows on
// the dupes - emergence-born recs have no linked entity at the proposal
// stage (those get created on approval). If a future code path ever does
// link them at proposal time, the safe behaviour is unchanged: dedup only
// affects the Recommendation status.
//
// We deliberately do not set suppressedAt on the dismissed rows - the
// retained row should remain a live PENDING candidate. Future identical
// proposals can be safely no-op'd by the existing bodyHash check against
// the kept PENDING (it will pass through createProposal's first-writer guard,
// but the next dedup tick collapses it just the same).

import { RecommendationStatus } from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';

const DEDUP_LIMIT_PER_RUN = 1000;

interface RecommendationDedupSummary {
  groupsCollapsed: number;
  duplicatesDismissed: number;
  durationMs: number;
}

interface DupeRow {
  id: string;
  uniqueUserCount: number;
}

interface DupeGroup {
  workspaceId: string;
  type: string;
  bodyHash: string;
  keepId: string;
  dupes: DupeRow[];
}

const findDuplicateGroups = async (limit: number): Promise<DupeGroup[]> => {
  // One query: for each (workspaceId, type, bodyHash) PENDING group with
  // size > 1, return the row marked to KEEP (oldest) and the dupes (rest).
  //
  // The DISTINCT-ON-by-(group, createdAt ASC) gives the keeper deterministically;
  // the remaining rows in the same group are the dupes we'll collapse. We
  // emit one row per (group, dupe) pair so the application code can fold
  // them into DupeGroups in memory.
  const rows = await prisma.$queryRaw<
    Array<{
      workspaceId: string;
      type: string;
      bodyHash: string;
      keepId: string;
      dupeId: string;
      dupeUniqueUserCount: number;
    }>
  >`
    WITH ranked AS (
      SELECT
        r."id",
        r."workspaceId",
        r."type",
        r."bodyHash",
        r."uniqueUserCount",
        ROW_NUMBER() OVER (
          PARTITION BY r."workspaceId", r."type", r."bodyHash"
          ORDER BY r."createdAt" ASC, r."id" ASC
        ) AS rn,
        FIRST_VALUE(r."id") OVER (
          PARTITION BY r."workspaceId", r."type", r."bodyHash"
          ORDER BY r."createdAt" ASC, r."id" ASC
        ) AS keep_id
      FROM "recommendations" r
      WHERE r."status" = 'PENDING'
        AND r."bodyHash" IS NOT NULL
    )
    SELECT
      "workspaceId",
      "type",
      "bodyHash",
      keep_id AS "keepId",
      "id" AS "dupeId",
      "uniqueUserCount" AS "dupeUniqueUserCount"
    FROM ranked
    WHERE rn > 1
      -- A copy filed as the challenger of an open
      -- conflict is not a mere duplicate. Dismissing it here left the conflict
      -- ROUTED with no PENDING card to decide it from, and the surviving copy
      -- with no pair, so the contradiction never reached a person.
      AND NOT EXISTS (
        SELECT 1 FROM "atom_conflicts" c
        WHERE c."challengerRecommendationId" = ranked."id"
          AND c."resolution" = 'ROUTED'
          AND c."resolvedAt" IS NULL
      )
    LIMIT ${limit}
  `;

  // Fold per (workspaceId, type, bodyHash).
  const byKey = new Map<string, DupeGroup>();
  for (const r of rows) {
    const key = `${r.workspaceId}::${r.type}::${r.bodyHash}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        workspaceId: r.workspaceId,
        type: r.type,
        bodyHash: r.bodyHash,
        keepId: r.keepId,
        dupes: [],
      };
      byKey.set(key, group);
    }
    group.dupes.push({ id: r.dupeId, uniqueUserCount: r.dupeUniqueUserCount });
  }
  return [...byKey.values()];
};

/**
 * Collapse one duplicate group, and CLAIM it while doing so.
 *
 * The `status: PENDING` predicate is not a filter - it is the concurrency
 * guard, and it is what makes this sweep safe to run on two instances at once.
 * The DISMISSED write is idempotent on its own; `uniqueUserCount: { increment }`
 * is not, so a second concurrent runner would inflate the kept row's author
 * count by the group's whole sum. With the predicate the loser matches zero rows
 * and skips both writes.
 *
 * Two runners compute the SAME disjoint groups and the loser matches nothing.
 * A PARTIAL claim is still possible, though: a person can approve or dismiss
 * one of the dupes between the candidate read and this write. The kept row
 * would then be credited with users of a row that is now live on its own, so a
 * partial claim rolls the whole group back (`PartialClaim`) and the next run
 * recomputes it from what is still PENDING.
 *
 * @returns how many rows THIS runner collapsed (0 if another instance won).
 */
/** Thrown inside the claim to roll a partly-claimed group back. */
class PartialClaim extends Error {
  constructor(groupKeepId: string) {
    super(`dedup group of ${groupKeepId} changed since it was read`);
    this.name = 'PartialClaim';
  }
}

const collapseGroup = async (group: DupeGroup): Promise<number> => {
  const dupeSumUsers = group.dupes.reduce(
    (sum, d) => sum + (d.uniqueUserCount ?? 0),
    0
  );
  try {
    return await claimAndCollapse(group, dupeSumUsers);
  } catch (error) {
    if (error instanceof PartialClaim) return 0;
    throw error;
  }
};

const claimAndCollapse = (
  group: DupeGroup,
  dupeSumUsers: number
): Promise<number> =>
  prisma.$transaction(async (tx) => {
    const claimed = await tx.recommendation.updateMany({
      where: {
        id: { in: group.dupes.map((d) => d.id) },
        status: RecommendationStatus.PENDING,
      },
      data: {
        status: RecommendationStatus.DISMISSED,
        resolvedAt: new Date(),
      },
    });
    if (claimed.count === 0) return 0;
    if (claimed.count !== group.dupes.length)
      throw new PartialClaim(group.keepId);

    if (dupeSumUsers > 0) {
      // Attribute the merged participating-user counts to the kept row so
      // /context shows the true author cardinality post-dedup.
      await tx.recommendation.update({
        where: { id: group.keepId },
        data: { uniqueUserCount: { increment: dupeSumUsers } },
      });
    }
    return claimed.count;
  });

export async function runRecommendationDedupJob(): Promise<RecommendationDedupSummary> {
  const start = Date.now();
  logger.info('[RecommendationDedup] starting sweep', {
    limit: DEDUP_LIMIT_PER_RUN,
  });

  const groups = await findDuplicateGroups(DEDUP_LIMIT_PER_RUN);

  let duplicatesDismissed = 0;
  let groupsCollapsed = 0;
  for (const group of groups) {
    try {
      const dismissed = await collapseGroup(group);
      duplicatesDismissed += dismissed;
      // Counted from the CLAIM, not from `groups.length`: a group another
      // instance collapsed first returns 0, and reporting it as collapsed here
      // would hide the one signal that says the guard is doing anything.
      if (dismissed > 0) groupsCollapsed++;
    } catch (error) {
      logger.warn(
        '[RecommendationDedup] collapse failed; next run will retry',
        {
          workspaceId: group.workspaceId,
          type: group.type,
          keepId: group.keepId,
          error: error instanceof Error ? error.message : 'unknown',
        }
      );
    }
  }

  const summary: RecommendationDedupSummary = {
    groupsCollapsed,
    duplicatesDismissed,
    durationMs: Date.now() - start,
  };

  logger.info('[RecommendationDedup] sweep complete', summary);
  return summary;
}
