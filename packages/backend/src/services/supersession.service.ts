import {
  ConflictDetector,
  ConflictEntityType,
  ConflictLabel,
  ConflictResolution,
  ContextScopeLevel,
  ConventionSource,
  ConventionStatus,
  type Prisma,
} from '@prisma/client';

import { KG_CONFLICT_MODEL } from '@/lib/constants/kg-models';
import { conventionAtomKey } from '@/lib/kg/atom-keys';
import {
  adjudicate,
  type AtomAdjudicationSignals,
} from '@/lib/kg/conflict-adjudicator';
import type { AtomProvenance } from '@/lib/types/knowledge-graph';
import logger from '@/lib/utils/logger';

import { BaseService } from './base.service';
import type { ContradictionService, PairLabel } from './contradiction.service';
import { recordCaptureExaminations } from './reality-check.service';
import { serviceRegistry } from './service-registry';

const LANDED_CHALLENGER_SELECT = {
  id: true,
  workspaceId: true,
  body: true,
  category: true,
  ownerId: true,
  source: true,
  autoProvisional: true,
  createdAt: true,
  scopeLevel: true,
  spaceId: true,
  recommendationId: true,
} satisfies Prisma.ConventionSelect;

type LandedChallenger = Prisma.ConventionGetPayload<{
  select: typeof LANDED_CHALLENGER_SELECT;
}>;

/** One live rule that a newer live rule repeats, narrows or reverses. */
export interface LivePair {
  incumbentId: string;
  incumbentBody: string;
  label: PairLabel;
  score: number;
  confidence: number | null;
}

/**
 * The lane that answers "a decision that was cancelled or changed." The human
 * approve path never runs the semantic detector (only a same-category
 * Levenshtein narrow that rarely finds a candidate), so without this lane an
 * approved fact that reverses a standing rule would leave that rule served. A pair the classifier and its
 * subject check agree on settles at once for the rule a person just approved,
 * with Restore on the receipt, when the newest-wins bars allow it
 * (`settleFiledPair`). Otherwise it waits for a person, who is told.
 */
export class SupersessionService extends BaseService {
  /**
   * Run the incumbent direction for a fact that just landed, and queue one pair
   * per contradicted incumbent.
   *
   * Best-effort by contract. Every caller invokes this after its own
   * transaction has committed and wraps it in a `void`/`catch`: an approval that
   * succeeded must never be rolled back because a maintenance detector had a bad
   * day. Returns the conflicts it wrote so a gate can assert on them.
   */
  async recordSupersessionCandidates(args: {
    workspaceId: string;
    /** The Convention this approval created - the challenger, already ACTIVE. */
    challengerConventionId: string;
    /** What fired it, for the evidence sentence and the reality signal's corroboration rows. */
    signalRef?: string;
  }): Promise<Array<{ conflictId: string; incumbentId: string }>> {
    const { workspaceId, challengerConventionId } = args;

    const challenger = await this.loadChallenger(
      workspaceId,
      challengerConventionId
    );
    // Raced away (dismissed/archived between commit and this call) - nothing to
    // supersede with.
    if (!challenger) return [];

    const { incumbents, examined } = await this.detectPairs(challenger);

    // Coverage, for free: the classifier just looked at N live rules against a fact a
    // human vouched for, and the ones that came back clean are corroborations we
    // have already bought. Same recorder, same `conventionAtomKey` mapping trap
    // the reality signal documented (`gateNarrow` scores Convention rows, never atom ids).
    if (examined.length) {
      await recordCaptureExaminations({
        workspaceId,
        sourceLabel: 'an approved rule',
        signalRef: args.signalRef ?? challenger.id,
        examined: examined.map((e) => ({
          atomId: conventionAtomKey(e.conventionId),
          contradicted: e.contradicted,
        })),
      }).catch((error: unknown) => {
        logger.warn('[supersession] reality recording failed', {
          workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    if (incumbents.length === 0) return [];

    const challengerSignals = await this.signalsFor(challenger);

    const written: Array<{ conflictId: string; incumbentId: string }> = [];

    for (const incumbent of incumbents) {
      const conflict = await this.writeConflict({
        workspaceId,
        incumbentId: incumbent.id,
        challenger,
        challengerSignals,
        label: incumbent.label,
        score: incumbent.score,
        confidence: incumbent.confidence,
      }).catch((error: unknown) => {
        // One bad pair must not cost the others.
        logger.warn('[supersession] conflict write failed', {
          workspaceId,
          incumbentId: incumbent.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      if (!conflict) continue;
      written.push({
        conflictId: conflict.conflictId,
        incumbentId: conflict.incumbentId,
      });
      await this.settleOrTell(workspaceId, conflict);
    }

    if (written.length) {
      logger.info('[supersession] queued pairs for the owner', {
        workspaceId,
        challengerConventionId,
        pairs: written.length,
      });
    }
    return written;
  }

  /**
   * The capture-hold backfill - **the
   * pairs that went live before the capture hold existed.** Asks the same
   * detector as {@link recordSupersessionCandidates}, but for DUPLICATE and
   * REFINES too, and writes nothing: the sweep script prints these for a dry
   * run and hands them to {@link queueLivePairs} only on `--apply`.
   *
   * `excludeIds` is how the sweep visits each pair once: it walks rules oldest
   * first and excludes every rule newer than the challenger, so the newer rule
   * of a pair is always the challenger. It also records no reality
   * examinations: a backfill is not a new signal about the corpus.
   */
  async findLivePairs(args: {
    workspaceId: string;
    challengerConventionId: string;
    excludeIds?: string[];
  }): Promise<LivePair[]> {
    const { workspaceId, challengerConventionId } = args;
    const challenger = await this.loadChallenger(
      workspaceId,
      challengerConventionId
    );
    if (!challenger) return [];
    const { incumbents } = await this.detectPairs(challenger, {
      labels: ['CONTRADICTS', 'DUPLICATE', 'REFINES'],
      excludeIds: args.excludeIds,
    });
    return incumbents.map((i) => ({
      incumbentId: i.id,
      incumbentBody: i.body,
      label: i.label,
      score: i.score,
      confidence: i.confidence,
    }));
  }

  /** Writes what {@link findLivePairs} found, one ROUTED-or-held row per pair. */
  async queueLivePairs(args: {
    workspaceId: string;
    challengerConventionId: string;
    pairs: LivePair[];
  }): Promise<Array<{ conflictId: string; incumbentId: string }>> {
    const { workspaceId, challengerConventionId } = args;
    const challenger = await this.loadChallenger(
      workspaceId,
      challengerConventionId
    );
    if (!challenger || args.pairs.length === 0) return [];
    const challengerSignals = await this.signalsFor(challenger);
    const written: Array<{ conflictId: string; incumbentId: string }> = [];
    for (const pair of args.pairs) {
      const conflict = await this.writeConflict({
        workspaceId,
        incumbentId: pair.incumbentId,
        challenger,
        challengerSignals,
        label: pair.label,
        score: pair.score,
        confidence: pair.confidence,
      });
      if (!conflict) continue;
      written.push({
        conflictId: conflict.conflictId,
        incumbentId: conflict.incumbentId,
      });
    }
    return written;
  }

  /** A held pair needs nobody; a routed one settles, or a person is told. */
  private async settleOrTell(
    workspaceId: string,
    conflict: { conflictId: string; resolution: ConflictResolution }
  ): Promise<void> {
    const { conflictId, resolution } = conflict;
    if (resolution !== ConflictResolution.ROUTED) return;
    await import('./conflict-newest-wins.service')
      .then(({ settleFiledPair }) => settleFiledPair(workspaceId, conflictId))
      .catch((error: unknown) => {
        logger.warn('[supersession] a confirmed pair did not settle; routed', {
          workspaceId,
          conflictId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
  }

  private loadChallenger(
    workspaceId: string,
    challengerConventionId: string
  ): Promise<LandedChallenger | null> {
    return this.prisma.convention.findFirst({
      where: {
        id: challengerConventionId,
        workspaceId,
        status: ConventionStatus.ACTIVE,
      },
      select: LANDED_CHALLENGER_SELECT,
    });
  }

  private detectPairs(
    challenger: LandedChallenger,
    opts: { labels?: ReadonlyArray<PairLabel>; excludeIds?: string[] } = {}
  ): ReturnType<ContradictionService['detectSupersededIncumbents']> {
    return serviceRegistry
      .getContradictionService()
      .detectSupersededIncumbents({
        workspaceId: challenger.workspaceId,
        body: challenger.body,
        // Deliberately not `challenger.category`: the category filter makes the
        // lexical check blind (nearly all ACTIVE rules sit in `OTHER`), and a
        // reversal need not land in the same bucket as the rule it reverses.
        // The scope cascade is the real visibility boundary and still applies.
        category: null,
        target: {
          scopeLevel: challenger.scopeLevel ?? ContextScopeLevel.WORKSPACE,
          spaceId: challenger.spaceId,
        },
        // Never let a rule contradict itself: it is in the ACTIVE pool by now.
        excludeIds: [challenger.id, ...(opts.excludeIds ?? [])],
        labels: opts.labels,
      });
  }

  private async signalsFor(
    challenger: LandedChallenger
  ): Promise<AtomAdjudicationSignals> {
    const challengerRec = challenger.recommendationId
      ? await this.prisma.recommendation.findUnique({
          where: { id: challenger.recommendationId },
          select: {
            confidence: true,
            sourceType: true,
            provenance: true,
            uniqueUserCount: true,
          },
        })
      : null;

    return {
      atomId: challenger.id,
      ownerId: challenger.ownerId,
      autoProvisional: challenger.autoProvisional,
      conventionSource: challenger.source ?? ConventionSource.CORRECTION,
      confidence: challengerRec?.confidence ?? null,
      sourceType: challengerRec?.sourceType ?? null,
      provenance:
        (challengerRec?.provenance as unknown as AtomProvenance | null) ?? null,
      corroboration: challengerRec?.uniqueUserCount ?? 1,
      createdAt: challenger.createdAt,
    };
  }

  private async writeConflict(args: {
    workspaceId: string;
    incumbentId: string;
    challenger: {
      id: string;
      scopeLevel: ContextScopeLevel | null;
      spaceId: string | null;
    };
    challengerSignals: AtomAdjudicationSignals;
    label: PairLabel;
    score: number;
    confidence: number | null;
  }): Promise<{
    conflictId: string;
    incumbentId: string;
    resolution: ConflictResolution;
  } | null> {
    const { workspaceId, incumbentId, challenger } = args;

    const incumbent = await this.prisma.convention.findFirst({
      where: {
        id: incumbentId,
        workspaceId,
        status: ConventionStatus.ACTIVE,
      },
      select: {
        id: true,
        ownerId: true,
        autoProvisional: true,
        source: true,
        createdAt: true,
        recommendationId: true,
        scopeLevel: true,
        spaceId: true,
      },
    });
    if (!incumbent) return null;

    // Idempotency - one OPEN conflict per (incumbent, challenger). A re-fired
    // approval (outbox retry, a gate replay) must not stack duplicates in a queue
    // whose whole value is being single-digit.
    const existing = await this.prisma.atomConflict.findFirst({
      where: {
        workspaceId,
        incumbentId,
        challengerId: challenger.id,
        resolvedAt: null,
      },
      select: { id: true },
    });
    if (existing) return null;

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
      conventionSource: incumbent.source ?? ConventionSource.CORRECTION,
      confidence: incumbentRec?.confidence ?? null,
      sourceType: incumbentRec?.sourceType ?? null,
      provenance:
        (incumbentRec?.provenance as unknown as AtomProvenance | null) ?? null,
      corroboration: incumbentRec?.uniqueUserCount ?? 1,
      createdAt: incumbent.createdAt,
    };

    const { verdict, decidedBy, basis } = adjudicate(
      incumbentSignals,
      args.challengerSignals
    );

    // The same map the auto path uses (`recordAutoRoutedConflict`): a ladder that
    // says the incumbent wins is held rather than routed. Only a CONTRADICTS pair
    // may be held that way: a DUPLICATE or REFINES pair is two live rules served
    // side by side, so it always routes.
    const resolution =
      verdict === 'INCUMBENT_WINS' && args.label === 'CONTRADICTS'
        ? ConflictResolution.KEEP_INCUMBENT
        : ConflictResolution.ROUTED;

    const conflict = await this.prisma.atomConflict.create({
      data: {
        workspaceId,
        entityType: ConflictEntityType.CONVENTION,
        incumbentId: incumbent.id,
        // The supersession shape: the challenger is a Convention that is already live,
        // never a pending Recommendation. `challengerRecommendationId` stays null
        // and every reader must branch on which of the two is set.
        challengerId: challenger.id,
        challengerRecommendationId: null,
        scopeLevel: challenger.scopeLevel ?? ContextScopeLevel.WORKSPACE,
        spaceId: challenger.spaceId,
        detector: ConflictDetector.LLM,
        label: ConflictLabel[args.label],
        score: args.score,
        // Mirrors `conflict-classifier.ts`'s own default resolution so the
        // stamped column names the model that actually produced the verdict.
        // Reading the shared constant is what keeps the two from drifting -
        // this line held a hardcoded Haiku id through the move to OpenAI.
        detectorModel:
          process.env.KG_CONFLICT_CLASSIFIER_MODEL ?? KG_CONFLICT_MODEL.model,
        resolution,
        decidedBy,
        basis: {
          ...basis,
          humanApproved: false,
          // The supersession marker: the challenger of this conflict is live and being
          // served RIGHT NOW, which is what makes its queue row different from an
          // auto-path row (where the challenger is still a proposal).
          supersession: true,
          classifierConfidence: args.confidence,
        } as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });

    return { conflictId: conflict.id, incumbentId: incumbent.id, resolution };
  }
}
