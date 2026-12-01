/**
 * correctness-freshness scoring.
 *
 * Frontend mirror of `packages/backend/src/lib/knowledge-freshness.ts` (kept in
 * lockstep). Drives the overdue-only library chip + the drawer verification stamp.
 * Pure date math; the baseline is `lastReviewedAt ?? createdAt` so a freshly-
 * approved atom is implicitly verified and never nagged until a full cadence.
 *
 * Flags only - never hides or archives an atom. "needs_review"
 * is a visible nudge on still-ACTIVE, still-injectable knowledge.
 */

const DAY_MS = 86_400_000;

/** Re-verify cadence (days). One quarterly cadence today; see the backend helper. */
export const REVERIFY_CADENCE_DAYS = 90;

export type VerificationState = "verified" | "needs_review";

export interface FreshnessInput {
  lastReviewedAt: string | null;
  createdAt: string;
  category?: string | null;
}

export interface Freshness {
  state: VerificationState;
  /** ISO of the effective baseline (lastReviewedAt ?? createdAt). */
  verifiedAt: string;
  ageDays: number;
  cadenceDays: number;
  explicitlyReviewed: boolean;
}

export function computeFreshness(
  input: FreshnessInput,
  now: Date = new Date(),
): Freshness {
  const explicitlyReviewed = input.lastReviewedAt != null;
  const baseline = new Date(input.lastReviewedAt ?? input.createdAt);
  const ageDays = Math.floor((now.getTime() - baseline.getTime()) / DAY_MS);
  return {
    state: ageDays > REVERIFY_CADENCE_DAYS ? "needs_review" : "verified",
    verifiedAt: baseline.toISOString(),
    ageDays,
    cadenceDays: REVERIFY_CADENCE_DAYS,
    explicitlyReviewed,
  };
}
