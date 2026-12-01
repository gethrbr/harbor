// Recording contradictions between a proposal and the live rules.

import {
  ConflictDetector,
  ConflictEntityType,
  ConflictLabel,
  ConflictResolution,
  ContextOutboxKind,
  ConventionSource,
  Prisma,
  RecommendationStatus,
} from '@prisma/client';
import type { Convention, Recommendation } from '@prisma/client';

import { mayNewestWinsSettle } from '@/lib/kg/capture-policy';
import {
  adjudicate,
  type AtomAdjudicationSignals,
  isBornSuperseded,
} from '@/lib/kg/conflict-adjudicator';
import type { AtomProvenance } from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';

import {
  readActiveIncumbent,
  type IncumbentEntityType,
} from '../conflict-incumbent';
import type { RecommendationService } from '../recommendation.service';
import { serviceRegistry } from '../service-registry';

/**
 * Durable conflict/justification records for every archive.
 *
 * For each ACTIVE incumbent this approval supersedes, run the deterministic
 * `adjudicate` ladder (conflict-adjudicator.ts) and persist an `AtomConflict`
 * row with the rung that decided and the re-runnable `basis`. It only records:
 * the human's approval archives the incumbent (`KEEP_CHALLENGER`), and
 * `basis.verdict` + `humanApproved` capture whether the ladder agreed. The
 * auto path passes an empty `contradicting`, so this is a no-op there.
 * `detector: LEXICAL` because the incumbent set comes from the Levenshtein
 * pre-check.
 */
export async function recordContradictionConflicts(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  args: {
    challenger: Pick<
      Recommendation,
      | 'confidence'
      | 'sourceType'
      | 'provenance'
      | 'uniqueUserCount'
      | 'createdAt'
    >;
    challengerSource: ConventionSource;
    created: Convention;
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
): Promise<void> {
  const { challenger, challengerSource, created, contradicting } = args;
  if (contradicting.length === 0) return;

  const outbox = serviceRegistry.getContextOutboxService();

  // Single query (no N+1 - house convention) for the incumbents' backing
  // Recommendation signals; conventions created by hand carry no rec.
  const incumbentRecIds = contradicting
    .map((c) => c.recommendationId)
    .filter((id): id is string => id !== null);
  const incumbentRecs = incumbentRecIds.length
    ? await tx.recommendation.findMany({
        where: { id: { in: incumbentRecIds } },
        select: {
          id: true,
          confidence: true,
          sourceType: true,
          provenance: true,
          uniqueUserCount: true,
        },
      })
    : [];
  const recById = new Map(incumbentRecs.map((r) => [r.id, r]));

  const challengerSignals: AtomAdjudicationSignals = {
    atomId: created.id,
    ownerId: created.ownerId,
    autoProvisional: created.autoProvisional,
    conventionSource: challengerSource,
    confidence: challenger.confidence,
    sourceType: challenger.sourceType,
    provenance:
      (challenger.provenance as unknown as AtomProvenance | null) ?? null,
    corroboration: challenger.uniqueUserCount,
    createdAt: challenger.createdAt,
  };

  for (const incumbent of contradicting) {
    const rec = incumbent.recommendationId
      ? recById.get(incumbent.recommendationId)
      : undefined;
    const incumbentSignals: AtomAdjudicationSignals = {
      atomId: incumbent.id,
      ownerId: incumbent.ownerId,
      autoProvisional: incumbent.autoProvisional,
      conventionSource: incumbent.source,
      confidence: rec?.confidence ?? null,
      sourceType: rec?.sourceType ?? null,
      provenance: (rec?.provenance as unknown as AtomProvenance | null) ?? null,
      corroboration: rec?.uniqueUserCount ?? 1,
      createdAt: incumbent.createdAt,
    };

    const { decidedBy, basis } = adjudicate(
      incumbentSignals,
      challengerSignals
    );

    const conflict = await tx.atomConflict.create({
      data: {
        workspaceId: created.workspaceId,
        entityType: ConflictEntityType.CONVENTION,
        incumbentId: incumbent.id,
        challengerId: created.id,
        scopeLevel: created.scopeLevel,
        spaceId: created.spaceId,
        detector: ConflictDetector.LEXICAL,
        label: ConflictLabel.CONTRADICTS,
        // The human's explicit approval is the supersession here; the
        // ladder's own (possibly dissenting) verdict lives in `basis.verdict`.
        resolution: ConflictResolution.KEEP_CHALLENGER,
        decidedBy,
        basis: {
          ...basis,
          humanApproved: true,
        } as unknown as Prisma.InputJsonValue,
        supersededAtomId: incumbent.id,
      },
    });

    // Propagate the supersession to whoever used the now-stale incumbent.
    // Enqueued IN THIS TX with the archive (one event per superseded incumbent),
    // so a committed archive is guaranteed to reach the reverse-lookup; the
    // worker (SupersedePropagatorService) only sees the row post-commit. The auto
    // path passes `contradicting: []`, so this never fires there.
    const propagationEvent = await outbox.enqueue(
      {
        workspaceId: created.workspaceId,
        kind: ContextOutboxKind.ATOM_SUPERSEDE_PROPAGATE,
        payload: {
          workspaceId: created.workspaceId,
          supersededAtomId: incumbent.id,
          winnerAtomId: created.id,
          conflictId: conflict.id,
        },
      },
      tx
    );
    await tx.atomConflict.update({
      where: { id: conflict.id },
      data: { propagationOutboxId: propagationEvent.id },
    });
  }
}

/**
 * The auto-path conflict producer. When the semantic detector flags an
 * auto-insert as CONTRADICTS a live atom, the proposal is held PENDING and
 * this records the `AtomConflict` the owner inbox reads, adjudicated by the
 * same ladder as the human path. Nothing is archived or propagated until the
 * owner resolves it. ROUTE_TO_OWNER and CHALLENGER_WINS become ROUTED;
 * INCUMBENT_WINS becomes KEEP_INCUMBENT (held, not routed).
 *
 * Idempotent: an OPEN conflict for (rec, incumbent) makes a re-fire a no-op.
 * Best-effort: callers wrap it in try/catch. Returns null when there is
 * nothing to record.
 */
export async function recordAutoContradiction(
  this: RecommendationService,
  args: {
    workspaceId: string;
    challengerRecommendationId: string;
    incumbentAtomId: string;
    /** Stage-1 similarity from the detector, for eval/audit (nullable). */
    detectorScore?: number;
    /** e.g. "haiku-4.5" - the stage-2 model, for eval/audit (nullable). */
    detectorModel?: string;
    /**
     * Who says these two contradict. Defaults to `LLM`. A human-filed pair
     * runs no narrow or classifier, so stamping `LLM` would fold it into the
     * detector's quality bucket and leave `detectorScore` / `detectorModel` null
     * beside a claim that a model produced them. The pair's shape stays the same
     * as the auto path's so `listRoutedConflicts` and `resolveConflictTx` need
     * no second branch.
     */
    detector?: ConflictDetector;
    /**
     * Extra `basis` keys, merged over the ladder's own. The blob is the audit
     * record, so what produced a row belongs in it.
     */
    basisExtra?: Record<string, unknown>;
    /**
     * What the classifier called the pair. Defaults to CONTRADICTS. A DUPLICATE
     * or REFINES pair is a capture held beside a similar live rule, and its label
     * is a hint, not a verdict.
     */
    label?: ConflictLabel;
    /**
     * Which table `incumbentAtomId` is in. Defaults to CONVENTION.
     */
    incumbentEntityType?: IncumbentEntityType;
    /**
     * The challenger is a person's own words, bound by the hook
     * (`evidence.statedBy`). Routed to the owner, never held by the ladder:
     * `KEEP_INCUMBENT` is a row no queue reads, and the capture path may resolve
     * this pair at once (it needs a ROUTED row to do so).
     */
    personStated?: boolean;
    /**
     * The capture path will settle this pair at once with the newer rule, so it
     * is routed, never held by the ladder, whose `KEEP_INCUMBENT` would drop the
     * newer rule into a row no queue reads.
     */
    newestWins?: boolean;
    /**
     * The proposal waits because only a person can
     * answer for it (`reverses_rule`, `named_rule`, a fact no check read). The
     * ladder must not hold this pair: `KEEP_INCUMBENT` tells nobody, and Approve
     * then takes the plain path, which leaves the rule the person just chose to
     * reverse serving beside its replacement.
     */
    awaitsPerson?: boolean;
    /**
     * `false` when the caller will settle the pair at once and tells the owner
     * itself if that fails (3a). Default: notify, as every writer has.
     */
    notify?: boolean;
  }
): Promise<{ conflictId: string; resolution: ConflictResolution } | null> {
  const { workspaceId, challengerRecommendationId, incumbentAtomId } = args;

  // Challenger must still be a live PENDING proposal - a race may have
  // approved/rejected it between detection and here (and a resolved rec must
  // never be re-routed).
  const challenger = await this.prisma.recommendation.findFirst({
    where: { id: challengerRecommendationId, workspaceId },
    select: {
      id: true,
      status: true,
      confidence: true,
      sourceType: true,
      provenance: true,
      uniqueUserCount: true,
      createdAt: true,
      sourceId: true,
      originatorId: true,
    },
  });
  if (!challenger || challenger.status !== RecommendationStatus.PENDING) {
    return null;
  }

  // Incumbent must still be an ACTIVE atom - a race may have archived it, in
  // which case there is no live conflict to record. A rule or, since 3c, a fact.
  const entityType = args.incumbentEntityType ?? ConflictEntityType.CONVENTION;
  const incumbent = await readActiveIncumbent(this.prisma, workspaceId, {
    entityType,
    id: incumbentAtomId,
  });
  if (!incumbent) return null;

  // Idempotency: one OPEN (unresolved) conflict per (rec, incumbent). The
  // PENDING-status guard above already blocks a *resolved* rec from producing a
  // new record, so `resolvedAt: null` here dedupes only genuine re-fires.
  const existing = await this.prisma.atomConflict.findFirst({
    where: {
      workspaceId,
      challengerRecommendationId,
      entityType,
      incumbentId: incumbent.id,
      resolvedAt: null,
    },
    select: { id: true },
  });
  if (existing) return null;

  // Incumbent's backing Recommendation signals (a hand-authored convention has
  // none → the ladder falls back to MEDIUM/tier-defaults, and its owner-lock
  // routes it regardless).
  const incumbentRec = incumbent.recommendationId
    ? await this.prisma.recommendation.findUnique({
        where: { id: incumbent.recommendationId },
        select: {
          confidence: true,
          sourceType: true,
          provenance: true,
          uniqueUserCount: true,
        },
      })
    : null;

  const incumbentSignals: AtomAdjudicationSignals = {
    atomId: incumbent.id,
    ownerId: incumbent.ownerId,
    autoProvisional: incumbent.autoProvisional,
    conventionSource: incumbent.source,
    confidence: incumbentRec?.confidence ?? null,
    sourceType: incumbentRec?.sourceType ?? null,
    provenance:
      (incumbentRec?.provenance as unknown as AtomProvenance | null) ?? null,
    corroboration: incumbentRec?.uniqueUserCount ?? 1,
    createdAt: incumbent.createdAt,
  };

  const challengerSignals: AtomAdjudicationSignals = {
    // No Convention yet - the pending rec id stands in for the (audit-only)
    // basis snapshot. A proposal has no steward, so the challenger is never
    // owner-locked; rung 1 only ever fires on the incumbent.
    atomId: `rec:${challenger.id}`,
    ownerId: null,
    autoProvisional: false,
    conventionSource: ConventionSource.CORRECTION,
    confidence: challenger.confidence,
    sourceType: challenger.sourceType,
    provenance:
      (challenger.provenance as unknown as AtomProvenance | null) ?? null,
    corroboration: challenger.uniqueUserCount,
    createdAt: challenger.createdAt,
  };

  const adjudication = adjudicate(incumbentSignals, challengerSignals);
  const { verdict, decidedBy, basis } = adjudication;

  // INCUMBENT_WINS is held (KEEP_INCUMBENT), but these pairs are never held,
  // since no queue reads a held row and the capture would be lost: a
  // human-filed pair, a neighbour pair (DUPLICATE / REFINES, which are not
  // opposed), a person's own words (`personStated`), an agent's "this is out
  // of date" (`AGENT`), and a pair the capture settles at once (`newestWins`).
  // The ladder's verdict is still recorded in `basis`.
  const routedToPerson =
    args.detector === ConflictDetector.HUMAN ||
    args.detector === ConflictDetector.AGENT ||
    args.personStated === true ||
    args.newestWins === true;
  const label = args.label ?? ConflictLabel.CONTRADICTS;
  // Born superseded: a challenger said before the rule it contradicts (an old
  // comment read after its later reversal) is not news. It is dismissed with
  // the pair recorded as settled, not held or routed. Machine-filed CONTRADICTS
  // pairs only, and only on two known source dates (`isBornSuperseded`).
  const bornSuperseded =
    !routedToPerson &&
    label === ConflictLabel.CONTRADICTS &&
    isBornSuperseded(incumbentSignals, challengerSignals, adjudication);
  const resolution =
    bornSuperseded ||
    (verdict === 'INCUMBENT_WINS' &&
      !routedToPerson &&
      args.awaitsPerson !== true &&
      label === ConflictLabel.CONTRADICTS)
      ? ConflictResolution.KEEP_INCUMBENT
      : ConflictResolution.ROUTED;

  const conflictData = {
    workspaceId,
    entityType,
    incumbentId: incumbent.id,
    challengerId: null,
    challengerRecommendationId: challenger.id,
    scopeLevel: incumbent.scopeLevel,
    spaceId: incumbent.spaceId,
    detector: args.detector ?? ConflictDetector.LLM,
    label,
    score: args.detectorScore ?? null,
    detectorModel: args.detectorModel ?? null,
    resolution,
    decidedBy,
    basis: {
      ...basis,
      humanApproved: false,
      ...(bornSuperseded ? { bornSuperseded: true } : {}),
      ...(args.personStated ? { personStated: true } : {}),
      ...(args.basisExtra ?? {}),
    } as unknown as Prisma.InputJsonValue,
  };

  if (bornSuperseded) {
    const conflictId = await this.recordBornSupersededTx({
      challengerId: challenger.id,
      stagedChunkId: challenger.sourceId,
      conflictData,
    });
    if (!conflictId) return null;
    logger.info(
      '[Recommendation] a challenger older than the rule it contradicts was superseded at birth',
      {
        workspaceId,
        conflictId,
        challengerRecommendationId: challenger.id,
        incumbentId: incumbent.id,
      }
    );
    return { conflictId, resolution };
  }

  // One open pair per old rule. Three
  // captures of the same reversal made three rows on /review; the newest now
  // stands for them, and the older machine-filed ones are folded into it.
  // A person's own words (a , a `wrong` reply, `personStated`) are never
  // folded: a newer agent claim must not hide one.
  const foldable =
    resolution === ConflictResolution.ROUTED &&
    label === ConflictLabel.CONTRADICTS &&
    args.detector !== ConflictDetector.HUMAN &&
    args.personStated !== true &&
    challenger.originatorId !== null;
  const conflict = foldable
    ? await this.prisma.$transaction(async (tx) => {
        const created = await tx.atomConflict.create({
          data: conflictData,
          select: { id: true },
        });
        const folded = await this.foldOlderOpenPairsTx(tx, {
          workspaceId,
          entityType,
          incumbentId: incumbent.id,
          survivorId: created.id,
          survivorChallengerId: challenger.id,
          originatorId: challenger.originatorId as string,
        });
        if (folded.length > 0) {
          await tx.atomConflict.update({
            where: { id: created.id },
            data: {
              basis: {
                ...(conflictData.basis as Record<string, unknown>),
                folded,
              } as unknown as Prisma.InputJsonValue,
            },
          });
        }
        return created;
      })
    : await this.prisma.atomConflict.create({
        data: conflictData,
        select: { id: true },
      });

  return { conflictId: conflict.id, resolution };
}

/**
 * Close the older open machine-filed pairs against the same old rule, now
 * that a newer proposal stands for them. Their proposals are dismissed as
 * `recordBornSupersededTx` dismisses a superseded one (no `resolvedById`: no
 * person decided it), and each pair records which one it was folded into.
 *
 * Only the same person's repeats, and only proposals held for nothing a person
 * must answer (`mayNewestWinsSettle`): a different person's pending rule, or one held
 * for a secret or a burst, is never dismissed by somebody else's
 * newer capture. Nothing is archived or goes live, so there is nothing to
 * Restore. Returns the folded conflict ids.
 */
export async function foldOlderOpenPairsTx(
  this: RecommendationService,
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    entityType: ConflictEntityType;
    incumbentId: string;
    survivorId: string;
    survivorChallengerId: string;
    originatorId: string;
  }
): Promise<string[]> {
  const open = await tx.atomConflict.findMany({
    where: {
      workspaceId: args.workspaceId,
      entityType: args.entityType,
      incumbentId: args.incumbentId,
      resolution: ConflictResolution.ROUTED,
      resolvedAt: null,
      label: ConflictLabel.CONTRADICTS,
      detector: { not: ConflictDetector.HUMAN },
      challengerRecommendationId: { not: null },
      id: { not: args.survivorId },
    },
    select: { id: true, challengerRecommendationId: true, basis: true },
  });
  const now = new Date();
  const folded: string[] = [];
  for (const row of open) {
    const basis = (row.basis ?? {}) as Record<string, unknown>;
    if (basis.personStated === true) continue;
    const recId = row.challengerRecommendationId;
    if (!recId || recId === args.survivorChallengerId) continue;
    const rec = await tx.recommendation.findFirst({
      where: {
        id: recId,
        status: RecommendationStatus.PENDING,
        originatorId: args.originatorId,
      },
      select: { sourceId: true, holdReason: true },
    });
    if (!rec || !mayNewestWinsSettle(rec.holdReason)) continue;
    const claimed = await tx.atomConflict.updateMany({
      where: { id: row.id, resolution: ConflictResolution.ROUTED },
      data: {
        resolution: ConflictResolution.KEEP_INCUMBENT,
        resolvedAt: now,
      },
    });
    if (claimed.count === 0) continue;
    await tx.atomConflict.update({
      where: { id: row.id },
      data: {
        basis: {
          ...basis,
          foldedInto: args.survivorId,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await tx.recommendation.updateMany({
      where: { id: recId, status: RecommendationStatus.PENDING },
      data: { status: RecommendationStatus.DISMISSED, resolvedAt: now },
    });
    await tx.convention.updateMany({
      where: { recommendationId: recId },
      data: { recommendationId: null },
    });
    if (rec.sourceId) {
      await tx.stagedMemoryChunk.updateMany({
        where: { id: rec.sourceId, discardedAt: null },
        data: { discardedAt: now, discardMode: 'superseded' },
      });
    }
    folded.push(row.id);
  }
  return folded;
}

/**
 * The born-superseded write: the challenger leaves the review queue
 * and the pair is recorded already settled, in one transaction, so neither
 * a dismissed row without its reason nor a settled pair with a live
 * challenger can be left behind.
 *
 * The same machine dismissal `supersedePendingSiblings` makes (no
 * `resolvedById`: no person decided it), and its staged chunk is discarded
 * as `superseded` the same way. The row keeps its provenance, so the
 * dismissed rule still says when it was written. Returns null when the
 * challenger was resolved by another call first.
 */
export async function recordBornSupersededTx(
  this: RecommendationService,
  args: {
    challengerId: string;
    stagedChunkId: string | null;
    conflictData: Prisma.AtomConflictUncheckedCreateInput;
  }
): Promise<string | null> {
  return this.prisma.$transaction(async (tx) => {
    const now = new Date();
    const claimed = await tx.recommendation.updateMany({
      where: { id: args.challengerId, status: RecommendationStatus.PENDING },
      data: { status: RecommendationStatus.DISMISSED, resolvedAt: now },
    });
    if (claimed.count === 0) return null;
    // Unlink any draft conventions under the dismissed rec (mirror `dismiss`).
    await tx.convention.updateMany({
      where: { recommendationId: args.challengerId },
      data: { recommendationId: null },
    });
    if (args.stagedChunkId) {
      await tx.stagedMemoryChunk.updateMany({
        where: { id: args.stagedChunkId, discardedAt: null },
        data: { discardedAt: now, discardMode: 'superseded' },
      });
    }
    const conflict = await tx.atomConflict.create({
      data: { ...args.conflictData, resolvedAt: now },
      select: { id: true },
    });
    return conflict.id;
  });
}
