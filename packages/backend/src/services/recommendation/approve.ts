// Approval: a person's or the auto-promote path's, for rules and `Fact` rows.

import {
  ConflictLabel,
  ConflictResolution,
  ContextAction,
  ContextEntityType,
  ContextOutboxKind,
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  LearningKind,
  Prisma,
  RecommendationStatus,
  RecommendationType,
  FactType,
} from '@prisma/client';
import type { Convention, Recommendation } from '@prisma/client';

import { resolveAuthorIdentityId } from '@/lib/kg/author-identity';
import { STORED_SHARED_SCOPE } from '@/lib/kg/stored-values';
import logger from '@/lib/utils/logger';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';
import { AppError } from '@/middleware/error-handler';

import {
  incumbentRefKey,
  isIncumbentEntityType,
  readActiveIncumbents,
  type IncumbentRef,
} from '../conflict-incumbent';
import { trimBodyForAudit } from '../context-event.service';
import { serviceRegistry } from '../service-registry';
import { RecommendationAlreadyResolvedError } from './helpers';
import { resolveApprovalScope, assertScopeCoherence } from './scope';
import type { ResolvedScope } from './scope';
import { factUpsertPayload } from './types';
import type { LiveWinner, ApproveEdits, ApproveResult } from './types';
import type { RecommendationService } from '../recommendation.service';

export async function approve(
  this: RecommendationService,
  id: string,
  workspaceId: string,
  resolvedById: string,
  edits?: ApproveEdits
): Promise<ApproveResult> {
  const recommendation = await this.prisma.recommendation.findFirst({
    where: { id, workspaceId, status: RecommendationStatus.PENDING },
    include: {
      fact: true,
      corrections: { take: 1, orderBy: { createdAt: 'desc' } },
    },
  });

  if (!recommendation) {
    throw new AppError('Recommendation not found or already resolved', 404);
  }

  // A challenger's Approve must retire what it contradicts, so a proposal that
  // challenges an open ROUTED conflict is approved through that conflict
  // rather than minted as a plain row (which would leave the old rule serving).
  // Only a CONTRADICTS pair retires the other rule; a DUPLICATE / REFINES
  // neighbour resolves as KEEP_BOTH, and retiring it is an explicit choice.
  const openConflict = await this.conflictToSettleOnApprove(
    workspaceId,
    recommendation.id,
    resolvedById
  );
  if (openConflict) {
    // An amended body must survive the hop: the plain path mints from
    // `edits.body`, the conflict path mints from the challenger row, so the
    // edit is written to the row it will be minted from. Safe - the row is
    // PENDING, and this is the same "approved as amended" semantics.
    if (edits?.body && edits.body !== recommendation.body) {
      await this.prisma.recommendation.update({
        where: { id: recommendation.id },
        data: { body: edits.body },
      });
    }
    const resolved = await this.resolveRoutedConflict({
      conflictId: openConflict.id,
      workspaceId,
      resolvedById,
      action:
        openConflict.label === ConflictLabel.CONTRADICTS
          ? 'KEEP_CHALLENGER'
          : 'KEEP_BOTH',
    });
    return {
      recommendationId: recommendation.id,
      conventionId: resolved.conventionId,
      factId: resolved.factId,
    };
  }

  switch (recommendation.type) {
    case RecommendationType.CONVENTION:
    case RecommendationType.PATTERN:
    case RecommendationType.GOTCHA:
      // PATTERN/GOTCHA share the Convention activation path - they all become
      // Convention rows scoped to the person's chip pick.
      // The kind tag remains on the source Recommendation for queue UX.
      return this.approveConvention(recommendation, resolvedById, edits);
    case RecommendationType.FACT:
      return this.approveFact(recommendation, resolvedById, edits);
    default:
      throw new AppError(
        `Unknown recommendation type: ${recommendation.type}`,
        400
      );
  }
}

/**
 * The open conflict an Approve must settle, after closing the ones it cannot.
 *
 * A pair whose old rule already left the corpus (archived, retired by a
 * sweep, replaced in another pair) can stay ROUTED. `/review` hides its card,
 * but Approve would route through it and find no rule to retire. Such a pair
 * is closed as KEEP_CHALLENGER and the proposal takes the plain path. It sets
 * no `supersededAtomId` (nothing retired) and no `decidedBy: OWNER` (nobody
 * decided), so the rubber-stamp telemetry does not count it.
 */
export async function conflictToSettleOnApprove(
  this: RecommendationService,
  workspaceId: string,
  recommendationId: string,
  resolvedById: string
): Promise<{ id: string; label: ConflictLabel } | null> {
  const open = await this.prisma.atomConflict.findMany({
    where: {
      workspaceId,
      challengerRecommendationId: recommendationId,
      resolution: ConflictResolution.ROUTED,
      resolvedAt: null,
    },
    orderBy: { detectedAt: 'desc' },
    select: { id: true, label: true, entityType: true, incumbentId: true },
  });
  if (open.length === 0) return null;

  const refOf = (c: (typeof open)[number]): IncumbentRef | null =>
    isIncumbentEntityType(c.entityType)
      ? { entityType: c.entityType, id: c.incumbentId }
      : null;
  const live = await readActiveIncumbents(this.prisma, {
    workspaceId,
    refs: open.flatMap((c) => refOf(c) ?? []),
  });
  // Only a rule or a fact can be found gone.
  const isOrphan = (c: (typeof open)[number]): boolean => {
    const ref = refOf(c);
    return ref !== null && !live.has(incumbentRefKey(ref));
  };
  const orphans = open.filter(isOrphan);
  if (orphans.length > 0) {
    await this.prisma.atomConflict.updateMany({
      where: {
        id: { in: orphans.map((c) => c.id) },
        resolution: ConflictResolution.ROUTED,
        resolvedAt: null,
      },
      data: {
        resolution: ConflictResolution.KEEP_CHALLENGER,
        resolvedById,
        resolvedAt: new Date(),
      },
    });
    logger.info('Closed conflicts whose old rule had already gone', {
      recommendationId,
      conflictIds: orphans.map((c) => c.id),
    });
  }
  const settle = open.find((c) => !isOrphan(c));
  return settle ? { id: settle.id, label: settle.label } : null;
}

export async function approveConvention(
  this: RecommendationService,
  recommendation: Prisma.RecommendationGetPayload<{
    include: { fact: true; corrections: true };
  }>,
  resolvedById: string,
  edits?: ApproveEdits
): Promise<ApproveResult> {
  const finalBody = edits?.body ?? recommendation.body;

  // The ACTIVE, same-category rules this approval would
  // contradict (archived in-tx below). Extracted to a read-only pre-check so
  // the auto-insert path reuses the SAME signal as a pure Tier-C router
  // (a hit forces manual; it never lets the side-effect-free auto path archive).
  const contradicting = await this.findContradictingActiveConventions({
    workspaceId: recommendation.workspaceId,
    category: recommendation.category,
    body: finalBody,
    excludeRecommendationId: recommendation.id,
  });

  if (contradicting.length > 0) {
    logger.info(
      'Archiving contradicting conventions on recommendation approval',
      {
        recommendationId: recommendation.id,
        archivedIds: contradicting.map((c) => c.id),
      }
    );
  }

  // Scope precedence: someone with manage rights edit at Approve time wins; then the
  // recommendation's own scope (the user's chip pick); then a linked
  // Convention's auto-resolved scope. resolveApprovalScope makes the default
  // explicit and throws if PROJECT lacks its fk.
  const fallbackCorrection = recommendation.corrections?.[0];
  const resolvedScope = resolveApprovalScope(
    {
      scopeLevel: edits?.scopeLevel,
      spaceId: edits?.spaceId,
    },
    {
      scopeLevel: recommendation.scopeLevel,
      spaceId: recommendation.spaceId,
    },
    fallbackCorrection
      ? {
          scopeLevel: fallbackCorrection.scopeLevel,
          spaceId: fallbackCorrection.spaceId,
        }
      : {}
  );

  // Preserve the source kind so /context and the KG manifest can show
  // "Pattern"/"Gotcha"/"Preference" instead of folding everything into a
  // single "Convention" label. recommendation.type maps 1:1 onto
  // LearningKind for these four cases; any future RecommendationType
  // that lands on this branch falls back to CONVENTION so the row is
  // never created with a null kind.
  const kindFromType: LearningKind =
    recommendation.type === RecommendationType.PATTERN
      ? LearningKind.PATTERN
      : recommendation.type === RecommendationType.GOTCHA
        ? LearningKind.GOTCHA
        : LearningKind.CONVENTION;

  // The atom-write core runs in one transaction (archive prior drafts, mark
  // the Recommendation APPROVED, create the Convention, archive contradicting
  // actives, enqueue the KG upsert and revoke via the outbox, bump
  // contextVersion, append the APPROVE audit row). The auto-insert path shares it.
  let convention: Convention;
  try {
    convention = await this.prisma.$transaction((tx) =>
      this.applyApprovedConventionTx(tx, {
        recommendation,
        finalBody,
        kind: kindFromType,
        source: ConventionSource.CORRECTION,
        resolvedById,
        resolvedScope,
        autoApproved: false,
        // Human approval is a full commitment, never provisional.
        autoProvisional: false,
        contradicting,
      })
    );
  } catch (err) {
    // A concurrent Approve/auto-promote resolved this rec
    // between our out-of-tx PENDING read and the atomic claim. Surface the same
    // 404 as the pre-check so the queue UX is identical to a stale-row Approve.
    if (err instanceof RecommendationAlreadyResolvedError) {
      throw new AppError('Recommendation not found or already resolved', 404);
    }
    throw err;
  }

  // Post-tx assertion. Throws AppError(500) if a future
  // code path or migration lets a row land with null scopeLevel or with
  // an illegal scope+fk combination. The outbox row is already enqueued
  // by this point, so a replay after the bug is fixed is safe.
  assertScopeCoherence(convention, {
    entity: 'Convention',
    id: convention.id,
  });

  // REVIEW_CATCH producer: the `contradicting` actives archived above were
  // superseded by a human-approved newer rule, the honest negative signal.
  // This path enqueues CONVENTION_REVOKE in-tx rather than through
  // ConventionService.fireKgHook, so it emits its own catch (fire-and-forget,
  // flag-gated, errors swallowed inside recordReviewCatch).
  if (contradicting.length > 0) {
    const kg = serviceRegistry.getKnowledgeGraphService();
    for (const c of contradicting) {
      void kg.recordReviewCatch({
        workspaceId: c.workspaceId,
        atomId: `ka_conv_${c.id}`,
        spaceId: c.spaceId,
        reason: 'contradiction-archive',
        metadata: { supersededBy: convention.id },
      });
    }
  }

  // Supersession, incumbent direction: run the semantic detector against the
  // rules this approval may reverse and queue the pair for the owner (the
  // `contradicting` narrow above is lexical and same-category only).
  // Post-commit and fire-and-forget, so a detector failure cannot undo an
  // approval. The try/catch also wraps the `serviceRegistry.getX()` lookup,
  // which can throw synchronously where a bare `.catch()` would not.
  try {
    void serviceRegistry
      .getSupersessionService()
      .recordSupersessionCandidates({
        workspaceId: convention.workspaceId,
        challengerConventionId: convention.id,
        signalRef: recommendation.id,
      })
      .catch((error: unknown) => {
        logger.warn('[supersession] post-approve detection failed', {
          conventionId: convention.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  } catch (error) {
    logger.warn('[supersession] post-approve detection unavailable', {
      conventionId: convention.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { recommendationId: recommendation.id, conventionId: convention.id };
}

/**
 * Tier A: auto-insert a qualified learning without a per-item human Approve.
 * The caller stages the chunk and fans it out via `suggestSelected` first, so
 * `originatorId` and scope are set on the PENDING recommendation; this marks
 * it APPROVED, attributed to the capturing user, through the shared core.
 *
 * Best-effort: any throw leaves the recommendation PENDING (still captured,
 * awaiting review). Idempotent: a recommendation that is not PENDING returns
 * null. A contradiction routes to manual review upstream (`shouldAutoPromote`),
 * so the auto path carries none.
 */
export async function autoPromoteLearning(
  this: RecommendationService,
  params: {
    recommendationId: string;
    // Tenant self-check: a public method must not trust recommendationId
    // alone (every other read here filters workspaceId). Prevents a future caller
    // from cross-tenant promoting/attributing a rec that belongs to another workspace.
    workspaceId: string;
    capturingUserId: string;
    // Enter recall down-weighted and subject to the
    // provisional decay pass (earn permanence via reinforcement, or archive out).
    // Tier A (personal preference, blast radius 1) omits it → false, full weight.
    autoProvisional?: boolean;
  }
): Promise<{ conventionId: string } | null> {
  const recommendation = await this.prisma.recommendation.findFirst({
    where: { id: params.recommendationId, workspaceId: params.workspaceId },
  });
  if (
    !recommendation ||
    recommendation.status !== RecommendationStatus.PENDING
  ) {
    return null;
  }

  // A FACT recommendation must write a Fact atom, not a
  // Convention. Delegate to the same approve core the human path uses,
  // attributed to the capturing user, carrying `autoProvisional`. The PENDING
  // re-read upstream is the idempotency guard.
  if (recommendation.type === RecommendationType.FACT) {
    const full = await this.prisma.recommendation.findFirst({
      where: { id: params.recommendationId, workspaceId: params.workspaceId },
      include: { fact: true },
    });
    if (!full || full.status !== RecommendationStatus.PENDING) {
      return null;
    }
    try {
      const result = await this.approveFact(
        full,
        params.capturingUserId,
        undefined,
        { autoProvisional: params.autoProvisional ?? false }
      );
      return result.factId ? { conventionId: result.factId } : null;
    } catch (err) {
      if (err instanceof RecommendationAlreadyResolvedError) {
        return null;
      }
      throw err;
    }
  }

  // Personal preferences store as scopeLevel WORKSPACE (+ the scope:user tag
  // the core derives from originatorId); resolveApprovalScope makes the triple
  // explicit and coherent, honoring any pending scope the chunk carried.
  const resolvedScope = resolveApprovalScope({
    scopeLevel: recommendation.scopeLevel,
    spaceId: recommendation.spaceId,
  });

  const kindFromType: LearningKind =
    recommendation.type === RecommendationType.PATTERN
      ? LearningKind.PATTERN
      : recommendation.type === RecommendationType.GOTCHA
        ? LearningKind.GOTCHA
        : LearningKind.CONVENTION;

  let convention: Convention;
  try {
    convention = await this.prisma.$transaction(async (tx) => {
      const created = await this.applyApprovedConventionTx(tx, {
        recommendation,
        finalBody: recommendation.body,
        kind: kindFromType,
        // Same CORRECTION source + table mechanics as the human path; the
        // `autoApproved` marker (not the source) is what flags this as auto.
        source: ConventionSource.CORRECTION,
        resolvedById: params.capturingUserId,
        resolvedScope,
        autoApproved: true,
        // Tier A omits the flag → false (full weight, no graduation/decay); Tier B
        // (emergence-corroborated shared rule) passes true → provisional, so an
        // unproven auto rule earns permanence or decays out (the provisional decay).
        autoProvisional: params.autoProvisional ?? false,
        contradicting: [],
      });
      // Assert INSIDE the tx so an incoherent scope rolls back to
      // PENDING (honors the "any throw leaves the rec PENDING" contract) rather
      // than throwing AFTER commit, which would strand an APPROVED rec + live atom
      // while the caller reports pending.
      assertScopeCoherence(created, { entity: 'Convention', id: created.id });
      return created;
    });
  } catch (err) {
    // Another writer already promoted this rec between our
    // out-of-tx PENDING read and the atomic claim. Idempotent by contract:
    // return null (no second atom) instead of surfacing an error.
    if (err instanceof RecommendationAlreadyResolvedError) {
      return null;
    }
    throw err;
  }

  return { conventionId: convention.id };
}

/**
 * The shared atom-write core, run inside the caller's transaction: archives
 * prior drafts under the recommendation, marks it APPROVED, creates the ACTIVE
 * Convention, archives any `contradicting` actives, enqueues the KG upsert
 * (and a revoke per contradiction) through the outbox, bumps contextVersion
 * and appends the APPROVE audit row, all atomically.
 *
 * The human path passes its real `contradicting` array and `autoApproved:
 * false`; the auto path passes `contradicting: []` and `autoApproved: true`,
 * which makes the archive and revoke branches no-ops. An approved convention
 * reaches the whole workspace, or the spaces it names.
 */
export async function applyApprovedConventionTx(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  params: {
    recommendation: Pick<
      Recommendation,
      | 'id'
      | 'workspaceId'
      | 'category'
      | 'domain' // Carried onto the landed rule at approve.
      | 'originRepoUrl' // Likewise; the origin must survive review.
      | 'provenance'
      | 'expiresAt'
      | 'originatorId'
      // Challenger signals for the conflict adjudicator ladder.
      | 'confidence'
      | 'sourceType'
      | 'uniqueUserCount'
      | 'createdAt'
    >;
    finalBody: string;
    kind: LearningKind;
    source: ConventionSource;
    resolvedById: string;
    resolvedScope: ResolvedScope;
    autoApproved: boolean;
    // The atom lifecycle state (distinct from `autoApproved`,
    // the approval method). TRUE marks an unproven auto-inserted SHARED convention
    // (Tier B/C) that enters recall down-weighted and must graduate or be archived.
    // Both the human path and the Tier-A auto path pass FALSE (personal
    // preferences are never provisional); only Tier B/C passes TRUE.
    autoProvisional: boolean;
    // Incumbent signal fields (all already loaded by
    // `findContradictingActiveConventions`, which selects full rows) so the
    // adjudicator can rank incumbent vs challenger without an extra query.
    contradicting: Pick<
      Convention,
      | 'id'
      | 'workspaceId'
      | 'ownerId'
      | 'autoProvisional'
      | 'source'
      | 'createdAt'
      | 'recommendationId'
    >[];
  }
): Promise<Convention> {
  const {
    recommendation,
    finalBody,
    kind,
    source,
    resolvedById,
    resolvedScope,
    autoApproved,
    autoProvisional,
    contradicting,
  } = params;
  const outbox = serviceRegistry.getContextOutboxService();
  const contextVersion = serviceRegistry.getContextVersionService();
  const contextEvent = serviceRegistry.getContextEventService();

  // Claim the PENDING to APPROVED transition atomically, first. Both callers
  // read the rec as PENDING outside this tx, so two can race, and read-committed
  // isolation would let both mint an ACTIVE Convention. The conditional
  // `updateMany` lets one win; `count === 0` means we lost, so the whole tx
  // rolls back.
  const marked = await tx.recommendation.updateMany({
    where: {
      id: recommendation.id,
      status: RecommendationStatus.PENDING,
    },
    data: {
      status: RecommendationStatus.APPROVED,
      resolvedById,
      resolvedAt: new Date(),
    },
  });
  if (marked.count === 0) {
    throw new RecommendationAlreadyResolvedError(recommendation.id);
  }
  await tx.convention.updateMany({
    where: { recommendationId: recommendation.id },
    data: { status: ConventionStatus.ARCHIVED },
  });
  // Resolved INSIDE the tx and against the live table, see
  // `resolveAuthorIdentityId`. A rec can sit PENDING for weeks, and an
  // integration disconnected in the meantime takes its identities with it.
  const authorIdentityId = await resolveAuthorIdentityId(
    tx,
    recommendation.provenance
  );

  const created = await tx.convention.create({
    data: {
      body: finalBody,
      category: recommendation.category ?? 'OTHER',
      // The domain classification survives approve. `domain` is nullable, so
      // it needs no fallback like `category`'s `'OTHER'`.
      domain: recommendation.domain ?? null,
      // The origin lands on the rule that recall serves, which is the
      // row `subject-death` joins back to through the atom's `conventionId`.
      originRepoUrl: recommendation.originRepoUrl ?? null,
      kind,
      source,
      status: ConventionStatus.ACTIVE,
      workspaceId: recommendation.workspaceId,
      createdById: resolvedById,
      // `createdById` is who caused this row to exist (the approver, or the
      // capturing user on the auto path). `authorIdentityId` is whose knowledge
      // it is, which on a connector row may be someone with no Harbor account.
      authorIdentityId,
      // Owner defaults to the resolver (approver on the human path, the
      // capturing user on the auto path) so a row is never unowned.
      ownerId: resolvedById,
      recommendationId: recommendation.id,
      scopeLevel: resolvedScope.scopeLevel,
      spaceId: resolvedScope.spaceId,
      // This writer creates the row inside the approval tx rather than
      // through `ConventionService.create`, so it sets the target set itself.
      spaceIds: resolvedScope.spaceIds,
      expiresAt: recommendation.expiresAt ?? undefined,
      // Audit marker; false on the human path.
      autoApproved,
      // Lifecycle marker; false on the human path and the
      // Tier-A auto path (personal prefs never provisional). Only Tier B/C sets it.
      autoProvisional,
    },
  });
  if (contradicting.length > 0) {
    await tx.convention.updateMany({
      where: { id: { in: contradicting.map((c) => c.id) } },
      data: { status: ConventionStatus.ARCHIVED },
    });
    // Write a durable AtomConflict justification for each supersession,
    // in the SAME tx as the archive so the two never diverge.
    await this.recordContradictionConflicts(tx, {
      challenger: recommendation,
      challengerSource: source,
      created,
      contradicting,
    });
  }
  await outbox.enqueue(
    {
      workspaceId: created.workspaceId,
      kind: ContextOutboxKind.CONVENTION_UPSERT,
      payload: {
        conventionId: created.id,
        body: created.body,
        category: created.category,
        scopeLevel: created.scopeLevel,
        workspaceId: created.workspaceId,
        spaceId: created.spaceId,
        // The atom's `scope:project:` tags come from the set.
        spaceIds: created.spaceIds,
        kind: created.kind,
        // Connector provenance/citation.
        provenance: recommendation.provenance ?? undefined,
        // Carry the expiry horizon onto the atom for display; the
        // relational row is the sweep's truth.
        expiresAt: created.expiresAt
          ? created.expiresAt.toISOString()
          : undefined,
        // Mirror the lifecycle marker onto the atom so recall
        // down-weights it and the provisional-decay pass can find it. False for
        // human and Tier-A auto (only Tier B/C sets it); the row is the truth.
        autoProvisional: created.autoProvisional,
      },
    },
    tx
  );
  for (const c of contradicting) {
    await outbox.enqueue(
      {
        workspaceId: c.workspaceId,
        kind: ContextOutboxKind.CONVENTION_REVOKE,
        payload: {
          conventionId: c.id,
          workspaceId: c.workspaceId,
          // The ledger cause: an approved fact replacing the rules it contradicts is a
          // SUPERSESSION, and this is one of the two places the product
          // already performs one (the supersession lane widens the detector, it does not
          // invent the act).
          cause: 'supersession',
        },
      },
      tx
    );
  }
  await contextVersion.bump(created.workspaceId, tx);
  await contextEvent.append(
    {
      workspaceId: created.workspaceId,
      actorId: resolvedById,
      entityType: ContextEntityType.CONVENTION,
      entityId: created.id,
      action: ContextAction.APPROVE,
      after: {
        body: trimBodyForAudit(created.body),
        category: created.category,
        kind: created.kind,
        scopeLevel: created.scopeLevel,
        spaceId: created.spaceId,
        recommendationId: created.recommendationId,
      },
    },
    tx
  );
  return created;
}

/**
 * {@link applyApprovedConventionTx} for a memory: put a FACT proposal
 * live as a Fact in the caller's transaction, so the winner going live
 * and the loser's archive commit or roll back together. Claims the proposal
 * PENDING to APPROVED first (Guard B), flips its linked DRAFT (a connector's)
 * or mints the row from its sentence (an agent's), and queues the atom,
 * version bump and APPROVE event. A memory uploaded as a file (`storeKey`) is
 * refused: its chunk atoms need a download no transaction should wait on.
 */
export async function applyApprovedFactTx(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  params: {
    recommendation: Recommendation;
    /** The owner's merged wording, which replaces the memory's text. */
    mergedBody?: string;
    resolvedById: string;
    resolvedScope: ResolvedScope;
    /** TRUE when nobody approved it: it goes live on trial, unreviewed. */
    autoProvisional: boolean;
  }
): Promise<LiveWinner> {
  const { recommendation, resolvedById, resolvedScope, autoProvisional } =
    params;
  if (recommendation.storeKey) {
    throw new AppError(
      'A memory uploaded as a file cannot settle a conflict; approve it from Review',
      422
    );
  }
  const claimed = await tx.recommendation.updateMany({
    where: { id: recommendation.id, status: RecommendationStatus.PENDING },
    data: {
      status: RecommendationStatus.APPROVED,
      resolvedById,
      resolvedAt: new Date(),
    },
  });
  if (claimed.count === 0) {
    throw new RecommendationAlreadyResolvedError(recommendation.id);
  }

  const redact = (s: string): string => redactSecretsInString(s).text;
  const live = {
    status: ConventionStatus.ACTIVE,
    scopeLevel: resolvedScope.scopeLevel,
    spaceId: resolvedScope.spaceId,
    autoProvisional,
    // A person's keep-new is a review; a settle by policy is not.
    lastReviewedAt: autoProvisional ? null : new Date(),
    ...(params.mergedBody && {
      name: redact(params.mergedBody).slice(0, 100),
      description: redact(params.mergedBody).slice(0, 300),
      content: redact(params.mergedBody),
    }),
  };
  const linked = await tx.fact.findFirst({
    where: {
      recommendationId: recommendation.id,
      workspaceId: recommendation.workspaceId,
    },
    select: { id: true },
  });
  const memory = linked
    ? await tx.fact.update({ where: { id: linked.id }, data: live })
    : await tx.fact.create({
        data: {
          ...this.factFromSentence(
            recommendation,
            recommendation.body,
            resolvedById
          ),
          ...live,
        },
      });

  await serviceRegistry.getContextOutboxService().enqueue(
    {
      workspaceId: recommendation.workspaceId,
      kind: ContextOutboxKind.FACT_UPSERT,
      payload: factUpsertPayload(
        recommendation,
        memory,
        resolvedScope,
        autoProvisional
      ),
    },
    tx
  );
  await serviceRegistry
    .getContextVersionService()
    .bump(recommendation.workspaceId, tx);
  await serviceRegistry.getContextEventService().append(
    {
      workspaceId: recommendation.workspaceId,
      actorId: resolvedById,
      entityType: ContextEntityType.FACT,
      entityId: memory.id,
      action: ContextAction.APPROVE,
      after: {
        name: memory.name,
        type: memory.type,
        category: memory.category,
        scopeLevel: resolvedScope.scopeLevel,
        spaceId: resolvedScope.spaceId,
        recommendationId: recommendation.id,
      },
    },
    tx
  );
  return {
    id: memory.id,
    body: memory.content,
    scopeLevel: memory.scopeLevel,
    spaceId: memory.spaceId,
  };
}

/**
 * The DRAFT Fact a proposal with no linked row is minted as, from its
 * one sentence. Shared by both approvers so a memory reads the same whoever
 * put it live. The row is stored and synced to machines, so the
 * sentence may not carry a key into it.
 */
export function factFromSentence(
  this: RecommendationService,
  recommendation: Pick<
    Recommendation,
    | 'id'
    | 'workspaceId'
    | 'category'
    | 'domain'
    | 'originRepoUrl'
    | 'scopeLevel'
    | 'spaceId'
    | 'expiresAt'
  >,
  sentence: string,
  resolvedById: string,
  content: string = sentence
): Prisma.FactUncheckedCreateInput {
  const redact = (s: string): string => redactSecretsInString(s).text;
  return {
    name: redact(sentence).slice(0, 100),
    description: redact(sentence).slice(0, 300),
    content: redact(content),
    type: FactType.REFERENCE,
    category: recommendation.category ?? ConventionCategory.OTHER,
    domain: recommendation.domain ?? null, // See approveConvention.
    originRepoUrl: recommendation.originRepoUrl ?? null, // Likewise.
    source: ConventionSource.EXTRACTED,
    status: ConventionStatus.DRAFT,
    workspaceId: recommendation.workspaceId,
    scopeLevel: recommendation.scopeLevel ?? ContextScopeLevel.WORKSPACE,
    spaceId: recommendation.spaceId,
    createdById: resolvedById,
    ownerId: resolvedById,
    recommendationId: recommendation.id,
    // Carry the distilled expiry horizon onto the minted row.
    expiresAt: recommendation.expiresAt ?? undefined,
  };
}

export async function approveFact(
  this: RecommendationService,
  recommendation: Prisma.RecommendationGetPayload<{
    include: { fact: true };
  }>,
  resolvedById: string,
  edits?: ApproveEdits,
  /**
   * TRUE when nobody approved this memory: it went live
   * on trial through `autoPromoteLearning`. A person's approval passes
   * nothing, and the memory is vouched for.
   */
  options: { autoProvisional?: boolean } = {}
): Promise<ApproveResult> {
  const autoProvisional = options.autoProvisional ?? false;
  // A connector gate or MCP upload links a DRAFT Fact at propose-time,
  // flipped ACTIVE below; a staging suggest (agent `record_learning`) links
  // nothing, so the row is minted here. With nothing linked the memory is its
  // `body` sentence, edited in /review and sent as `edits.body`, and everything
  // is minted from that. The row syncs to machines, so redact keys from both.
  const redact = (s: string): string => redactSecretsInString(s).text;
  const sentence = edits?.body?.trim() || recommendation.body;
  const fact =
    recommendation.fact ??
    (await this.prisma.fact.create({
      data: this.factFromSentence(
        recommendation,
        sentence,
        resolvedById,
        edits?.content ?? sentence
      ),
    }));

  // Resolve scope through the helper so the row always persists an explicit,
  // fk-coherent scope. Precedence: the reviewer's edit, then the recommendation's chip,
  // then the existing Fact row. Moving PROJECT to WORKSPACE without a
  // spaceId clears the fk.
  const resolvedScope = resolveApprovalScope(
    {
      scopeLevel: edits?.scopeLevel,
      spaceId: edits?.spaceId,
    },
    {
      scopeLevel: recommendation.scopeLevel,
      spaceId: recommendation.spaceId,
    },
    {
      scopeLevel: fact.scopeLevel,
      spaceId: fact.spaceId,
    }
  );

  const updateData: Record<string, unknown> = {
    status: ConventionStatus.ACTIVE,
    scopeLevel: resolvedScope.scopeLevel,
    spaceId: resolvedScope.spaceId,
    autoProvisional,
    // Nobody reviewed an auto-added memory, so `update()`'s restore stamp
    // (`restoreReviewStamp`, which assumes a person) must not say they did.
    ...(autoProvisional ? { lastReviewedAt: null } : {}),
  };
  if (edits?.name) updateData.name = redact(edits.name);
  if (edits?.description) updateData.description = redact(edits.description);
  if (edits?.content) updateData.content = redact(edits.content);
  // A connector links a DRAFT at propose-time, so copy the horizon
  // from the recommendation onto the row at approve (the mint branch above
  // already sets it for the staging path). Skip when there's none so we
  // never clobber an existing horizon with null.
  if (recommendation.expiresAt) updateData.expiresAt = recommendation.expiresAt;

  // The chunk-atom upsert needs file content from the object store (recommendation.storeKey).
  // It is downloaded here so the outbox payload is self-contained and a retry
  // replays the original content. A transient object-store failure surfaces as an
  // approval error the user can retry.
  let chunkPayload: {
    workspaceId: string;
    scope: string;
    fileName: string;
    content: string;
    filePath: string;
    scopeLevel: ContextScopeLevel | null;
    spaceId: string | null;
  } | null = null;
  if (recommendation.storeKey) {
    const objectStorage = serviceRegistry.getObjectStorage();
    const fileBuffer = await objectStorage.downloadFile(
      recommendation.storeKey
    );
    const content = fileBuffer.toString('utf-8');
    const fileName = recommendation.storeKey.split('/').pop() ?? 'memory.md';
    chunkPayload = {
      workspaceId: recommendation.workspaceId,
      scope: STORED_SHARED_SCOPE,
      fileName,
      content,
      filePath: recommendation.storeKey,
      scopeLevel: resolvedScope.scopeLevel,
      spaceId: resolvedScope.spaceId,
    };
  }

  const outbox = serviceRegistry.getContextOutboxService();
  // Bump contextVersion inside the approval tx.
  const contextVersion = serviceRegistry.getContextVersionService();
  // Append APPROVE audit row inside the same tx.
  const contextEvent = serviceRegistry.getContextEventService();
  const factService = serviceRegistry.getFactService();
  await this.prisma.$transaction(async (tx) => {
    // Claim PENDING -> APPROVED FIRST, in one conditional write, before the
    // memory goes ACTIVE. The caller read PENDING outside this tx, so a
    // Dismiss (or a second Approve) could land in between; a plain
    // `update({ where: { id } })` would let both win and leave an ACTIVE memory
    // under a DISMISSED card. Same guard `applyApprovedConventionTx` uses.
    const claimed = await tx.recommendation.updateMany({
      where: { id: recommendation.id, status: RecommendationStatus.PENDING },
      data: {
        status: RecommendationStatus.APPROVED,
        resolvedById,
        resolvedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      throw new AppError('Recommendation not found or already resolved', 404);
    }

    // factService.update uses its own prisma client, so its writes do not
    // share this tx; the KG side-effects are durably queued via the outbox
    // inside it. `skipKgHook` stops the entity service from firing a second hook
    // for the atom enqueued here.
    await factService.update(fact.id, recommendation.workspaceId, updateData, {
      skipKgHook: true,
    });

    // Always enqueue the basic Fact atom (uses row content; never
    // depending on storeKey for the primary atom). Then
    // optionally enqueue the chunk-from-file path when storeKey is present.
    // Scope fields come from the resolved scope (not the
    // pre-update row + spread); ensures the outbox payload reflects the
    // intent that was just persisted.
    const finalName = (updateData.name as string | undefined) ?? fact.name;
    const finalContent =
      (updateData.content as string | undefined) ?? fact.content;
    const finalType = fact.type;
    const finalCategory = fact.category;

    await outbox.enqueue(
      {
        workspaceId: recommendation.workspaceId,
        kind: ContextOutboxKind.FACT_UPSERT,
        payload: factUpsertPayload(
          recommendation,
          {
            id: fact.id,
            name: finalName,
            content: finalContent,
            type: finalType,
            category: finalCategory,
          },
          resolvedScope,
          autoProvisional
        ),
      },
      tx
    );

    if (chunkPayload) {
      await outbox.enqueue(
        {
          workspaceId: recommendation.workspaceId,
          kind: ContextOutboxKind.FACT_CHUNK_UPSERT,
          payload: chunkPayload,
        },
        tx
      );
    }
    await contextVersion.bump(recommendation.workspaceId, tx);
    // APPROVE event on the Fact row. Same in-tx
    // atomicity as approveConvention.
    await contextEvent.append(
      {
        workspaceId: recommendation.workspaceId,
        actorId: resolvedById,
        entityType: ContextEntityType.FACT,
        entityId: fact.id,
        action: ContextAction.APPROVE,
        after: {
          name: finalName,
          type: finalType,
          category: finalCategory,
          scopeLevel: resolvedScope.scopeLevel,
          spaceId: resolvedScope.spaceId,
          recommendationId: recommendation.id,
        },
      },
      tx
    );
  });

  // Post-tx assertion against the persisted row. The
  // update goes through factService.update on its own client (see
  // the note above), so a re-read here is the cheapest way to
  // catch a drift between what we resolved and what actually landed.
  const persisted = await this.prisma.fact.findUnique({
    where: { id: fact.id },
    select: { scopeLevel: true, spaceId: true },
  });
  if (persisted) {
    assertScopeCoherence(persisted, {
      entity: 'Fact',
      id: fact.id,
    });
  }

  return { recommendationId: recommendation.id, factId: fact.id };
}
