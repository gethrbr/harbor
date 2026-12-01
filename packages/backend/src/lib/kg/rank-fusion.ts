// Reciprocal rank fusion for the two retrieval arms. Pure, DB-free, and
// deliberately small.
//
// Why ranks. Ranking by `max(cosine, idfCoverage)` mixes two numbers on scales
// that are not comparable:
//
//   - cosine falls with query length. A short query rarely clears a fixed
//     cosine bar, a long one nearly always does, though the corpus knows no
//     more about long questions.
//   - IDF coverage saturates. It is a weighted set-overlap fraction over a few
//     query terms, so many atoms land on the same handful of values and the
//     winner is decided by an incidental word.
//
// On a short turn the semantic arm goes quiet and the only surviving signal is
// the one that cannot sort. A rank is invariant to both corpus size and query
// length: arm A's third-best is arm A's third-best whether the cosines are 0.9
// or 0.3. Fusing by rank removes a calibration rather than replacing it.
//
// What this does not do: decide silence. Fusion orders whatever it is given, so
// an empty input stays empty and both arms empty still means the caller serves
// nothing. Silence is the caller's gate, which keeps this module from becoming
// another relevance floor.
//
// The two arms are not peers on this corpus: the semantic arm leading beats
// equal weight, and a lexical-first weighting is worse than either. The weight
// is where that asymmetry is expressed; see `getFusionSemanticWeight`.

/** The standard RRF damping. 60 is Cormack et al.'s value and needs no tuning:
 *  it only sets how steeply rank 1 beats rank 2 (1/61 vs 1/62 - gently), which
 *  is the whole point of fusing by rank rather than by score. */
export const RRF_K = 60;

interface FusionList {
  /** Atom ids, best first. Ties must be broken by the caller - a rank is a
   *  position, and two atoms cannot hold one. */
  readonly ids: readonly string[];
  /**
   * Relative say in the outcome. Defaults to 1, but the caller does not use
   * that default: equal weight ranks worse than letting the semantic arm lead.
   * See `getFusionSemanticWeight`.
   */
  readonly weight?: number;
}

/**
 * Reciprocal rank fusion over any number of ranked lists.
 *
 * Returns `atomId → score` in `(0, 1]`, normalised by the theoretical
 * maximum (top of every list) rather than by the observed one. Normalising to
 * the observed best would make the top candidate 1.0 on every query by
 * construction, which could not carry a threshold (see
 * `KG_EXPAND_MIN_SEED_RELEVANCE`'s comment). Here a lone rank-40 hit stays
 * small, and an atom both arms put first scores 1.
 *
 * An id absent from a list contributes nothing from it - no penalty, no
 * imputed rank. That is what lets an atom the lexical arm cannot see (it shares
 * no distinctive term) still win on the semantic arm alone.
 */
export function reciprocalRankFusion(
  lists: readonly FusionList[],
  k: number = RRF_K
): Map<string, number> {
  const out = new Map<string, number>();
  const totalWeight = lists.reduce((sum, l) => sum + (l.weight ?? 1), 0);
  if (totalWeight <= 0 || lists.length === 0) return out;
  // The score an atom would earn by sitting first in every list.
  const maxScore = totalWeight / (k + 1);

  for (const list of lists) {
    const weight = list.weight ?? 1;
    if (weight <= 0) continue;
    list.ids.forEach((id, index) => {
      // 1-based: rank 1 is the best, so the first entry earns w/(k+1).
      const contribution = weight / (k + index + 1);
      out.set(id, (out.get(id) ?? 0) + contribution);
    });
  }

  for (const [id, raw] of out) out.set(id, raw / maxScore);
  return out;
}

/**
 * Order ids by a numeric signal, best first, with a deterministic tie-break.
 *
 * Ties are common: IDF coverage saturates, so a dozen atoms routinely share a
 * value, and `Array.sort` on equal keys is implementation-ordered. An arbitrary
 * order inside a tie would make the fused ranking depend on manifest load
 * order. Ids break ties because they are stable and carry no ranking meaning of
 * their own.
 */
export function rankBy<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  scoreOf: (item: T) => number
): string[] {
  return items
    .map((item) => ({ id: idOf(item), score: scoreOf(item) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((entry) => entry.id);
}
