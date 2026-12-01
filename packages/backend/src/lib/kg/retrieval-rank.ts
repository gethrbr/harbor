// The retrieval rank, recorded at bundle granularity.
//
// A bundle index is not a rank. The always-on directive sits at index 0 of
// every bundle that serves it, so the top retrieved atom sits at index 1 and
// would be bucketed with ranks 2-3, while "rank 1" would be drawn from a
// different population. Likewise an ordinal is per-session and monotonic. Both
// look like ranks and neither is one.
//
// Nothing new is computed here. `buildContextForRun` already returns
// `selectionScores`, built as `[...alwaysOnAtoms.map(() => -1), ...selectedScores]`
// and parallel to `atomIds`. This persists that ranking so a measurement can
// read it instead of replaying the turn.

/**
 * The sentinel `buildContextForRun` writes into `selectionScores` for an atom
 * that was force-included rather than ranked (always-on / standing directive).
 *
 * Deliberately the same value the score array already uses. Two parallel arrays
 * that disagree about how they mark the same atom would quietly mis-bucket a
 * measurement.
 */
export const UNRANKED = -1;

/**
 * Per-atom rank for one bundle, parallel to `atomIds`.
 *
 * 0-based among the atoms that were actually ranked, in the order the greedy
 * selection produced them; `UNRANKED` (-1) for a force-included atom,
 * which has no rank and must never be pooled with atoms that do.
 *
 * Returns `[]`, never a guess, when `selectionScores` is absent or disagrees
 * with `atomCount`. An empty array means "this row carries no usable pairing":
 * pairing by index across a mismatch attaches one atom's rank to another's row,
 * and a fabricated datapoint is worse than a missing one.
 *
 * @param selectionScores parallel to `atomIds`; `-1` marks a force-include
 * @param atomCount `atomIds.length`, passed rather than inferred so a mismatch
 *   is detectable at all
 */
export function deriveRetrievalRanks(
  selectionScores: readonly number[] | undefined,
  atomCount: number
): number[] {
  if (selectionScores === undefined) return [];
  if (selectionScores.length !== atomCount) return [];

  const ranks: number[] = [];
  let nextRank = 0;
  for (const score of selectionScores) {
    if (score === UNRANKED) {
      ranks.push(UNRANKED);
      continue;
    }
    ranks.push(nextRank);
    nextRank += 1;
  }
  return ranks;
}

/**
 * Read one stored rank as the observation-layer feature: the 0-based rank, or
 * `null` when this atom has none.
 *
 * `null` is a result, not a gap. Two different things produce it and both mean
 * this axis cannot answer: an always-on atom was never ranked, and a row
 * written without a rank cannot be back-filled, because the served-set rows it
 * would need are pruned at 7 days. Bucketing either as rank 0 would rebuild the
 * confound this column exists to remove.
 */
export function retrievalRankOf(
  ranks: readonly number[] | undefined,
  index: number
): number | null {
  if (!ranks || index < 0 || index >= ranks.length) return null;
  const rank = ranks[index];
  if (rank === undefined || rank < 0) return null;
  return rank;
}
