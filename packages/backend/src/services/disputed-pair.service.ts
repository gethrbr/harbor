import {
  ConflictDetector,
  ConflictEntityType,
  ConflictLabel,
  ConflictResolution,
  RecommendationConfidence,
  RecommendationSourceType,
  RecommendationStatus,
  RecommendationType,
  type PrismaClient,
} from '@prisma/client';

import {
  incumbentRefFromAtomKey,
  readActiveIncumbent,
  type ConflictIncumbent,
} from './conflict-incumbent';
import { serviceRegistry } from './service-registry';

/**
 * One claim that a live rule or fact is wrong, filed
 * the way a person's in Ask is: a proposal carrying the claim, paired with
 * the incumbent as a CONTRADICTS conflict held for an owner (ROUTED). Until an
 * owner keeps one side, recall serves the incumbent marked disputed with the
 * claim quoted, and /review lists the pair.
 *
 * Mark only, never retire. Nothing is archived here.
 *
 * Two doors use it: an agent's `wrong:` flag at Stop (4a) and a revoke the
 * caller may not carry out (3f). Both carry an agent's own words, so both file
 * as {@link AGENT_CLAIM_FILING}; a person's dispute is the in Ask.
 */
export type DisputedPairOutcome =
  | 'filed'
  | 'no_reason'
  | 'not_a_rule'
  | 'no_row'
  | 'already_disputed'
  | 'already_filed'
  | 'suppressed'
  | 'raced';

interface DisputedPairInput {
  workspaceId: string;
  userId: string | null;
  /** The session the claim came from; with `capturedBy`, the dedupe key. */
  sessionId: string;
  /** The incumbent, as `ka_conv_<id>` or `ka_tmem_<id>`. */
  atomId: string;
  /** What is wrong or true instead: the proposal's body, quoted by recall. */
  claim: string;
  detector: typeof ConflictDetector.AGENT | typeof ConflictDetector.HUMAN;
  capturedBy: string;
  confidence: RecommendationConfidence;
  /** Tell the incumbent's owner now; false leaves it to /review. */
  notify: boolean;
  /**
   * Where the claim was made, kept on the conflict's basis beside its origin
   * and session: a PR comment's link and its writer's GitHub login.
   * Never provenance: a `pr` there ranks the claim
   * as a merged PR's, and the card would suggest keeping it.
   */
  basisExtra?: Record<string, string>;
}

/**
 * How an agent's own claim is filed, whichever door it came through (4a's
 * `wrong:` flag, 3f's `reason` on a refused revoke): the AGENT detector, so
 * recall and /review say an agent flagged the rule rather than that a person
 * disputed it (nothing attests the words came from a person, unlike
 * `statedBy` on a capture); low confidence; and no notice, since one per agent
 * line would bury the owner. /review lists them.
 */
export const AGENT_CLAIM_FILING = {
  detector: ConflictDetector.AGENT,
  confidence: RecommendationConfidence.LOW,
  notify: false,
} as const satisfies Pick<
  DisputedPairInput,
  'detector' | 'confidence' | 'notify'
>;

/**
 * The atom as a live row that can be a conflict's incumbent. Rules and facts
 * only; a doc or a skill is not a claim an owner can replace. The two-table
 * bridge is `conflict-incumbent.ts`'s, not a second copy here.
 */
async function resolveIncumbent(
  prisma: PrismaClient,
  workspaceId: string,
  atomId: string
): Promise<ConflictIncumbent | 'not_a_rule' | 'no_row'> {
  const ref = incumbentRefFromAtomKey(atomId);
  if (!ref) return 'not_a_rule';
  const live = await readActiveIncumbent(prisma, workspaceId, ref);
  return live ?? 'no_row';
}

/**
 * File the pair, or say why not. Idempotent per (session, incumbent, door):
 * a Stop report is cumulative and a revoke can be retried, and
 * `createProposal` counts each duplicate as one more person agreeing.
 */
export async function fileDisputedPair(
  prisma: PrismaClient,
  input: DisputedPairInput
): Promise<{
  outcome: DisputedPairOutcome;
  challengerId?: string;
  conflictId?: string;
}> {
  const { workspaceId, userId, sessionId, atomId, claim } = input;
  // The claim is what an owner judges, and what keep-new would make a rule.
  if (!claim) return { outcome: 'no_reason' };

  const incumbent = await resolveIncumbent(prisma, workspaceId, atomId);
  if (typeof incumbent === 'string') return { outcome: incumbent };

  // Already disputed: the line says so, and a second card for the same fact
  // would only split the owner's decision in two. Exactly what recall marks
  // (`readOpenDisputes`): an open CONTRADICTS pair. A neighbour hold (REFINES,
  // DUPLICATE) disputes nothing and must not close this door, or the rule
  // would serve unmarked while every new claim against it is turned away.
  const open = await prisma.atomConflict.findFirst({
    where: {
      workspaceId,
      incumbentId: incumbent.id,
      entityType: incumbent.entityType,
      label: ConflictLabel.CONTRADICTS,
      resolution: {
        in: [ConflictResolution.ROUTED, ConflictResolution.PENDING],
      },
    },
    select: { id: true },
  });
  if (open) return { outcome: 'already_disputed' };

  const filed = await prisma.recommendation.findFirst({
    where: {
      workspaceId,
      capturedBy: input.capturedBy,
      sourceId: sessionId,
      relatedAtomIds: { has: atomId },
    },
    select: { id: true },
  });
  if (filed) return { outcome: 'already_filed' };

  const type =
    incumbent.entityType === ConflictEntityType.FACT
      ? RecommendationType.FACT
      : RecommendationType.CONVENTION;
  const recommendations = serviceRegistry.getRecommendationService();
  const created = await recommendations.createProposal({
    type,
    body: claim,
    category: incumbent.category,
    workspaceId,
    // A session turn, the same door Ask's correction files through.
    sourceType: RecommendationSourceType.CHAT,
    sourceId: sessionId,
    confidence: input.confidence,
    capturedBy: input.capturedBy,
    ...(userId ? { originatorId: userId } : {}),
    // The incumbent's own reach, so keep-new cannot widen a space rule.
    ...(incumbent.scopeLevel ? { scopeLevel: incumbent.scopeLevel } : {}),
    ...(incumbent.spaceId ? { spaceId: incumbent.spaceId } : {}),
    relatedAtomIds: [atomId],
  });

  // `createProposal` returns null on a collapse into an identical PENDING
  // row, or when the body was suppressed; re-read for the first.
  let challengerId = created?.id ?? null;
  if (!challengerId) {
    const collapsed = await prisma.recommendation.findFirst({
      where: {
        workspaceId,
        type,
        body: claim,
        status: RecommendationStatus.PENDING,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    if (!collapsed) return { outcome: 'suppressed' };
    challengerId = collapsed.id;
  }

  const pair = await recommendations.recordAutoContradiction({
    workspaceId,
    challengerRecommendationId: challengerId,
    incumbentAtomId: incumbent.id,
    incumbentEntityType: incumbent.entityType,
    detector: input.detector,
    notify: input.notify,
    basisExtra: { ...input.basisExtra, origin: input.capturedBy, sessionId },
  });
  return pair
    ? { outcome: 'filed', challengerId, conflictId: pair.conflictId }
    : { outcome: 'raced' };
}
