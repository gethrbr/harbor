import { RecommendationStatus } from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import { AppError } from '@/middleware/error-handler';

/** The fields of a Convention, Fact or Skill this guard reads. */
interface ReviewableRow {
  status: string;
  recommendationId: string | null;
}

/**
 * Refuse a PATCH that would make a draft live while
 * its proposal is still waiting in the review queue.
 *
 * The edit routes accept any `status`, and approval is the only road that runs
 * the contradiction check, the outbox write and the audit row for a proposal.
 * A DRAFT linked to a PENDING proposal set ACTIVE by PATCH skipped all of that
 * and left the card PENDING beside a live rule. Approval itself goes through
 * the services directly, never through this guard.
 */
export async function assertStatusPatchSkipsNoReview(
  existing: ReviewableRow,
  requestedStatus: unknown
): Promise<void> {
  if (requestedStatus !== 'ACTIVE') return;
  if (existing.status !== 'DRAFT' || !existing.recommendationId) return;

  const proposal = await prisma.recommendation.findUnique({
    where: { id: existing.recommendationId },
    select: { status: true },
  });
  if (proposal?.status !== RecommendationStatus.PENDING) return;

  throw new AppError(
    'This draft is still waiting in the review queue. Approve it there so it is checked against the rules already live.',
    409
  );
}
