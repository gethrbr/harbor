// Resolving a conflict: the person's choice, supersession and the transactions behind them.

import {
  type AtomDomainClass,
  ConflictDecider,
  ConflictEntityType,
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
} from '@prisma/client';
import type { AtomConflict } from '@prisma/client';

import {
  appendRetirementEvent,
  NEWEST_WINS_SIGNAL_KIND,
  PERSON_CORRECTION_SIGNAL_KIND,
} from '@/lib/kg/corpus-ledger';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

import {
  archiveIncumbentTx,
  isIncumbentEntityType,
  retirementShapeFor,
  type IncumbentEntityType,
  type IncumbentRef,
} from '../conflict-incumbent';
import { serviceRegistry } from '../service-registry';
import {
  RecommendationAlreadyResolvedError,
  StaleConflictError,
  TARGET_RESOLUTION,
  SUPERSESSION_SIGNAL_KIND,
  supersessionEvidence,
  settledBasis,
  recommendationTypeToLearningKind,
  stampKeptRulesReviewed,
} from './helpers';
import type { ResolveConflictAction } from './helpers';
import { resolveApprovalScope, assertScopeCoherence } from './scope';
import type {
  ResolveConflictResult,
  LiveWinner,
  ResolveRoutedConflictArgs,
} from './types';
import type { RecommendationService } from '../recommendation.service';

/**
 * The owner resolves a routed conflict. KEEP_CHALLENGER supersedes and
 * propagates; KEEP_INCUMBENT dismisses the challenger; KEEP_BOTH is the
 * "false alarm" escape hatch. Reuses `applyApprovedConventionTx` (with an empty
 * `contradicting` array) to mint the winner and updates the existing conflict.
 *
 * Idempotent and race-guarded: a resolved conflict returns 200 for the same
 * action, else 409. Three in-tx guards (conflict open, challenger PENDING,
 * incumbent ACTIVE) roll back on a lost race.
 */
export async function resolveRoutedConflict(
  this: RecommendationService,
  args: ResolveRoutedConflictArgs
): Promise<ResolveConflictResult> {
  return this.applyRoutedConflictResolution(args);
}

export async function applyRoutedConflictResolution(
  this: RecommendationService,
  args: ResolveRoutedConflictArgs
): Promise<ResolveConflictResult> {
  const { conflictId, workspaceId, resolvedById, action } = args;
  // The wire schema already enforces this pairing; re-checked here because the
  // service is also called in-process (`recordAskCorrection`) and a MERGE with
  // no body would otherwise archive two live rules and serve an empty one.
  const mergedBody = args.mergedBody?.trim();
  if (action === 'MERGE' && !mergedBody) {
    throw new AppError('A merged rule body is required to merge', 400);
  }

  const conflict = await this.prisma.atomConflict.findFirst({
    where: { id: conflictId, workspaceId },
  });
  if (!conflict) {
    throw new AppError('Conflict not found', 404);
  }
  // Refuse a kind with no incumbent reader. A FACT incumbent resolves on
  // the proposal path only: the landed path below archives and mints rules.
  if (
    !isIncumbentEntityType(conflict.entityType) ||
    (conflict.entityType === ConflictEntityType.FACT &&
      !conflict.challengerRecommendationId)
  ) {
    throw new AppError(
      `Cannot resolve a ${conflict.entityType} conflict in this wave`,
      422
    );
  }
  // Already resolved before we started (or held, never routed).
  if (
    conflict.resolution !== ConflictResolution.ROUTED ||
    conflict.resolvedAt !== null
  ) {
    return this.idempotentOrConflict(conflict, action);
  }
  // A supersession pair: the challenger is a Convention that already
  // landed, so there is no proposal to approve or dismiss. Both rules are live
  // and the owner's click decides which one stops being served.
  if (!conflict.challengerRecommendationId && conflict.challengerId) {
    return this.resolveLandedConflict({
      conflict,
      challengerConventionId: conflict.challengerId,
      resolvedById,
      action,
      mergedBody,
      newestWins: args.newestWins,
    });
  }
  if (!conflict.challengerRecommendationId) {
    throw new AppError('Routed conflict has no challenger recommendation', 422);
  }

  const challenger = await this.prisma.recommendation.findFirst({
    where: { id: conflict.challengerRecommendationId, workspaceId },
    include: { corrections: { take: 1, orderBy: { createdAt: 'desc' } } },
  });
  if (!challenger || challenger.status !== RecommendationStatus.PENDING) {
    throw new AppError('Challenger recommendation already resolved', 409);
  }

  try {
    return await this.prisma.$transaction((tx) =>
      this.resolveConflictTx(tx, {
        conflict,
        challenger,
        resolvedById,
        action,
        mergedBody,
        newestWins: args.newestWins,
      })
    );
  } catch (err) {
    if (err instanceof RecommendationAlreadyResolvedError) {
      throw new AppError('Challenger recommendation already resolved', 409);
    }
    if (err instanceof StaleConflictError) {
      // A concurrent resolve won Guard A, or the incumbent was archived (Guard C)
      // the tx rolled back. Re-read the fresh row: same action, so idempotent 200,
      // else 409 (the world moved).
      const fresh = await this.prisma.atomConflict.findFirst({
        where: { id: conflictId, workspaceId },
      });
      // Still open, so nobody resolved it: Guard C, the old rule went.
      if (fresh?.resolvedAt === null) {
        throw new AppError('Current rule is no longer active', 409);
      }
      if (fresh) return this.idempotentOrConflict(fresh, action);
      throw new AppError('Conflict changed, refresh and retry', 409);
    }
    throw err;
  }
}

/**
 * The owner resolves a SUPERSESSION pair, where both sides are ACTIVE
 * Conventions being served now, so each losing arm archives (a retirement with
 * a receipt and an `Activate` button to undo it).
 *
 * - `KEEP_CHALLENGER` archives the incumbent; the new rule wins.
 * - `KEEP_INCUMBENT` archives the challenger, a human-approved rule, on
 *   purpose: the alternative serves two rules that contradict each other.
 * - `KEEP_BOTH` archives nothing; the detector over-flagged.
 * - `MERGE` archives both against a third rule the owner wrote.
 */
export async function resolveLandedConflict(
  this: RecommendationService,
  args: {
    conflict: AtomConflict;
    challengerConventionId: string;
    resolvedById: string;
    action: ResolveConflictAction;
    mergedBody?: string;
    /** See {@link ResolveRoutedConflictArgs.newestWins}. */
    newestWins?: boolean;
  }
): Promise<ResolveConflictResult> {
  const { conflict, challengerConventionId, resolvedById, action, mergedBody } =
    args;
  const targetResolution = TARGET_RESOLUTION[action];

  const challenger = await this.prisma.convention.findFirst({
    where: {
      id: challengerConventionId,
      workspaceId: conflict.workspaceId,
    },
    select: { id: true, body: true, status: true },
  });
  if (!challenger || challenger.status !== ConventionStatus.ACTIVE) {
    throw new AppError('Challenger rule is no longer active', 409);
  }

  // MERGE mints a rule in place of both, and it inherits the INCUMBENT's
  // shape - category, kind, reach, repo origin. The incumbent is the rule with
  // standing: it is the one the workspace has been served, and the merge is an
  // edit to what it says, not a change to who it reaches. Read here rather
  // than inside the tx so the tx stays short.
  const incumbent =
    action === 'MERGE'
      ? await this.prisma.convention.findFirst({
          where: {
            id: conflict.incumbentId,
            workspaceId: conflict.workspaceId,
          },
          select: {
            id: true,
            status: true,
            category: true,
            kind: true,
            domain: true,
            scopeLevel: true,
            spaceId: true,
            spaceIds: true,
            originRepoUrl: true,
          },
        })
      : null;
  if (
    action === 'MERGE' &&
    (!incumbent || incumbent.status !== ConventionStatus.ACTIVE)
  ) {
    throw new AppError('Current rule is no longer active', 409);
  }

  try {
    return await this.prisma.$transaction((tx) =>
      this.resolveLandedConflictTx(tx, {
        conflict,
        challengerBody: challenger.body,
        challengerId: challenger.id,
        resolvedById,
        action,
        targetResolution,
        mergedBody,
        incumbentShape: incumbent,
        newestWins: args.newestWins,
      })
    );
  } catch (err) {
    if (err instanceof StaleConflictError) {
      const fresh = await this.prisma.atomConflict.findFirst({
        where: { id: conflict.id, workspaceId: conflict.workspaceId },
      });
      if (fresh) return this.idempotentOrConflict(fresh, action);
      throw new AppError('Conflict changed, refresh and retry', 409);
    }
    throw err;
  }
}

export async function resolveLandedConflictTx(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  args: {
    conflict: AtomConflict;
    challengerBody: string;
    challengerId: string;
    resolvedById: string;
    action: ResolveConflictAction;
    targetResolution: ConflictResolution;
    /** The rule the owner wrote in place of both - MERGE only. */
    mergedBody?: string;
    /** See {@link ResolveRoutedConflictArgs.newestWins}. */
    newestWins?: boolean;
    /**
     * The incumbent's shape, which a merged rule inherits. Read outside the tx
     * (and only for MERGE), so the tx stays short; NULL on every other arm.
     */
    incumbentShape: {
      category: ConventionCategory;
      kind: LearningKind;
      domain: AtomDomainClass | null;
      scopeLevel: ContextScopeLevel;
      spaceId: string | null;
      spaceIds: string[];
      originRepoUrl: string | null;
    } | null;
  }
): Promise<ResolveConflictResult> {
  const {
    conflict,
    challengerBody,
    challengerId,
    resolvedById,
    action,
    targetResolution,
    mergedBody,
    incumbentShape,
  } = args;
  const storedBasis = (conflict.basis ?? {}) as Record<string, unknown>;
  const outbox = serviceRegistry.getContextOutboxService();
  const contextVersion = serviceRegistry.getContextVersionService();
  const contextEvent = serviceRegistry.getContextEventService();

  // Guard A - claim the conflict, exactly as the proposal path does. A
  // concurrent resolve that committed first leaves count 0 and rolls this back.
  const claimed = await tx.atomConflict.updateMany({
    where: {
      id: conflict.id,
      resolution: ConflictResolution.ROUTED,
      resolvedAt: null,
    },
    data: {
      resolution: targetResolution,
      resolvedById,
      resolvedAt: new Date(),
      decidedBy: ConflictDecider.OWNER,
    },
  });
  if (claimed.count === 0) throw new StaleConflictError(conflict.id);

  if (action === 'KEEP_BOTH') {
    await tx.atomConflict.update({
      where: { id: conflict.id },
      data: {
        basis: {
          ...storedBasis,
          ...settledBasis(action, args.newestWins),
          // A reviewer's KEEP_BOTH says the detector over-flagged. A settle
          // by policy says nothing about the flag: the pair was real, and
          // the narrower rule simply lands beside the old one.
          ...(args.newestWins === true ? {} : { falsePositive: true }),
        } as unknown as Prisma.InputJsonValue,
      },
    });
    if (args.newestWins !== true) {
      await stampKeptRulesReviewed(tx, conflict, [
        conflict.incumbentId,
        challengerId,
      ]);
    }
    return { conflictId: conflict.id, resolution: targetResolution };
  }

  // ── MERGE - the owner wrote a THIRD rule, and it replaces both sides. ──
  // The only arm where the
  // corpus ends up holding a rule neither side proposed, and the only one that
  // archives twice. Both retirements name the SAME winner, so the receipt page
  // and the propagation rail tell every affected session the same story.
  if (action === 'MERGE') {
    // Re-asserted rather than assumed: the callers refuse a bodyless MERGE or
    // an inactive incumbent, so reaching here without either is a programming
    // error, and the failure it would cause (two live rules archived for an
    // empty one) is the worst this file can produce.
    if (!mergedBody || !incumbentShape) {
      throw new AppError('A merged rule body is required to merge', 400);
    }

    const merged = await tx.convention.create({
      data: {
        body: mergedBody,
        // The merged rule inherits the INCUMBENT's shape - category, kind,
        // domain, reach, repo origin. The incumbent is the rule with standing:
        // it is what the workspace has been served, and a merge changes what
        // that rule SAYS, not who it reaches or what its paths mean.
        category: incumbentShape.category,
        kind: incumbentShape.kind,
        domain: incumbentShape.domain,
        originRepoUrl: incumbentShape.originRepoUrl,
        scopeLevel: incumbentShape.scopeLevel,
        spaceId: incumbentShape.spaceId,
        // Reach is a SET, and this writer creates the row inside
        // the tx rather than through `ConventionService.create`, so it carries
        // the set itself or the atom's `scope:project:` tags go missing.
        spaceIds: incumbentShape.spaceIds,
        // CORRECTION, not MANUAL: this rule exists because two others were
        // found to disagree and a reviewer wrote the resolution. That is the
        // same provenance class the conflict card's other winners carry.
        source: ConventionSource.CORRECTION,
        status: ConventionStatus.ACTIVE,
        workspaceId: conflict.workspaceId,
        createdById: resolvedById,
        ownerId: resolvedById,
      },
    });
    assertScopeCoherence(merged, { entity: 'Convention', id: merged.id });

    await outbox.enqueue(
      {
        workspaceId: merged.workspaceId,
        kind: ContextOutboxKind.CONVENTION_UPSERT,
        payload: {
          conventionId: merged.id,
          body: merged.body,
          category: merged.category,
          scopeLevel: merged.scopeLevel,
          workspaceId: merged.workspaceId,
          spaceId: merged.spaceId,
          spaceIds: merged.spaceIds,
          kind: merged.kind,
          autoProvisional: merged.autoProvisional,
        },
      },
      tx
    );

    // Order matters for exactly one reason: `propagationOutboxId` is single-valued,
    // so the INCUMBENT's propagation is the one the column records - it is the
    // rule that had standing, and the one an operator looking up "what did this
    // conflict send" means. `basis.mergedFrom` carries both ids either way.
    const incumbentPropagationId = await this.retireForSupersessionTx(tx, {
      conflict,
      loserId: conflict.incumbentId,
      winnerId: merged.id,
      quotedWinnerBody: merged.body,
      action,
      resolvedById,
    });
    await this.retireForSupersessionTx(tx, {
      conflict,
      loserId: challengerId,
      winnerId: merged.id,
      quotedWinnerBody: merged.body,
      action,
      resolvedById,
    });

    await tx.atomConflict.update({
      where: { id: conflict.id },
      data: {
        supersededAtomId: conflict.incumbentId,
        propagationOutboxId: incumbentPropagationId,
        basis: {
          ...storedBasis,
          humanApproved: true,
          ownerAction: action,
          // The pair, because the single-valued columns above can only name
          // one loser and BOTH left the corpus. A reader that trusts
          // `supersededAtomId` alone would report half of what happened.
          mergedFrom: [conflict.incumbentId, challengerId],
          mergedConventionId: merged.id,
          // No `agreedWithLadder`: the owner took neither side the ladder
          // ranked, so the field has no truthful value here. Rubber-stamp telemetry
          // reads its absence as an override, which is what a merge is.
        } as unknown as Prisma.InputJsonValue,
      },
    });

    await contextVersion.bump(conflict.workspaceId, tx);
    await contextEvent.append(
      {
        workspaceId: conflict.workspaceId,
        actorId: resolvedById,
        entityType: ContextEntityType.CONVENTION,
        entityId: merged.id,
        action: ContextAction.CREATE,
        after: {
          mergedFrom: [conflict.incumbentId, challengerId],
          conflictId: conflict.id,
        },
      },
      tx
    );

    return {
      conflictId: conflict.id,
      resolution: targetResolution,
      conventionId: merged.id,
    };
  }

  const loserId =
    action === 'KEEP_CHALLENGER' ? conflict.incumbentId : challengerId;
  const winnerId =
    action === 'KEEP_CHALLENGER' ? challengerId : conflict.incumbentId;

  const propagationEventId = await this.retireForSupersessionTx(tx, {
    conflict,
    loserId,
    winnerId,
    quotedWinnerBody: challengerBody,
    action,
    resolvedById,
    newestWins: args.newestWins,
  });

  await tx.atomConflict.update({
    where: { id: conflict.id },
    data: {
      supersededAtomId: loserId,
      propagationOutboxId: propagationEventId,
      basis: {
        ...storedBasis,
        ...settledBasis(action, args.newestWins),
        agreedWithLadder:
          storedBasis.substantiveVerdict ===
          (action === 'KEEP_CHALLENGER' ? 'CHALLENGER_WINS' : 'INCUMBENT_WINS'),
      } as unknown as Prisma.InputJsonValue,
    },
  });

  if (args.newestWins !== true) {
    await stampKeptRulesReviewed(tx, conflict, [winnerId]);
  }
  await contextVersion.bump(conflict.workspaceId, tx);

  return {
    conflictId: conflict.id,
    resolution: targetResolution,
    conventionId: winnerId,
  };
}

/**
 * Retire one rule because another supersedes it, the whole act in the
 * caller's transaction: the guarded archive, the revoke, the propagation, the
 * receipt, the retirement history row, the audit event and the KG's negative
 * signal. Returns the propagation outbox event id.
 *
 * One writer, so every arm writes the same receipt; the merge arm retires two
 * rules for one decision. The archive is conditional (`count === 0` throws
 * {@link StaleConflictError}, rolling the caller's tx back), because a raced
 * resolve or a retirement sweep may have archived this rule already and an
 * unconditional archive would send a second propagation.
 */
export async function retireForSupersessionTx(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  args: {
    conflict: AtomConflict;
    loserId: string;
    winnerId: string;
    /** The body the receipt quotes - always the rule that is being SERVED now. */
    quotedWinnerBody: string;
    action: ResolveConflictAction;
    resolvedById: string;
    /**
     * Which table the loser is in. Only an incumbent
     * can be a fact; a challenger and every landed side are Conventions.
     */
    loserEntityType?: IncumbentEntityType;
    /** See {@link ResolveRoutedConflictArgs.newestWins}. */
    newestWins?: boolean;
  }
): Promise<string> {
  const {
    conflict,
    loserId,
    winnerId,
    quotedWinnerBody,
    action,
    resolvedById,
  } = args;
  const outbox = serviceRegistry.getContextOutboxService();
  const contextEvent = serviceRegistry.getContextEventService();
  const loser: IncumbentRef = {
    entityType: args.loserEntityType ?? ConflictEntityType.CONVENTION,
    id: loserId,
  };
  const shape = retirementShapeFor(loser);

  if (!(await archiveIncumbentTx(tx, loser))) {
    throw new StaleConflictError(conflict.id);
  }

  await outbox.enqueue(
    {
      workspaceId: conflict.workspaceId,
      kind: shape.revoke.kind,
      payload: {
        ...shape.revoke.payload,
        workspaceId: conflict.workspaceId,
        // The ledger cause. Every arm here is a supersession - which side
        // lost, or that both did, does not change what happened to the corpus.
        cause: 'supersession',
      },
    },
    tx
  );
  // Propagation rail: reach the exact sessions that used the now-stale rule.
  const propagationEvent = await outbox.enqueue(
    {
      workspaceId: conflict.workspaceId,
      kind: ContextOutboxKind.ATOM_SUPERSEDE_PROPAGATE,
      payload: {
        workspaceId: conflict.workspaceId,
        supersededAtomId: loserId,
        // Absent on events enqueued before 3c, which were all Conventions.
        supersededEntityType: loser.entityType,
        winnerAtomId: winnerId,
        conflictId: conflict.id,
      },
    },
    tx
  );

  await contextEvent.append(
    {
      workspaceId: conflict.workspaceId,
      actorId: resolvedById,
      entityType: shape.contextEntityType,
      entityId: loserId,
      action: ContextAction.ARCHIVE,
      before: { supersededBy: winnerId, conflictId: conflict.id },
    },
    tx
  );

  // A person's correction settled at capture
  // (`basis.personStated`) has no reviewer to name, so the receipt names the
  // person who said it, under its own signal kind.
  const basis = (conflict.basis ?? {}) as Record<string, unknown>;
  const personStated =
    action === 'KEEP_CHALLENGER' &&
    loserId === conflict.incumbentId &&
    basis.personStated === true;
  // Harbor's own policy settled it, in the
  // newer rule's author's name. Its own kind too, so /knowledge never says a
  // reviewer chose what no reviewer saw.
  const newestWins = !personStated && args.newestWins === true;
  const signalKind = personStated
    ? PERSON_CORRECTION_SIGNAL_KIND
    : newestWins
      ? NEWEST_WINS_SIGNAL_KIND
      : SUPERSESSION_SIGNAL_KIND;
  const corrector =
    personStated || newestWins
      ? await tx.user.findUnique({
          where: { id: resolvedById },
          select: { name: true },
        })
      : null;
  const evidence = supersessionEvidence({
    action,
    challengerBody: quotedWinnerBody,
    conflictId: conflict.id,
    ...(personStated && { correctedBy: corrector?.name ?? 'Someone' }),
    ...(newestWins && {
      // A connector's settle names its source: the
      // newer rule was a Slack message, not anyone's agent.
      newestWinsBy:
        typeof basis.newestWinsFrom === 'string'
          ? basis.newestWinsFrom
          : `${corrector?.name ?? 'someone'}'s agent`,
    }),
  });

  // The receipt. Written IN THE TRANSACTION, unlike subject-death's (which decides
  // outside one): the archive and the sentence explaining it must land or fail
  // together, or a rule leaves recall with nothing on the page saying why.
  await tx.atomRetirement.upsert({
    where: {
      workspaceId_atomId_signalKind: {
        workspaceId: conflict.workspaceId,
        atomId: shape.atomKey,
        signalKind,
      },
    },
    create: {
      workspaceId: conflict.workspaceId,
      atomId: shape.atomKey,
      ...shape.receiptIds,
      // A human made this call on evidence about the corpus; `proposed`
      // is for what the machine declines to do on its own, and this act was
      // neither automatic nor declined.
      outcome: 'retired',
      cause: 'supersession',
      evidence,
      signalKind,
      signalRef: winnerId,
      // NULL, never 0: an unmeasured citation count written as zero
      // is a lie wearing a number. The pair card already shows the live
      // "used in N runs" figure at decision time.
      citationCount: null,
    },
    update: {
      ...shape.receiptIds,
      outcome: 'retired',
      cause: 'supersession',
      evidence,
      signalRef: winnerId,
      decidedAt: new Date(),
    },
  });

  // The series beside the projection, IN THE SAME TRANSACTION as
  // the archive and the receipt. `tx`, not `prisma`: a history row that could
  // survive a rolled-back archive would be the projection's problem inverted.
  await appendRetirementEvent({
    db: tx,
    workspaceId: conflict.workspaceId,
    atomId: shape.atomKey,
    ...shape.receiptIds,
    outcome: 'retired',
    cause: 'supersession',
    evidence,
    signalKind,
    signalRef: winnerId,
  });

  const kg = serviceRegistry.getKnowledgeGraphService();
  void kg.recordReviewCatch({
    workspaceId: conflict.workspaceId,
    atomId: shape.atomKey,
    spaceId: conflict.spaceId,
    reason: 'contradiction-archive',
    metadata: { supersededBy: winnerId, conflictId: conflict.id },
  });

  return propagationEvent.id;
}

/**
 * A conflict that is not open: return the idempotent 200 when it was resolved
 * with the same action the caller asked for (double-submit or keyed replay),
 * else 409 (someone resolved it differently).
 */
export function idempotentOrConflict(
  this: RecommendationService,
  conflict: Pick<
    AtomConflict,
    'id' | 'resolution' | 'resolvedAt' | 'challengerId' | 'basis'
  >,
  action: ResolveConflictAction
): ResolveConflictResult {
  if (
    conflict.resolvedAt !== null &&
    conflict.resolution === TARGET_RESOLUTION[action]
  ) {
    // On a LANDED merge `challengerId` points at the rule the merge archived,
    // not the winner. The basis holds the merged rule's id on that path, so a
    // replay must read it from there.
    const basis = (conflict.basis ?? {}) as Record<string, unknown>;
    const winnerId =
      typeof basis.mergedConventionId === 'string'
        ? basis.mergedConventionId
        : conflict.challengerId;
    const winnerIsMemory = basis.winnerEntityType === ConflictEntityType.FACT;
    return {
      conflictId: conflict.id,
      resolution: conflict.resolution,
      idempotent: true,
      // KEEP_CHALLENGER/KEEP_BOTH/MERGE minted or chose a winner Convention
      // (or a memory); surface it on the idempotent replay too so a
      // double-submit gets the same shape as the first success
      // (KEEP_INCUMBENT leaves it null).
      ...(winnerId
        ? winnerIsMemory
          ? { factId: winnerId }
          : { conventionId: winnerId }
        : {}),
    };
  }
  throw new AppError('Conflict already resolved', 409);
}

export async function resolveConflictTx(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  args: {
    conflict: AtomConflict;
    challenger: Prisma.RecommendationGetPayload<{
      include: { corrections: true };
    }>;
    resolvedById: string;
    action: ResolveConflictAction;
    /** The rule the owner wrote in place of both - MERGE only. */
    mergedBody?: string;
    /** See {@link ResolveRoutedConflictArgs.newestWins}. */
    newestWins?: boolean;
  }
): Promise<ResolveConflictResult> {
  const { conflict, challenger, resolvedById, action, mergedBody } = args;
  const targetResolution = TARGET_RESOLUTION[action];
  const storedBasis = (conflict.basis ?? {}) as Record<string, unknown>;
  // No `outbox` here: every enqueue this path makes is made by
  // `retireForSupersessionTx` or by `applyApprovedConventionTx`.
  const contextVersion = serviceRegistry.getContextVersionService();
  const contextEvent = serviceRegistry.getContextEventService();

  // Guard A - claim the conflict ROUTED→resolved. `count===0` means a concurrent
  // resolve committed first; abort and roll back (the loser is re-classified as
  // idempotent-or-409 by the caller). This also row-locks the conflict for the tx.
  const claimed = await tx.atomConflict.updateMany({
    where: {
      id: conflict.id,
      resolution: ConflictResolution.ROUTED,
      resolvedAt: null,
    },
    data: {
      resolution: targetResolution,
      resolvedById,
      resolvedAt: new Date(),
      decidedBy: ConflictDecider.OWNER,
    },
  });
  if (claimed.count === 0) {
    throw new StaleConflictError(conflict.id);
  }

  // ── KEEP_INCUMBENT - dismiss the challenger, keep the incumbent. No archive/propagate. ──
  if (action === 'KEEP_INCUMBENT') {
    // Guard B - dismiss the challenger (PENDING→DISMISSED).
    const dismissed = await tx.recommendation.updateMany({
      where: { id: challenger.id, status: RecommendationStatus.PENDING },
      data: {
        status: RecommendationStatus.DISMISSED,
        resolvedById,
        resolvedAt: new Date(),
      },
    });
    if (dismissed.count === 0) {
      throw new RecommendationAlreadyResolvedError(challenger.id);
    }
    // Unlink any draft conventions under the dismissed rec (mirror `dismiss`).
    await tx.convention.updateMany({
      where: { recommendationId: challenger.id },
      data: { recommendationId: null },
    });
    await tx.atomConflict.update({
      where: { id: conflict.id },
      data: {
        basis: {
          ...storedBasis,
          ...settledBasis(action, args.newestWins),
        } as unknown as Prisma.InputJsonValue,
      },
    });
    if (args.newestWins !== true) {
      await stampKeptRulesReviewed(tx, conflict, [conflict.incumbentId]);
    }
    await contextVersion.bump(conflict.workspaceId, tx);
    await contextEvent.append(
      {
        workspaceId: conflict.workspaceId,
        actorId: resolvedById,
        entityType: ContextEntityType.RECOMMENDATION,
        entityId: challenger.id,
        action: ContextAction.DISMISS,
        after: { conflictId: conflict.id, resolution: targetResolution },
      },
      tx
    );
    return { conflictId: conflict.id, resolution: targetResolution };
  }

  // ── KEEP_CHALLENGER / KEEP_BOTH - mint the winner Convention from the challenger. ──
  // Reuse `applyApprovedConventionTx` with an EMPTY contradicting array: it claims
  // the rec PENDING→APPROVED (Guard B), creates the winner, enqueues CONVENTION_UPSERT,
  // bumps contextVersion, appends the APPROVE audit - and creates NO conflict (the
  // record path is gated on `contradicting.length > 0`), so the human seam is untouched.
  const fallbackCorrection = challenger.corrections?.[0];
  // The winner takes the old rule's place: the conflict row carries the old
  // rule's reach as filed, and the new rule lands there. Never less, so no part
  // of the workspace loses the rule; never more, so a Space's rule stays its own. A
  // reviewer's keep-new keeps the challenger's own reach.
  const newestWins = args.newestWins === true;
  const personStated = storedBasis.personStated === true;
  // A rule that lands beside the old one (KEEP_BOTH) takes nobody's place, so
  // it keeps its own reach.
  const takesOldRulesPlace = newestWins && action !== 'KEEP_BOTH';
  const resolvedScope = resolveApprovalScope(
    takesOldRulesPlace
      ? { scopeLevel: conflict.scopeLevel, spaceId: conflict.spaceId }
      : {},
    {
      scopeLevel: challenger.scopeLevel,
      spaceId: challenger.spaceId,
    },
    fallbackCorrection
      ? {
          scopeLevel: fallbackCorrection.scopeLevel,
          spaceId: fallbackCorrection.spaceId,
        }
      : {}
  );
  // Nobody approved a newest-wins settle, and the new rule is exactly as
  // proven as it would have been with no collision: an agent's conclusion
  // enters on trial (`autoProvisional`, as every unattended rule does), a
  // person's attested words at full weight (3a). Before this, colliding
  // with a rule made an agent's guess STRONGER than not colliding.
  const unattended = newestWins && !personStated;
  // MERGE on the PROPOSAL path is `approve with an edited body` - the
  // seam `ApproveEdits` already uses. Only ONE rule leaves the corpus here
  // (the incumbent), because the challenger was never in it: the merged
  // rule IS that capture, reworded, so it keeps its provenance and its
  // recommendation link.
  const finalBody =
    action === 'MERGE' && mergedBody ? mergedBody : challenger.body;
  // A memory wins as a memory: a fact a person kept, or one newest-wins
  // settled, must not come back as a rule.
  const winnerIsMemory = challenger.type === RecommendationType.FACT;
  const winner: LiveWinner = winnerIsMemory
    ? await this.applyApprovedFactTx(tx, {
        recommendation: challenger,
        ...(action === 'MERGE' && mergedBody && { mergedBody }),
        resolvedById,
        resolvedScope,
        autoProvisional: unattended,
      })
    : await this.applyApprovedConventionTx(tx, {
        recommendation: challenger,
        finalBody,
        kind: recommendationTypeToLearningKind(challenger.type),
        source: ConventionSource.CORRECTION,
        resolvedById,
        resolvedScope,
        autoApproved: unattended,
        autoProvisional: unattended,
        contradicting: [],
      });
  assertScopeCoherence(winner, {
    entity: winnerIsMemory ? 'Fact' : 'Convention',
    id: winner.id,
  });
  const winnerResult = winnerIsMemory
    ? { factId: winner.id }
    : { conventionId: winner.id };
  const winnerBasis = winnerIsMemory
    ? { winnerEntityType: ConflictEntityType.FACT }
    : {};

  if (action === 'KEEP_BOTH') {
    // False alarm - the detector over-flagged. Keep BOTH rules (no supersession,
    // no correction notice); record `falsePositive` as the detector-quality signal.
    await tx.atomConflict.update({
      where: { id: conflict.id },
      data: {
        challengerId: winner.id,
        basis: {
          ...storedBasis,
          ...settledBasis(action, args.newestWins),
          ...winnerBasis,
          // A reviewer's KEEP_BOTH says the detector over-flagged. A settle
          // by policy says nothing about the flag: the pair was real, and
          // the narrower rule simply lands beside the old one.
          ...(args.newestWins === true ? {} : { falsePositive: true }),
        } as unknown as Prisma.InputJsonValue,
      },
    });
    if (args.newestWins !== true) {
      await stampKeptRulesReviewed(tx, conflict, [conflict.incumbentId]);
    }
    return {
      conflictId: conflict.id,
      resolution: targetResolution,
      ...winnerResult,
    };
  }

  // KEEP_CHALLENGER / MERGE supersede the incumbent. Both arms retire the same
  // rule against the same winner and differ only in whose words the winner
  // carries; all of the retirement lives in {@link retireForSupersessionTx}.
  const propagationEventId = await this.retireForSupersessionTx(tx, {
    conflict,
    loserId: conflict.incumbentId,
    winnerId: winner.id,
    // The rule being SERVED now, which on a MERGE is neither original - quoting
    // the challenger's proposal there would name text nobody is reading.
    quotedWinnerBody: winner.body,
    action,
    resolvedById,
    // The incumbent may be a fact. The applier refused any other type.
    ...(isIncumbentEntityType(conflict.entityType) && {
      loserEntityType: conflict.entityType,
    }),
    newestWins,
  });

  await tx.atomConflict.update({
    where: { id: conflict.id },
    data: {
      supersededAtomId: conflict.incumbentId,
      challengerId: winner.id,
      propagationOutboxId: propagationEventId,
      basis: {
        ...storedBasis,
        ...settledBasis(action, newestWins),
        ...winnerBasis,
        // Did the owner agree with the ladder's merits verdict? (Rubber-stamp telemetry.)
        // Omitted entirely on MERGE: the owner took neither side the ladder
        // ranked, so there is no truthful value, and its absence is what makes
        // the telemetry count a merge as an override rather than an accept.
        ...(action === 'MERGE'
          ? {
              mergedFrom: [conflict.incumbentId, challenger.id],
              mergedConventionId: winner.id,
            }
          : {
              agreedWithLadder:
                storedBasis.substantiveVerdict === 'CHALLENGER_WINS',
            }),
      } as unknown as Prisma.InputJsonValue,
    },
  });

  // Sibling close: any other open conflict for the same (rec, incumbent) pair
  // (a race can mint a duplicate; there is no unique constraint) closes to the
  // same terminal state, with no second propagation. `decidedBy: OWNER` is not
  // stamped, since the owner made one decision and this keeps the
  // rubber-stamp telemetry from double-counting it.
  await tx.atomConflict.updateMany({
    where: {
      workspaceId: conflict.workspaceId,
      challengerRecommendationId: challenger.id,
      incumbentId: conflict.incumbentId,
      resolvedAt: null,
      id: { not: conflict.id },
    },
    data: {
      // `targetResolution`, not a literal: a sibling closed as KEEP_CHALLENGER
      // after a MERGE would say the corpus kept a rule it replaced.
      resolution: targetResolution,
      resolvedById,
      resolvedAt: new Date(),
      supersededAtomId: conflict.incumbentId,
      challengerId: winner.id,
    },
  });

  return {
    conflictId: conflict.id,
    resolution: targetResolution,
    ...winnerResult,
  };
}
