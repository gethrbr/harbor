import type { RoutedConflict } from "./conflicts";
import type { Recommendation } from "./recommendations";

/** Draft rows already represented by a proposal in the same inbox, by link shape. */
export interface ClaimedDraftIds {
  /** Proposal ids - a DRAFT Convention points back with `recommendationId`. */
  proposalIds: Set<string>;
  memoryIds: Set<string>;
}

/**
 * Index the drafts these proposals own, so the inbox union can drop the duplicate
 * row. `/review` keeps the Recommendation and hides the draft: the proposal
 * carries the provenance, and approving it is what flips the draft to ACTIVE.
 *
 * Shared with the sidebar badge so the count and the list drop the same rows.
 */
export function claimedDraftIds(
  recommendations: Recommendation[],
): ClaimedDraftIds {
  const claimed: ClaimedDraftIds = {
    proposalIds: new Set(),
    memoryIds: new Set(),
  };
  for (const rec of recommendations) {
    claimed.proposalIds.add(rec.id);
    if (rec.fact) claimed.memoryIds.add(rec.fact.id);
  }
  return claimed;
}

/**
 * Proposals a routed conflict card already shows, as that card's challenger.
 *
 * A capture held against a live rule is both a pending Recommendation and the
 * challenger of a routed conflict. The card is the entry that survives, because
 * only it offers what the pair needs: keep both, keep one, or merge.
 *
 * Lives beside {@link claimedDraftIds}: the list and the badge drop the same rows.
 */
export function conflictClaimedProposalIds(
  conflicts: ReadonlyArray<RoutedConflict> | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const conflict of conflicts ?? []) {
    if (conflict.challenger.kind === "PROPOSAL") {
      ids.add(conflict.challenger.recommendationId);
    }
  }
  return ids;
}
