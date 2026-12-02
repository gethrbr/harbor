// The queue itself: listing, proposing, lookups by body, holds and dismissals.

import {
  type AtomDomainClass,
  ConflictDecider,
  ConflictResolution,
  ContextAction,
  ContextEntityType,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  Prisma,
  RecommendationConfidence,
  RecommendationSourceType,
  RecommendationStatus,
  RecommendationType,
} from '@prisma/client';
import type { Convention } from '@prisma/client';

import { attachAuthorIdentities } from '@/lib/kg/author-identity';
import { type HoldReason } from '@/lib/kg/capture-policy';
import { RETIRED_RECOMMENDATION_TYPES } from '@/lib/retired-recommendation-types';
import type { AtomProvenance } from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';
import {
  lexicalCandidate,
  normalize,
  similarityAtLeast,
  withoutSharedTopic,
} from '@/lib/utils/string-similarity';
import { AppError } from '@/middleware/error-handler';

import { serviceRegistry } from '../service-registry';
import { SIMILARITY_THRESHOLD } from './helpers';
import { computeBodyHash } from './scope';
import { readableProposalArms, RECOMMENDATION_INCLUDE } from './types';
import type {
  RecommendationWithRelations,
  RecommendationWithAuthor,
  RecommendationFilters,
} from './types';
import type { RecommendationService } from '../recommendation.service';

export async function list(
  this: RecommendationService,
  workspaceId: string,
  filters?: RecommendationFilters
): Promise<RecommendationWithAuthor[]> {
  const where: Prisma.RecommendationWhereInput = {
    workspaceId,
    ...(filters?.status && { status: filters.status }),
    type: filters?.type ?? { notIn: RETIRED_RECOMMENDATION_TYPES },
    // Space isolation on the review queue. Before this, every
    // person read every proposal BODY in the workspace, including captures
    // made inside Spaces they are not in.
    ...(filters?.readableSpaceIds !== undefined && {
      OR: readableProposalArms(filters.readableSpaceIds),
    }),
  };

  const rows = await this.prisma.recommendation.findMany({
    where,
    include: RECOMMENDATION_INCLUDE,
    orderBy: { createdAt: 'desc' },
  });
  // One extra query for the whole page, and none at all for a page with no
  // connector rows on it.
  return attachAuthorIdentities(this.prisma, workspaceId, rows);
}

export async function getById(
  this: RecommendationService,
  id: string,
  workspaceId: string
): Promise<RecommendationWithAuthor> {
  const recommendation = await this.prisma.recommendation.findFirst({
    where: { id, workspaceId },
    include: RECOMMENDATION_INCLUDE,
  });

  if (!recommendation) {
    throw new AppError('Recommendation not found', 404);
  }

  const [withAuthor] = await attachAuthorIdentities(this.prisma, workspaceId, [
    recommendation,
  ]);
  return withAuthor;
}

export async function createProposal(
  this: RecommendationService,
  input: {
    type: RecommendationType;
    body: string;
    category?: ConventionCategory;
    /**
     * Which function the rule serves, as stated at capture. Distinct
     * from `category`, which is an ENGINEERING taxonomy whose `OTHER` value is
     * what every writer emits when nothing was chosen. Absent stays absent.
     */
    domain?: AtomDomainClass;
    /**
     * The repo this rule's file references are relative to, normalized.
     * Absent stays absent: NULL is *nobody established the origin*, never *not
     * this repo*.
     */
    originRepoUrl?: string;
    workspaceId: string;
    conventionId?: string;
    factId?: string;
    storeKey?: string;
    sourceType?: RecommendationSourceType;
    sourceId?: string;
    sourceUrl?: string;
    confidence?: RecommendationConfidence;
    relatedAtomIds?: string[];
    capturedBy?: string;
    // Who recorded the capture, carried from the source chunk's `userId` for
    // attribution. Never narrows who can see the row.
    originatorId?: string;
    // SuggestedScope carried from the chunk's
    // pendingScope so /context Approve can honor the user's chip pick.
    scopeLevel?: ContextScopeLevel;
    spaceId?: string;
    // Source provenance/citation for
    // connector-distilled rows; copied onto the KG atom at approve-time.
    provenance?: AtomProvenance;
    // Optional content-expiry
    // horizon; copied onto the Convention/Fact row + atom at approve-time.
    expiresAt?: Date | null;
    /**
     * Why this proposal waits, when the writer already
     * knows. Writers that decide after the row exists (a connector's gate)
     * set it with {@link setHoldReason}.
     */
    holdReason?: HoldReason;
  }
): Promise<RecommendationWithRelations | null> {
  const bodyHash = computeBodyHash(input.body);

  // `originatorId` is an optional FK (`onDelete: SetNull`), but a caller can
  // pass a user id with no row in this database (a token minted elsewhere, or
  // a deleted user). Passing it through would fail the FK on create and lose
  // the capture, so an unresolvable originator degrades to null.
  let originatorId = input.originatorId;
  if (originatorId) {
    const originatorExists = await this.prisma.user.findUnique({
      where: { id: originatorId },
      select: { id: true },
    });
    if (!originatorExists) {
      logger.warn(
        '[recommendation] originatorId has no User row: dropping to null',
        {
          workspaceId: input.workspaceId,
          originatorId,
          type: input.type,
        }
      );
      originatorId = undefined;
    }
  }

  const suppressed = await this.prisma.recommendation.findFirst({
    where: {
      workspaceId: input.workspaceId,
      bodyHash,
      suppressedAt: { not: null },
    },
    select: { id: true },
  });
  if (suppressed) {
    logger.info('Recommendation proposal suppressed by body-hash', {
      workspaceId: input.workspaceId,
      suppressedId: suppressed.id,
      type: input.type,
    });
    return null;
  }

  // Dedup backstop: collapse an identical PENDING proposal at creation time
  // instead of waiting for the nightly dedup sweep. Same rule as
  // `recommendation-dedup.job.ts`: the earliest PENDING row for this
  // (workspace, type, bodyHash) wins and a repeat capture reinforces its
  // uniqueUserCount. Concurrent inserts still fall to the nightly sweep.
  const activeDuplicate = await this.prisma.recommendation.findFirst({
    where: {
      workspaceId: input.workspaceId,
      type: input.type,
      bodyHash,
      status: RecommendationStatus.PENDING,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  if (activeDuplicate) {
    await this.prisma.recommendation.update({
      where: { id: activeDuplicate.id },
      data: { uniqueUserCount: { increment: 1 } },
    });
    logger.info('Recommendation proposal reinforced (duplicate collapsed)', {
      recommendationId: activeDuplicate.id,
      type: input.type,
      workspaceId: input.workspaceId,
      sourceType: input.sourceType ?? 'MANUAL',
    });
    return null;
  }

  const recommendation = await this.prisma.recommendation.create({
    data: {
      type: input.type,
      body: input.body,
      category: input.category,
      domain: input.domain, // undefined, so NULL, so `unknown`, never a guess.
      originRepoUrl: input.originRepoUrl, // Same contract as `domain`.
      status: RecommendationStatus.PENDING,
      uniqueUserCount: 1,
      storeKey: input.storeKey,
      workspaceId: input.workspaceId,
      sourceType: input.sourceType ?? RecommendationSourceType.MANUAL,
      sourceId: input.sourceId,
      sourceUrl: input.sourceUrl,
      confidence: input.confidence ?? RecommendationConfidence.MEDIUM,
      relatedAtomIds: input.relatedAtomIds ?? [],
      bodyHash,
      capturedBy: input.capturedBy ?? 'unknown',
      originatorId,
      holdReason: input.holdReason,
      scopeLevel: input.scopeLevel,
      spaceId: input.spaceId,
      provenance: input.provenance
        ? (input.provenance as unknown as Prisma.InputJsonValue)
        : undefined,
      expiresAt: input.expiresAt ?? undefined,
    },
    include: RECOMMENDATION_INCLUDE,
  });

  if (input.conventionId) {
    await this.prisma.convention.update({
      where: { id: input.conventionId },
      data: { recommendationId: recommendation.id },
    });
  }
  if (input.factId) {
    await this.prisma.fact.update({
      where: { id: input.factId },
      data: { recommendationId: recommendation.id },
    });
  }

  logger.info('Recommendation proposal created', {
    recommendationId: recommendation.id,
    type: input.type,
    workspaceId: input.workspaceId,
    sourceType: input.sourceType ?? 'MANUAL',
  });

  return recommendation;
}

/**
 * Read-only contradiction pre-check: the ACTIVE, same-category conventions
 * whose body is Levenshtein-similar (>= SIMILARITY_THRESHOLD) to `body`. This
 * is the signal `approveConvention` archives on the human path; the
 * auto-insert path uses it as a pure router, since a non-empty result forces
 * manual review (`shouldAutoPromote`) and the auto path never archives.
 *
 * A null `category` is resolved to `OTHER`, the bucket an uncategorised
 * capture is stored under (`applyApprovedConventionTx`); checking the null
 * bucket would return [] and miss near-duplicates of existing OTHER rules.
 */
export async function findContradictingActiveConventions(
  this: RecommendationService,
  args: {
    workspaceId: string;
    category: ConventionCategory | null;
    body: string;
    /**
     * Skip ACTIVE conventions already linked to this recommendation, so a rec
     * re-approval never records a spurious self-supersession against its own prior
     * sibling. `null`/missing recommendationId rows (hand-authored) always pass.
     */
    excludeRecommendationId?: string;
  }
): Promise<Convention[]> {
  const category = args.category ?? ConventionCategory.OTHER;
  const activeInCategory = await this.prisma.convention.findMany({
    where: {
      workspaceId: args.workspaceId,
      category,
      status: ConventionStatus.ACTIVE,
    },
  });
  // Built ONCE for the challenger; each pool person's counts are built once as
  // it is scored. Same shape as `ContradictionService.scoreLexicalCandidates`.
  const challenger = lexicalCandidate(normalize(args.body));
  return activeInCategory.filter((c) => {
    // Only exclude when an id was actually passed - a bare `!==` would drop rows
    // whose recommendationId is undefined (never in prod, but partial test rows)
    // when excludeRecommendationId is also undefined.
    if (
      args.excludeRecommendationId &&
      c.recommendationId === args.excludeRecommendationId
    ) {
      return false;
    }
    // `similarityAtLeast` returns `null` iff the pair provably sits below the
    // floor, so `!== null` is the same predicate as
    // `levenshteinSimilarity(...) >= SIMILARITY_THRESHOLD` at lower cost. This
    // runs on every approve over every ACTIVE convention in the category, and
    // the exact function allocates `m + 1` arrays per comparison.
    // Two rules under one heading are compared on what each says, not on it.
    const [mine, theirs] = withoutSharedTopic(args.body, c.body);
    return (
      similarityAtLeast(
        theirs === c.body ? challenger : lexicalCandidate(normalize(mine)),
        lexicalCandidate(normalize(theirs)),
        SIMILARITY_THRESHOLD
      ) !== null
    );
  });
}

/**
 * Recover the active PENDING proposal a `createProposal` call
 * COLLAPSED into (same workspace+type+bodyHash), distinguished from a body-hash
 * SUPPRESSION (a dismissed rule). `createProposal` returns null for BOTH; the
 * emergence auto-promote path uses this to proceed against the surviving rec so a
 * corroboration that collapses into an existing PENDING rec still auto-inserts
 * instead of being silently dropped. Mirrors `createProposal`'s precedence: a
 * suppression wins over a pending duplicate (returns null → the caller bails).
 */
export async function findActivePendingProposalByBody(
  this: RecommendationService,
  args: {
    workspaceId: string;
    type: RecommendationType;
    body: string;
  }
): Promise<{ id: string } | null> {
  const bodyHash = computeBodyHash(args.body);
  const suppressed = await this.prisma.recommendation.findFirst({
    where: {
      workspaceId: args.workspaceId,
      bodyHash,
      suppressedAt: { not: null },
    },
    select: { id: true },
  });
  if (suppressed) return null;
  return this.prisma.recommendation.findFirst({
    where: {
      workspaceId: args.workspaceId,
      type: args.type,
      bodyHash,
      status: RecommendationStatus.PENDING,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
}

/**
 * The decision a reviewer already
 * made about this exact body, if any. The capture path asks before staging,
 * so a re-recorded dismissed learning never becomes a staged row the fan-out
 * would then brick (`createProposal` returns null for it, and a row whose
 * every target returned null is stamped `suggestedAt` with no rec). Same
 * hash and the same normalisation as the refusal inside `createProposal`;
 * `body` is the caller's content cut to the length the fan-out sends, or the
 * two hashes disagree on a long learning.
 */
export async function findSuppressedByBody(
  this: RecommendationService,
  args: {
    workspaceId: string;
    body: string;
  }
): Promise<{ id: string; suppressedAt: Date | null } | null> {
  return this.prisma.recommendation.findFirst({
    where: {
      workspaceId: args.workspaceId,
      bodyHash: computeBodyHash(args.body),
      suppressedAt: { not: null },
    },
    orderBy: { suppressedAt: 'desc' },
    select: { id: true, suppressedAt: true },
  });
}

/**
 * Say why a proposal that is still PENDING waits. For
 * the writers that decide after the row exists. Best-effort: the row is
 * held either way, and a lost reason costs a sentence, not the capture.
 */
export async function setHoldReason(
  this: RecommendationService,
  workspaceId: string,
  recommendationId: string,
  holdReason: HoldReason
): Promise<void> {
  try {
    await this.prisma.recommendation.updateMany({
      where: {
        id: recommendationId,
        workspaceId,
        status: RecommendationStatus.PENDING,
      },
      data: { holdReason },
    });
  } catch (err) {
    logger.warn('[recommendation] hold reason not recorded', {
      workspaceId,
      recommendationId,
      holdReason,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function dismiss(
  this: RecommendationService,
  id: string,
  workspaceId: string,
  resolvedById: string
): Promise<void> {
  const recommendation = await this.prisma.recommendation.findFirst({
    where: { id, workspaceId, status: RecommendationStatus.PENDING },
    include: { fact: true },
  });

  if (!recommendation) {
    throw new AppError('Recommendation not found or already resolved', 404);
  }

  // Bump contextVersion inside the dismiss tx for
  // FACT types (archiving the linked row is a context
  // mutation). CONVENTION-family dismiss only unlinks recommendationId
  // (no atom change), so no bump is strictly required there - but we
  // bump uniformly to keep the poll cadence predictable across
  // recommendation types.
  const contextVersion = serviceRegistry.getContextVersionService();
  // DISMISS event on the Recommendation row inside the
  // same tx. We attribute the DISMISS to the Recommendation itself
  // (not the linked entity that gets archived as a side-effect), so
  // the History tab on a Convention/Fact drawer doesn't
  // double-report (the drawer queries by its own entityType+entityId).
  const contextEvent = serviceRegistry.getContextEventService();
  await this.prisma.$transaction(async (tx) => {
    // PENDING -> DISMISSED first, conditionally. The PENDING read above is
    // outside this tx, so an Approve could land in between; an unguarded
    // dismiss would archive the memory the approval had just made
    // ACTIVE, and close a conflict the approval had already decided.
    const claimed = await tx.recommendation.updateMany({
      where: { id, workspaceId, status: RecommendationStatus.PENDING },
      data: { status: RecommendationStatus.DISMISSED },
    });
    if (claimed.count === 0) {
      throw new AppError('Recommendation not found or already resolved', 404);
    }
    // A proposal held against a live rule is the challenger of an open ROUTED
    // conflict, and dismissing it is "keep the rule we have". Close the
    // conflict, or it stays ROUTED and getting-started keeps counting it.
    const closed = await tx.atomConflict.updateMany({
      where: {
        workspaceId,
        challengerRecommendationId: id,
        resolution: ConflictResolution.ROUTED,
        resolvedAt: null,
      },
      data: {
        resolution: ConflictResolution.KEEP_INCUMBENT,
        decidedBy: ConflictDecider.OWNER,
        resolvedById,
        resolvedAt: new Date(),
      },
    });
    await tx.recommendation.update({
      where: { id },
      data: {
        status: RecommendationStatus.DISMISSED,
        resolvedById,
        resolvedAt: new Date(),
        // A dismiss is a decision about this body, and `createProposal` refuses
        // a suppressed hash, so a dismissed learning is not re-proposed.
        // `bodyHash` is backfilled with the same normalisation `createProposal`
        // hashes with. The nightly dedup sweep does not set this: it dismisses
        // duplicates of a row that stays PENDING.
        suppressedAt: new Date(),
        bodyHash:
          recommendation.bodyHash ?? computeBodyHash(recommendation.body),
      },
    });
    switch (recommendation.type) {
      case RecommendationType.CONVENTION:
      case RecommendationType.PATTERN:
      case RecommendationType.GOTCHA:
        await tx.convention.updateMany({
          where: { recommendationId: id },
          data: { recommendationId: null },
        });
        break;
      case RecommendationType.FACT:
        if (recommendation.fact) {
          await tx.fact.update({
            where: { id: recommendation.fact.id },
            data: { status: ConventionStatus.ARCHIVED },
          });
        }
        break;
    }
    await contextVersion.bump(workspaceId, tx);
    await contextEvent.append(
      {
        workspaceId,
        actorId: resolvedById,
        entityType: ContextEntityType.RECOMMENDATION,
        entityId: id,
        action: ContextAction.DISMISS,
        before: {
          status: RecommendationStatus.PENDING,
          type: recommendation.type,
        },
        after: {
          status: RecommendationStatus.DISMISSED,
          type: recommendation.type,
        },
      },
      tx
    );
    return closed.count;
  });
}

export async function getPendingCount(
  this: RecommendationService,
  workspaceId: string
): Promise<number> {
  return this.prisma.recommendation.count({
    where: {
      workspaceId,
      status: RecommendationStatus.PENDING,
      type: { notIn: RETIRED_RECOMMENDATION_TYPES },
    },
  });
}
