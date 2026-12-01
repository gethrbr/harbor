// Shared pieces of the review queue: its errors, how a conflict is settled, and the limits it reads under.

import {
  ConflictEntityType,
  ConflictResolution,
  LearningKind,
  Prisma,
  RecommendationType,
} from '@prisma/client';
import type { AtomConflict } from '@prisma/client';

export const SIMILARITY_THRESHOLD = 0.8;

/**
 * Thrown inside `applyApprovedConventionTx` when the atomic
 * PENDING→APPROVED claim finds the recommendation already resolved (a
 * concurrent human Approve, an emergence fire, or a retried auto-promote won
 * the race). It rolls the transaction back so no SECOND ACTIVE Convention (and
 * no duplicate CONVENTION_UPSERT) is written. Callers translate it: the auto
 * path returns `null` (idempotent), the human path surfaces the same 404 as its
 * out-of-tx pre-check.
 */
export class RecommendationAlreadyResolvedError extends Error {
  constructor(public readonly recommendationId: string) {
    super(`Recommendation ${recommendationId} is no longer PENDING`);
    this.name = 'RecommendationAlreadyResolvedError';
  }
}

/**
 * Thrown inside `resolveConflictTx` when an in-tx
 * guard finds the world moved after the out-of-tx read: a concurrent resolve
 * already claimed the conflict (Guard A `count===0`), or the incumbent was
 * archived out from under a KEEP_CHALLENGER (Guard C `count===0`). It rolls the
 * whole tx back (no duplicate winner, no orphan propagation). `resolveRoutedConflict`
 * translates it: re-read the now-fresh conflict and return the idempotent 200 if it
 * was resolved with the same action, else surface 409.
 */
export class StaleConflictError extends Error {
  constructor(public readonly conflictId: string) {
    super(`Conflict ${conflictId} changed under resolution`);
    this.name = 'StaleConflictError';
  }
}

/**
 * The owner actions on a routed conflict.
 *
 * `MERGE` - The first three
 * can only pick a WINNER, and the pair in front of an owner is usually two
 * half-right rules whose union is the rule the workspace actually holds. Without
 * this arm that outcome cost three unlinked acts (pick a half here, hand-write
 * the union in `/context/rules`, archive the loser from the table) - which
 * leaves the retirement receipt pointing at a rule the owner already considers
 * half-wrong, and sends the propagation rail's "a fact you used was corrected"
 * receipt to the same place.
 */
export type ResolveConflictAction =
  | 'KEEP_CHALLENGER'
  | 'KEEP_INCUMBENT'
  | 'KEEP_BOTH'
  | 'MERGE';

/**
 * Owner action → the terminal `ConflictResolution` it writes. `KEEP_BOTH` is the
 * "false alarm - these don't actually conflict" escape hatch (detector over-flag);
 * it keeps BOTH rules and records `basis.falsePositive` for detector-quality telemetry.
 *
 * `MERGE` maps to its OWN value and must never be folded into
 * `KEEP_CHALLENGER`: this map is exactly what `idempotentOrConflict` compares a
 * stored resolution against, so sharing a value would make a later genuine
 * `KEEP_CHALLENGER` replay return an idempotent 200 for an archive that never
 * happened. the `MERGED` enum comment in `schema.prisma`.
 */
export const TARGET_RESOLUTION: Record<
  ResolveConflictAction,
  ConflictResolution
> = {
  KEEP_CHALLENGER: ConflictResolution.KEEP_CHALLENGER,
  KEEP_INCUMBENT: ConflictResolution.KEEP_INCUMBENT,
  KEEP_BOTH: ConflictResolution.BOTH_KEPT,
  MERGE: ConflictResolution.MERGED,
};

/**
 * The `AtomRetirement.signalKind` a supersession receipt is filed under.
 * A distinct class from the reality signal's `repo_push` / `capture_examination`, so the
 * receipt table's `(workspace, atom, signalKind)` key lets a rule that was
 * retired by a push ALSO carry the story of a supersession without one
 * overwriting the other.
 */
export const SUPERSESSION_SIGNAL_KIND = 'approved_fact';

/**
 * The receipt sentence: a FACT the reader can check, never a summary. It
 * quotes the rule that won, because "why is this gone" is answered by the thing
 * that replaced it and by nothing else.
 */
export function supersessionEvidence(args: {
  action: ResolveConflictAction;
  /**
   * The body of the rule that won: the challenger on the keep arms, and the
   * merged rule on `MERGE`, where neither original won.
   */
  challengerBody: string;
  conflictId: string;
  /** 3a - the person whose own correction replaced the rule, by name. */
  correctedBy?: string;
  /**
   * Harbor's own policy settled it, with no reviewer between: who wrote the
   * newer rule, as the sentence should name them ("Dana's agent").
   */
  newestWinsBy?: string;
}): string {
  const quoted = args.challengerBody.slice(0, 240).replace(/\s+/g, ' ').trim();
  const ellipsis = args.challengerBody.length > 240 ? '…' : '';
  if (args.correctedBy !== undefined) {
    return `${args.correctedBy} corrected it, and the rule now served is: "${quoted}${ellipsis}"`;
  }
  // Not "a reviewer chose it", since nobody did. The sentence says what
  // happened, and the Restore button beside it is the person's say.
  if (args.newestWinsBy !== undefined) {
    return args.action === 'KEEP_CHALLENGER'
      ? `A newer rule from ${args.newestWinsBy} replaced it, and the rule now served is: "${quoted}${ellipsis}"`
      : `Retired as a repeat of the standing rule, which is still served: "${quoted}${ellipsis}"`;
  }
  if (args.action === 'MERGE') {
    return `Merged with the rule it was flagged against, into one a reviewer wrote in place of both: "${quoted}${ellipsis}"`;
  }
  return args.action === 'KEEP_CHALLENGER'
    ? `Superseded by a newer approved rule a reviewer chose over it: "${quoted}${ellipsis}"`
    : `Retired in favour of the standing rule a reviewer chose over it, after this rule was flagged as contradicting it: "${quoted}${ellipsis}"`;
}

/**
 * What a settle writes onto `basis` about who decided. A reviewer's click is
 * `humanApproved`; a newest-wins settle is not, and says what it was instead,
 * so the rubber-stamp telemetry and the receipt page never count
 * Harbor's own policy as a person's decision.
 */
export function settledBasis(
  action: ResolveConflictAction,
  newestWins: boolean | undefined
): { humanApproved: boolean; ownerAction: ResolveConflictAction } & Partial<{
  newestWins: true;
}> {
  return newestWins === true
    ? { humanApproved: false, ownerAction: action, newestWins: true }
    : { humanApproved: true, ownerAction: action };
}

/** Cap the routed-conflict inbox read - the queue is single-digit by design. */
export const MAX_ROUTED_CONFLICTS = 50;

/** Cap the per-session "a fact you used was corrected" receipt read. */
export const MAX_SESSION_CORRECTIONS = 20;

/**
 * Rubber-stamp telemetry: a class needs this many real-conflict decisions before its
 * accept ratio is trustworthy, so a lone 1-of-1 "100% accept" is never flagged as
 * rubber-stamping. Accept ratio at/above the threshold on a real sample = the signal.
 */
export const RUBBER_STAMP_MIN_SAMPLE = 8;
export const RUBBER_STAMP_ACCEPT_RATIO = 0.95;

/**
 * `RecommendationType` → `LearningKind` for the four Convention-family types that
 * land on the Convention activation path (mirrors the inline map in
 * `approveConvention`). Any other type falls back to CONVENTION so a winner
 * Convention is never minted with a null kind.
 */
export function recommendationTypeToLearningKind(
  type: RecommendationType
): LearningKind {
  switch (type) {
    case RecommendationType.PATTERN:
      return LearningKind.PATTERN;
    case RecommendationType.GOTCHA:
      return LearningKind.GOTCHA;
    default:
      return LearningKind.CONVENTION;
  }
}

/**
 * Stamps a rule a person chose to keep in a conflict as reviewed, so its author
 * cannot take it back alone. A settle by policy (`newestWins`) is nobody's
 * decision and stamps nothing.
 */
export async function stampKeptRulesReviewed(
  tx: Prisma.TransactionClient,
  conflict: AtomConflict,
  keptIds: string[]
): Promise<void> {
  const where = {
    id: { in: keptIds },
    workspaceId: conflict.workspaceId,
  };
  const data = { lastReviewedAt: new Date() };
  if (conflict.entityType === ConflictEntityType.FACT) {
    await tx.fact.updateMany({ where, data });
  } else if (conflict.entityType === ConflictEntityType.CONVENTION) {
    await tx.convention.updateMany({ where, data });
  }
}
