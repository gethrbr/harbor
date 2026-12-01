/**
 * The two stale-rule queues: verification and pruning.
 *
 * The pruning lane is the only one that reaches the whole corpus: repo sensors
 * can only speak about atoms that name a file, while usage-and-time needs no repo.
 *
 * Keep the two lanes separate. Merging them with a first-writer-wins `Set`
 * silently drops rows from the verification lane.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { type ArchivedItem, useArchiveUndo } from "./archive-undo";
import api from "./axios";
import { archiveConvention, updateConvention } from "./conventions";
import { toastApiError } from "./error-toast";
import { archiveFact, updateFact } from "./facts";
import { useWorkspaceStore } from "../../stores/workspaces";

/**
 * Three-valued, and the third value is not zero.
 *
 * - `served` - the instrument saw it serve.
 * - `never_served` - the instrument was watching for this atom's whole life and
 *   never saw it. A fact.
 * - `not_measured` - the atom predates the instrument, or the instrument has
 *   never recorded anything here. Not a fact about the rule.
 *
 * Many rows are `not_measured`, so a UI must not render it as "0 uses".
 */
export type QueueServingState = "served" | "never_served" | "not_measured";

export type QueueKind = "CONVENTION" | "FACT";

export interface ContextQueueRow {
  id: string;
  kind: QueueKind;
  title: string;
  scopeLevel: string;
  /**
   * FE-2 - the scope's TARGET, so the surface can ask whether *this* reader may
   * act on *this* row. `null` on a WORKSPACE-scoped row.
   *
   * Without it the only available gate is "may this reader manage the
   * workspace?", which hides the verbs from someone who manages the Space acting on their own
   * space's rule - the one person most likely to know the answer.
   */
  spaceId: string | null;
  ageDays: number;
  lastReviewedAt: string | null;
  servingState: QueueServingState;
  /** `null` = never cited. Never coerce to an epoch date - it sorts to the top. */
  lastCitedAt: string | null;
  /** The sentence the backend permits this row to print. Rendered verbatim. */
  evidence: string;
  /**
   * `null` is EXPECTED and the row still renders.
   *
   * The owner digest filters `ownerId != null` because an email needs somebody
   * to mail. That is a DELIVERY constraint, and inheriting it here would hide
   * 47% of memories from the reader - an unowned rule
   * being, if anything, the more likely one to have gone stale.
   */
  ownerId: string | null;
  ownerName: string | null;
}

export interface ContextQueues {
  /** *Nobody has used this rule.* Ranked by staleness. */
  pruning: ContextQueueRow[];
  /** *This rule is used and nobody has re-checked it.* Newest-citation-first. */
  verification: ContextQueueRow[];
  instrument: {
    /**
     * When the serving instrument started watching. `null` = it never has.
     *
     * The window ships WITH the rows on purpose. *"Never served"* is only
     * ever a claim about a period something was watching; printing the verdict
     * without the window asks a reader to trust a measurement whose edges they
     * cannot see.
     */
    since: string | null;
  };
}

export function useContextQueues() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["context-queues", workspaceId],
    queryFn: async (): Promise<ContextQueues> => {
      const { data } = await api.get(
        `/workspaces/${workspaceId}/context/queues`,
      );
      return data.data as ContextQueues;
    },
    enabled: Boolean(workspaceId),
  });
}

/**
 * The lists each kind's write invalidates, so a verb acted from the queue is
 * visible on `/knowledge` without a reload - the two surfaces read the same
 * atoms through different queries.
 */
const LIST_KEYS: Record<QueueKind, string[]> = {
  CONVENTION: ["conventions", "convention-stats"],
  FACT: ["facts", "fact-stats"],
};

function useQueueWrite<TArgs>(
  run: (row: ContextQueueRow, args: TArgs) => Promise<unknown>,
  copy: {
    /** The success toast, or a call that says its own (Archive's, with Undo). */
    done: string | ((row: ContextQueueRow) => void);
    failed: string;
    /** The write in dev words, for the console line on a failure. */
    context: string;
  },
) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: ({ row, args }: { row: ContextQueueRow; args: TArgs }) =>
      run(row, args),
    onSuccess: (_data, { row }) => {
      // The queue itself FIRST - it is the list the reader is looking at,
      // and a verb whose row stays put reads as a verb that did nothing.
      queryClient.invalidateQueries({
        queryKey: ["context-queues", workspaceId],
      });
      for (const key of LIST_KEYS[row.kind]) {
        queryClient.invalidateQueries({ queryKey: [key, workspaceId] });
      }
      if (typeof copy.done === "string") toast.success(copy.done);
      else copy.done(row);
    },
    onError: (error) => toastApiError(copy.failed, error, copy.context),
  });
}

/**
 * "Still true" - stamp `lastReviewedAt` and leave the row in the corpus.
 *
 * Offered on the verification lane only. `lastReviewedAt` feeds
 * `computeFreshness`, which decides `needs_reverify`. The pruning lane uses
 * {@link useKeepQueueRow}: the same write, with different wording.
 */
export function useConfirmQueueRow() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQueueWrite<void>(
    (row) => {
      const lastReviewedAt = new Date().toISOString();
      if (row.kind === "CONVENTION")
        return updateConvention(workspaceId, row.id, { lastReviewedAt });
      return updateFact(workspaceId, row.id, { lastReviewedAt });
    },
    {
      done: "Confirmed. It stays, and the review clock restarts",
      failed: "Could not confirm it",
      context: "confirm queue row",
    },
  );
}

/**
 * "Keep" - the same write as {@link useConfirmQueueRow}, on the lane that
 * asks the other question.
 *
 * It exists for the wording. The verification lane asks "is this still true?";
 * the pruning lane asks "nobody has used this, keep it anyway?", so a "review
 * clock restarts" toast would not match. `queue-copy` gives `keep` its own
 * label and tooltip.
 */
export function useKeepQueueRow() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQueueWrite<void>(
    (row) => {
      const lastReviewedAt = new Date().toISOString();
      if (row.kind === "CONVENTION")
        return updateConvention(workspaceId, row.id, { lastReviewedAt });
      return updateFact(workspaceId, row.id, { lastReviewedAt });
    },
    {
      done: "Kept. It stays, and stops being suggested for retirement",
      failed: "Could not keep it",
      context: "keep queue row",
    },
  );
}

const ARCHIVED_KIND: Record<QueueKind, ArchivedItem["kind"]> = {
  CONVENTION: "rule",
  FACT: "memory",
};

/**
 * "Retire" (labelled Archive): archive the atom so it stops being served.
 *
 * Reversible, and the toast says so with its Undo, which puts the row back
 * live with the review date it had (`archive-undo.ts`), so it returns to this
 * queue rather than counting as reviewed. Never the word *delete*.
 */
export function useRetireQueueRow() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const announceArchived = useArchiveUndo();

  return useQueueWrite<void>(
    (row) => {
      if (row.kind === "CONVENTION")
        return archiveConvention(workspaceId, row.id);
      return archiveFact(workspaceId, row.id);
    },
    {
      // Both queues list live atoms only, so Undo puts it back ACTIVE.
      done: (row) =>
        announceArchived([
          {
            kind: ARCHIVED_KIND[row.kind],
            id: row.id,
            status: "ACTIVE",
            lastReviewedAt: row.lastReviewedAt,
          },
        ]),
      failed: "Could not archive it",
      context: "retire queue row",
    },
  );
}
