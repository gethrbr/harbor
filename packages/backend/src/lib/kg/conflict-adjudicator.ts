/**
 * Deterministic conflict adjudicator.
 *
 * Once the detector says two workspace rules contradict, this module decides which one
 * is canonical, with a pure, LLM-free ladder. The LLM only detects
 * (conflict-classifier.ts); deterministic code resolves (here).
 *
 * The ladder: the first rung that fires wins.
 *   1. certified / owner-lock: an owner-stewarded, non-provisional incumbent is
 *      never auto-overwritten; route it to its owner instead.
 *   2. authority / provenance: a materially higher-authority atom wins regardless
 *      of age (merged-PR-sourced > human-authored > chat/connector capture).
 *   3. confidence floor: a low-confidence challenger below the incumbent
 *      does not win by recency alone; hold the incumbent.
 *   4. corroboration: a fact backed by ≥2 independent sources needs more
 *      than a single contradictor to fall.
 *   5. valid-time recency, the tiebreak: newest *effective* fact wins.
 *
 * Every call emits a structured `basis` (the signal values and which rung fired)
 * so the decision can be re-run if a source's authority later changes.
 *
 * Pure and DB-free: callers translate their rows into `AtomAdjudicationSignals`,
 * so this module is testable as a truth table.
 */
import {
  ConflictDecider,
  ConventionSource,
  RecommendationConfidence,
  RecommendationSourceType,
} from '@prisma/client';

import { parseIsoTime, provenanceValidTime } from '@/lib/kg/valid-time';
import type { AtomProvenance } from '@/lib/types/knowledge-graph';

/** The per-atom signals the ladder reads. Callers space their rows into this. */
export interface AtomAdjudicationSignals {
  /** The atom's id (a Convention id today). */
  atomId: string;
  /** Non-null when a human stewards this rule; rung 1 protects it. */
  ownerId: string | null;
  /** Machine-inserted, decaying atoms are fair game for auto-supersession. */
  autoProvisional: boolean;
  /** How the Convention row itself was created (MANUAL is human-authored). */
  conventionSource: ConventionSource;
  /** Approval confidence from the backing Recommendation; null → treated as MEDIUM. */
  confidence: RecommendationConfidence | null;
  /** Capture channel from the backing Recommendation; drives the authority tier. */
  sourceType: RecommendationSourceType | null;
  /** Provenance JSON (PR/sha pointer + validAt/capturedAt valid-time), when present. */
  provenance: AtomProvenance | null;
  /** Independent-corroboration count (Recommendation.uniqueUserCount, ≥1). */
  corroboration: number;
  /** Ingestion time, the valid-time fallback when provenance has neither `validAt` nor `capturedAt`. */
  createdAt: Date;
}

/** Who the ladder picks. ROUTE_TO_OWNER defers to a human (rung 1). */
type LadderVerdict = 'CHALLENGER_WINS' | 'INCUMBENT_WINS' | 'ROUTE_TO_OWNER';

/** Per-side signal snapshot recorded in `basis` (re-runnable justification). */
interface AdjudicationSide {
  atomId: string;
  authorityTier: number;
  confidence: number;
  corroboration: number;
  /** ISO valid-time actually used by the recency rung. */
  validTime: string;
  ownerLocked: boolean;
}

/** Structured, replayable justification, not a log line. */
interface ConflictBasis {
  /** The ladder rung that decided the call. */
  step: ConflictDecider;
  incumbent: AdjudicationSide;
  challenger: AdjudicationSide;
  verdict: LadderVerdict;
  /**
   * What rungs 2-5 (authority/confidence/corroboration/recency) decide on the
   * merits, ignoring the rung-1 owner-lock defer. Equals `verdict` unless owner-lock
   * fired. Resolution telemetry compares a human's choice against it ("would the
   * ladder have kept the incumbent?"). On the human approve path every incumbent
   * is owner-locked, so `verdict` alone is always ROUTE_TO_OWNER.
   */
  substantiveVerdict: LadderVerdict;
  /** One-line human-readable explanation of why this rung fired. */
  reason: string;
}

interface AdjudicationResult {
  verdict: LadderVerdict;
  decidedBy: ConflictDecider;
  /** Merits winner (rungs 2–5), even when owner-lock routes the call. See ConflictBasis. */
  substantiveVerdict: LadderVerdict;
  basis: ConflictBasis;
}

/** Authority ordering (higher = more authoritative). Only 3 tiers, so any strict gap is material. */
function authorityTier(signals: AtomAdjudicationSignals): number {
  const prMerged =
    Boolean(signals.provenance?.pr) ||
    Boolean(signals.provenance?.sha) ||
    signals.sourceType === RecommendationSourceType.PR_REVIEW;
  if (prMerged) return 3;

  const humanAuthored =
    signals.conventionSource === ConventionSource.MANUAL ||
    signals.sourceType === RecommendationSourceType.MANUAL ||
    signals.sourceType === RecommendationSourceType.TASK;
  if (humanAuthored) return 2;

  return 1;
}

/** HIGH=3, MEDIUM=2, LOW=1; a missing confidence defaults to MEDIUM (matches capture default). */
function confidenceValue(confidence: RecommendationConfidence | null): number {
  switch (confidence) {
    case RecommendationConfidence.HIGH:
      return 3;
    case RecommendationConfidence.LOW:
      return 1;
    default:
      return 2;
  }
}

/**
 * Valid-time = when the fact became true. Prefer the source date
 * (`provenance.validAt`), then the read time `capturedAt`, then createdAt.
 */
function validTime(signals: AtomAdjudicationSignals): Date {
  // `provenance` is projected from untyped Json; `provenanceValidTime` honors
  // only a parseable ISO string, so a wrong-typed value falls back to ingestion
  // time instead of coercing to a bogus 1970 date.
  const fromSource = provenanceValidTime(signals.provenance);
  if (fromSource) return fromSource;
  // Guard the fallback too. A caller could hand us an invalid `createdAt` (e.g.
  // `new Date('garbage')`); `describe()` would then throw a RangeError from
  // `.toISOString()` before any verdict. Epoch 0 also keeps the recency rung
  // deterministic instead of NaN-comparing.
  return Number.isNaN(signals.createdAt.getTime())
    ? new Date(0)
    : signals.createdAt;
}

function isOwnerLocked(signals: AtomAdjudicationSignals): boolean {
  return signals.ownerId !== null && !signals.autoProvisional;
}

function describe(signals: AtomAdjudicationSignals): AdjudicationSide {
  return {
    atomId: signals.atomId,
    authorityTier: authorityTier(signals),
    confidence: confidenceValue(signals.confidence),
    corroboration: signals.corroboration,
    validTime: validTime(signals).toISOString(),
    ownerLocked: isOwnerLocked(signals),
  };
}

function buildResult(
  inc: AdjudicationSide,
  cha: AdjudicationSide,
  verdict: LadderVerdict,
  decidedBy: ConflictDecider,
  reason: string,
  substantiveVerdict: LadderVerdict
): AdjudicationResult {
  return {
    verdict,
    decidedBy,
    substantiveVerdict,
    basis: {
      step: decidedBy,
      incumbent: inc,
      challenger: cha,
      verdict,
      substantiveVerdict,
      reason,
    },
  };
}

/**
 * Rungs 2-5 only: the merits decision, ignoring the rung-1 owner-lock defer.
 * `substantiveVerdict` on each result equals its own `verdict` here; the full
 * `adjudicate` overrides `verdict` (but keeps this `substantiveVerdict`) when
 * owner-lock fires. Split out so the live decision and the resolution telemetry
 * share one ladder.
 */
function adjudicateSubstantive(
  incumbent: AtomAdjudicationSignals,
  challenger: AtomAdjudicationSignals,
  inc: AdjudicationSide,
  cha: AdjudicationSide
): AdjudicationResult {
  const decide = (
    verdict: LadderVerdict,
    decidedBy: ConflictDecider,
    reason: string
  ): AdjudicationResult =>
    buildResult(inc, cha, verdict, decidedBy, reason, verdict);

  // 2. Authority tier: a materially higher-authority atom wins regardless of age.
  if (inc.authorityTier !== cha.authorityTier) {
    const challengerWins = cha.authorityTier > inc.authorityTier;
    return decide(
      challengerWins ? 'CHALLENGER_WINS' : 'INCUMBENT_WINS',
      ConflictDecider.LADDER_AUTHORITY,
      `higher authority wins: challenger tier ${cha.authorityTier} vs incumbent tier ${inc.authorityTier}`
    );
  }

  // 3. Confidence floor: a low-confidence challenger below the incumbent does not
  //    win by recency; hold the incumbent as canonical.
  if (
    challenger.confidence === RecommendationConfidence.LOW &&
    cha.confidence < inc.confidence
  ) {
    return decide(
      'INCUMBENT_WINS',
      ConflictDecider.LADDER_CONFIDENCE,
      'challenger is LOW confidence and below the incumbent: hold, do not supersede on recency'
    );
  }

  // 4. Corroboration: a fact backed by ≥2 independent sources needs a
  //    better-corroborated contradictor to fall.
  if (inc.corroboration >= 2 && inc.corroboration > cha.corroboration) {
    return decide(
      'INCUMBENT_WINS',
      ConflictDecider.LADDER_CORROBORATION,
      `incumbent better corroborated (${inc.corroboration} vs ${cha.corroboration} sources)`
    );
  }
  if (cha.corroboration >= 2 && cha.corroboration > inc.corroboration) {
    return decide(
      'CHALLENGER_WINS',
      ConflictDecider.LADDER_CORROBORATION,
      `challenger better corroborated (${cha.corroboration} vs ${inc.corroboration} sources)`
    );
  }

  // 5. Valid-time recency (tiebreak): newest effective fact wins; ties → challenger.
  const challengerNewer =
    validTime(challenger).getTime() >= validTime(incumbent).getTime();
  return decide(
    challengerNewer ? 'CHALLENGER_WINS' : 'INCUMBENT_WINS',
    ConflictDecider.LADDER_RECENCY,
    challengerNewer
      ? 'challenger is the newer effective fact'
      : 'incumbent is the newer effective fact'
  );
}

/**
 * Adjudicate a contradiction between an existing (incumbent) atom and a new
 * (challenger) atom. Pure and deterministic: the same inputs always yield the
 * same verdict, decider, basis, and substantiveVerdict.
 *
 * `verdict` is the live decision (rung 1 owner-lock can override to ROUTE_TO_OWNER);
 * `substantiveVerdict` is always the rungs 2-5 merits winner.
 */
export function adjudicate(
  incumbent: AtomAdjudicationSignals,
  challenger: AtomAdjudicationSignals
): AdjudicationResult {
  const inc = describe(incumbent);
  const cha = describe(challenger);

  const substantive = adjudicateSubstantive(incumbent, challenger, inc, cha);

  // 1. Certified / owner-locked incumbent: never auto-overwrite; defer to a human.
  //    The merits winner is still carried in `substantiveVerdict` for telemetry.
  if (inc.ownerLocked) {
    return buildResult(
      inc,
      cha,
      'ROUTE_TO_OWNER',
      ConflictDecider.LADDER_CERTIFIED,
      'incumbent is owner-locked (owned and not provisional): route to owner, never auto-supersede',
      substantive.verdict
    );
  }

  return substantive;
}

/**
 * A challenger the incumbent had already replaced before we read it.
 *
 * A fact older in event time than the one it contradicts is born expired
 * instead of contending. A bulk import can read an old decision after its later
 * reversal, and the old one should not be treated as news.
 *
 * True only when both sides carry a source date (`provenance.validAt`), the
 * challenger's is strictly earlier, and the ladder keeps the incumbent on the
 * merits (`substantiveVerdict`, so an owner-lock does not hide the answer). An
 * older challenger that wins on authority, such as a merged PR against a chat
 * line, still contends.
 *
 * Only `validAt` is used, never the fallbacks `validTime` uses. Those are upper
 * bounds on when a fact was said: a read time, or a Convention's `createdAt`,
 * which is when it was approved. Good enough to break a tie, not to throw a
 * rule away unseen.
 */
export function isBornSuperseded(
  incumbent: AtomAdjudicationSignals,
  challenger: AtomAdjudicationSignals,
  result: AdjudicationResult
): boolean {
  if (result.substantiveVerdict !== 'INCUMBENT_WINS') return false;
  const challengerSaid = parseIsoTime(challenger.provenance?.validAt);
  const incumbentSaid = parseIsoTime(incumbent.provenance?.validAt);
  if (!challengerSaid || !incumbentSaid) return false;
  return challengerSaid.getTime() < incumbentSaid.getTime();
}

/**
 * Was a connector item said after the rule it reverses went live? Only then may
 * it replace that rule unattended.
 *
 * {@link isBornSuperseded}'s other half, and stricter on purpose. The item's
 * side is its `validAt`, when its message was written; an item with none is
 * never "newer". The rule's side is its `createdAt`, the time it went live,
 * which is the latest it can have been said. So true means the item was written
 * after the rule stood, and a backfill or first sync that reads old messages
 * cannot replace a newer rule: it waits for a person.
 */
export function isSaidAfterRuleStood(
  itemValidAt: unknown,
  ruleLiveSince: Date
): boolean {
  const itemSaid = parseIsoTime(itemValidAt);
  if (!itemSaid) return false;
  return itemSaid.getTime() > ruleLiveSince.getTime();
}
