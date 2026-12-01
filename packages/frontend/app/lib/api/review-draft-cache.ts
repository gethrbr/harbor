/**
 * The DRAFT half of `/review`'s optimism: one way to take draft rows out of the
 * two queues that serve them, and one way to put them back.
 *
 * Two callers drop drafts for two different reasons, and they must agree.
 * `inbox-batch.ts` drops the drafts a gesture TARGETED (the reviewer ticked the
 * draft row itself); `recommendations.ts` drops the drafts a proposal CLAIMED
 * (the reviewer ticked the proposal, and the draft was hidden underneath it -
 * see `claimedDraftIds`). Both write the same two caches under the same rule,
 * so the rule lives here rather than in two copies that drift.
 *
 * Only the `status: "DRAFT"` entries. `/knowledge` reads the same root
 * keys with no filter, and an approved draft is about to appear THERE as ACTIVE:
 * dropping it from that list would blank out the very row the write is creating.
 */
import type { QueryClient } from "@tanstack/react-query";

import { restoreRemovedRows } from "../utils/restore-removed-rows";

/** The list cache each draft family's `/review` queue is served from. */
export const DRAFT_QUEUE_CACHE = {
  convention: "conventions",
  memory: "facts",
} as const;

export type DraftFamily = keyof typeof DRAFT_QUEUE_CACHE;

export const DRAFT_FAMILIES = Object.keys(DRAFT_QUEUE_CACHE) as DraftFamily[];

/** Every root key a draft drop may write - what an in-flight GET must be cancelled on. */
export const DRAFT_QUEUE_KEYS: readonly string[] = DRAFT_FAMILIES.map(
  (family) => DRAFT_QUEUE_CACHE[family],
);

/** The two shapes the inbox's de-dupe reads off a draft row. */
export interface DraftQueueRow {
  readonly id: string;
  /** Only a Convention carries one; it points BACK at the proposal that owns it. */
  readonly recommendationId?: string | null;
}

/**
 * Filter every DRAFT-filtered list of `families` through `isGone`, and hand back
 * the way to put back exactly the rows it took (not the whole list as it was).
 *
 * A list nothing matched is left untouched rather than rewritten to an equal
 * copy: `setQueryData` hands every subscriber a new array either way, and a
 * gesture that touched no memories has no business re-rendering the memories queue.
 */
export function dropDraftRows(
  queryClient: QueryClient,
  workspaceId: string,
  families: readonly DraftFamily[],
  isGone: (family: DraftFamily, row: DraftQueueRow) => boolean,
): () => void {
  const snapshots: Array<
    [readonly unknown[], DraftQueueRow[], ReadonlySet<string>]
  > = [];
  for (const family of new Set(families)) {
    const entries = queryClient.getQueriesData<DraftQueueRow[]>({
      queryKey: [DRAFT_QUEUE_CACHE[family], workspaceId],
    });
    for (const [key, rows] of entries) {
      const filters = key[2] as { status?: string } | undefined;
      if (filters?.status !== "DRAFT" || !rows) continue;
      const kept = rows.filter((row) => !isGone(family, row));
      if (kept.length === rows.length) continue;
      const removed = new Set(
        rows.filter((row) => isGone(family, row)).map((row) => row.id),
      );
      snapshots.push([key, rows, removed]);
      queryClient.setQueryData(key, kept);
    }
  }
  return () => {
    for (const [key, rows, removed] of snapshots) {
      queryClient.setQueryData<DraftQueueRow[]>(key, (current) =>
        current ? restoreRemovedRows(current, rows, removed) : current,
      );
    }
  };
}
