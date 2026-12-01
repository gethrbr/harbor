import { useMemo } from "react";

import { claimedDraftIds, conflictClaimedProposalIds } from "./claimed-drafts";
import { useRoutedConflicts } from "./conflicts";
import { useConventions } from "./conventions";
import { useFacts } from "./facts";
import { useHeldHowToEdits } from "./how-tos";
import { useRecommendations } from "./recommendations";
import { suggestionRowCount } from "../../routes/app/context/_review/stack-look-alikes";
import { useDeferredTriageCount } from "../../stores/triage-deferred";

/**
 * How many items are waiting for a human call in `/context/review`.
 *
 * The sidebar badge renders on every route, so the count comes from one place
 * and agrees with the page it points at. Every hook here is React Query-cached
 * and shared with `/context/review`, so mounting the badge adds no extra fetch.
 *
 * It subtracts what the reviewer has already decided: `/review` defers batch
 * writes so they can be undone and hides the rows at once, so the count is the
 * work left to do whether or not a decided item's write has landed.
 */
export function useContextInboxCount(): number {
  return useContextInboxState().count;
}

/** The fields of a queue's read that say whether its count can be trusted. */
interface QueueRead {
  isLoading: boolean;
  isError: boolean;
  data: unknown;
}

export interface ContextInboxState {
  /** Rows waiting in `/review`, as `useContextInboxCount` returns. */
  count: number;
  /** A queue has not answered yet, so `count` is not the answer. */
  loading: boolean;
  /** A queue failed with nothing cached, so `count` is not the answer. */
  failed: boolean;
}

/**
 * The count, and whether to believe it.
 *
 * A bare number cannot say "not yet" or "failed". A badge can wait silently at
 * zero; a page that writes "Nothing to decide" cannot, so it reads this.
 */
export function useContextInboxState(): ContextInboxState {
  const deferred = useDeferredTriageCount();
  const recsRead = useRecommendations({ status: "PENDING" });
  const conventionsRead = useConventions({ status: "DRAFT" });
  const memoriesRead = useFacts({ status: "DRAFT" });
  // Routed conflicts ("needs your call") are the highest-urgency tier - count
  // them alongside pending suggestions rather than in a badge of their own.
  const conflictsRead = useRoutedConflicts();
  // An agent's how-to edit that waits for a person. The
  // server returns only those this viewer may decide, one row each.
  const heldHowTosRead = useHeldHowToEdits();
  const pendingRecs = recsRead.data;
  const draftConventions = conventionsRead.data;
  const draftMemories = memoriesRead.data;
  const routedConflicts = conflictsRead.data;

  // The union is de-duped the way `/review` de-dupes it. A connector-gated
  // candidate mints a pending Recommendation and the draft it points at, so a
  // raw sum counts one item twice. The page drops the draft and keeps the
  // proposal (`claimedDraftIds`); so does this.
  const claimed = claimedDraftIds(pendingRecs ?? []);
  const unclaimedDrafts =
    (draftConventions ?? []).filter(
      (c) =>
        !c.recommendationId || !claimed.proposalIds.has(c.recommendationId),
    ).length +
    (draftMemories ?? []).filter((m) => !claimed.memoryIds.has(m.id)).length;

  // Rows, not suggestions: `/review` draws a learning fanned out to several
  // Spaces as one row and look-alikes as one stack, so the same grouping runs
  // here. A stack opened with "Review one by one" is page state and still
  // counts as one. Memoised on the query data (referentially stable) because
  // stacking compares every pair of suggestions of a kind.
  const suggestionRows = useMemo(() => {
    // A proposal held against a live rule is shown once, as its conflict
    // card, so it is counted once: as the conflict, not again as a proposal.
    const heldByCard = conflictClaimedProposalIds(routedConflicts);
    return suggestionRowCount(
      (pendingRecs ?? []).filter((rec) => !heldByCard.has(rec.id)),
    );
  }, [pendingRecs, routedConflicts]);

  const waiting =
    suggestionRows +
    unclaimedDrafts +
    (routedConflicts?.length ?? 0) +
    (heldHowTosRead.data?.length ?? 0);

  const reads: QueueRead[] = [
    recsRead,
    conventionsRead,
    memoriesRead,
    conflictsRead,
    heldHowTosRead,
  ];
  return {
    // Clamped: the deferred write can land before this hook's queries refetch,
    // and a negative badge is a worse lie than a stale one. `deferred` is in
    // rows too (`recommendations.tsx#runBatchOn`).
    count: Math.max(0, waiting - deferred),
    loading: reads.some((read) => read.isLoading),
    // A failed refetch over cached data still has a count worth showing; only
    // a queue with nothing at all makes the sum a guess.
    failed: reads.some((read) => read.isError && read.data === undefined),
  };
}
