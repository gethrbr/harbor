import type { PrismaClient } from '@prisma/client';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import { storableLine } from '@/lib/utils/storable-line';

import {
  incumbentAtomKey,
  incumbentRefKey,
  readActiveIncumbents,
  readIncumbentByRecommendation,
} from './conflict-incumbent';
import { AGENT_CLAIM_FILING, fileDisputedPair } from './disputed-pair.service';

/**
 * A refused revoke files a dispute.
 *
 * When `harbor_revoke_learning` targets a rule a reviewer approved, or one this
 * session may not retire, and the agent passes the correction as `reason`, the
 * rule gets the pair an agent's `wrong:` flag files: a proposal with the
 * correction, paired with the live rule and held for its owner. Recall marks the
 * rule as flagged from the next prompt on, and /review lists the pair.
 *
 * Mark only, never retire: an owner decides. Filed as an AGENT claim, not a
 * person's, since nothing attests that a person said it.
 */
export const REVOKE_DISPUTE_CAPTURED_BY = 'revoke-dispute';

/** A correction is one rule's worth of text, the record tool's own aim. */
export const MAX_REVOKE_DISPUTE_CHARS = 500;

/**
 * The correction as it may be stored and shown on /review: one line, no
 * credentials, no email addresses, capped. Empty when nothing is left.
 */
export function storableDisputeClaim(reason: string): string {
  return storableLine(reason, MAX_REVOKE_DISPUTE_CHARS);
}

interface RevokeDisputed {
  success: true;
  ok: true;
  disputed: true;
  /** The rule was disputed already; nothing new was filed. */
  alreadyDisputed?: true;
  /** The proposal carrying the correction, when one was filed. */
  challengerRecommendationId?: string;
  incumbentAtomId: string;
}

interface DisputeInsteadOfRevokeInput {
  workspaceId: string;
  userId: string;
  sessionId: string;
  /** The proposal the caller's staged learning was promoted to. */
  recommendationId: string;
  /** Already passed through `storableDisputeClaim`. */
  claim: string;
}

/**
 * The live rule or fact a proposal became, as its atom id, when it is in a
 * Space the caller reads.
 *
 * In a live sim, an agent's `wrong:` flag names only what its session was
 * served, but a revoke names a capture, and Bob, removed from Payments, had
 * his take-back of a Payments rule refused and then flagged it wrong to every
 * agent there. The read is the arms `/knowledge` lists by.
 */
async function liveAtomFor(
  prisma: PrismaClient,
  workspaceId: string,
  recommendationId: string,
  userId: string
): Promise<string | null> {
  const ref = await readIncumbentByRecommendation(
    prisma,
    workspaceId,
    recommendationId
  );
  if (!ref) return null;
  const readable = await readActiveIncumbents(prisma, {
    workspaceId,
    refs: [ref],
    readableSpaceIds: await visibleSpaceIds(userId, workspaceId),
  });
  return readable.has(incumbentRefKey(ref)) ? incumbentAtomKey(ref) : null;
}

/**
 * Dispute the rule a refused revoke named, or `null` when there is nothing to
 * dispute (the proposal is not live, or the pair could not be filed), in
 * which case the caller answers with the refusal it would have given. Never
 * throws.
 */
export async function disputeInsteadOfRevoke(
  prisma: PrismaClient,
  input: DisputeInsteadOfRevokeInput
): Promise<RevokeDisputed | null> {
  let outcome = 'no_live_rule';
  try {
    const atomId = await liveAtomFor(
      prisma,
      input.workspaceId,
      input.recommendationId,
      input.userId
    );
    if (!atomId) return null;
    const filed = await fileDisputedPair(prisma, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      sessionId: input.sessionId,
      atomId,
      claim: input.claim,
      // An agent's claim, filed as the `wrong:` flag is (see the header).
      ...AGENT_CLAIM_FILING,
      capturedBy: REVOKE_DISPUTE_CAPTURED_BY,
    });
    outcome = filed.outcome;
    if (filed.outcome === 'filed') {
      return {
        success: true,
        ok: true,
        disputed: true,
        incumbentAtomId: atomId,
        ...(filed.challengerId
          ? { challengerRecommendationId: filed.challengerId }
          : {}),
      };
    }
    if (
      filed.outcome === 'already_disputed' ||
      filed.outcome === 'already_filed'
    ) {
      return {
        success: true,
        ok: true,
        disputed: true,
        alreadyDisputed: true,
        incumbentAtomId: atomId,
      };
    }
    return null;
  } catch (error) {
    outcome = 'error';
    logger.warn('[revoke-dispute] pair not filed; the refusal stands', {
      workspaceId: input.workspaceId,
      recommendationId: input.recommendationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    counter('kg.revoke.dispute', { outcome });
  }
}
