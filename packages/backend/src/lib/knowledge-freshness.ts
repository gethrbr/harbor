/**
 * Correctness-freshness scoring.
 *
 * The KG's other freshness signal (knowledge-decay.job + stalenessFactor) measures
 * *usage* erosion. This is the orthogonal *correctness* axis: how long since a
 * human last confirmed an ACTIVE atom is still true. It promotes the
 * `lastReviewedAt` stewardship stamp into a first-class verification state used by
 * the library chip, the workspace trust score, and the re-verify
 * digest. Pure + deterministic (takes `now`) so all three consumers, and
 * the frontend mirror in `app/lib/knowledge-freshness.ts`, agree.
 *
 * This is non-destructive: it flags, it never archives. Only an
 * explicit `expiresAt` retires an atom (the daily expiry sweep). A "needs_review"
 * atom stays fully ACTIVE and injectable - visible but flagged, never hidden.
 */

const DAY_MS = 86_400_000;

/**
 * Re-verify cadence (days). Today every `ConventionCategory` is engineering-
 * flavored and shares one quarterly cadence; this is the single tuning point where
 * a shorter cadence for compliance / policy categories slots in once the
 * taxonomy grows to carry them. Env-overridable for a workspace-wide dial.
 */
export const REVERIFY_CADENCE_DAYS = Number(
  process.env.KG_REVERIFY_CADENCE_DAYS ?? 90
);

export function reverifyCadenceDays(_category?: string | null): number {
  return REVERIFY_CADENCE_DAYS;
}

export type VerificationState = 'verified' | 'needs_review';

export interface FreshnessInput {
  /** The review stamp: null until a human explicitly re-verifies. */
  lastReviewedAt: Date | string | null;
  /** Approval is itself a verification, so it's the baseline when never reviewed. */
  createdAt: Date | string;
  category?: string | null;
}

export interface Freshness {
  state: VerificationState;
  /** ISO of the effective review baseline (`lastReviewedAt ?? createdAt`). */
  verifiedAt: string;
  /** Whole days since that baseline. */
  ageDays: number;
  cadenceDays: number;
  /** True once a human has explicitly re-verified (lastReviewedAt set). */
  explicitlyReviewed: boolean;
}

/**
 * Compute the verification state. `lastReviewedAt ?? createdAt` is the baseline -
 * a freshly-approved atom is implicitly verified (a human just approved it), so it
 * is never nagged until a full cadence has elapsed.
 */
export function computeFreshness(
  input: FreshnessInput,
  now: Date = new Date()
): Freshness {
  const explicitlyReviewed = input.lastReviewedAt != null;
  const baseline = new Date(input.lastReviewedAt ?? input.createdAt);
  const ageDays = Math.floor((now.getTime() - baseline.getTime()) / DAY_MS);
  const cadenceDays = reverifyCadenceDays(input.category);
  return {
    state: ageDays > cadenceDays ? 'needs_review' : 'verified',
    verifiedAt: baseline.toISOString(),
    ageDays,
    cadenceDays,
    explicitlyReviewed,
  };
}
