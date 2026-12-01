/**
 * The inbox's one batch writer: one fan-out, one invalidation, one sentence.
 *
 * A selection can mix pending `Recommendation`s, draft conventions and
 * memories, and held how-to edits, and the families do not share an endpoint.
 * Recommendations and draft approvals use bulk routes; draft dismissals and
 * how-to edits are one request per row. A draft's dismiss issues the same
 * DELETE as the single row, so batch and single cannot drift apart.
 *
 * This is the only place that fans an inbox gesture out.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { sendKeepalive } from "./axios";
import {
  mergeBatches,
  settleAll,
  summarizeBatch,
  type SettledBatch,
} from "./batch";
import {
  archiveConvention,
  bulkUpdateConventionStatus,
  conventionBulkStatusPath,
  conventionPath,
  updateConvention,
  type ContextScopeLevel,
} from "./conventions";
import { describeApiError } from "./error-message";
import { ERROR_TOAST_MS } from "./error-toast";
import {
  archiveFact,
  bulkUpdateFactStatus,
  factBulkStatusPath,
  factPath,
  updateFact,
} from "./facts";
import {
  decideHowToRevision,
  heldHowToEditsKey,
  howToDecisionPath,
  invalidateHowTos,
  type HeldHowToEdit,
} from "./how-tos";
import {
  BULK_APPROVE_CHUNK,
  BULK_DISMISS_CHUNK,
  bulkApprovePath,
  bulkApproveRecommendations,
  bulkDismissPath,
  bulkDismissRecommendations,
  cancelInboxReads,
  dismissRecommendation,
  dropFromInboxCaches,
  invalidateInboxCaches,
  type ApproveParams,
} from "./recommendations";
import {
  DRAFT_QUEUE_CACHE,
  type DraftFamily,
  dropDraftRows,
} from "./review-draft-cache";
import { useTriageDeferredStore } from "../../stores/triage-deferred";
import { useWorkspaceStore } from "../../stores/workspaces";

export type InboxFamily = "recommendation" | "convention" | "memory";

/**
 * A row whose scope the reviewer changed with the inbox's `Space ▾` before
 * approving it.
 *
 * It leaves the id-only arrays on purpose. `bulk-status` carries a status
 * and nothing else, so a retargeted row taking that route would be written at
 * the scope it was captured with and the reviewer's pick would vanish with no
 * error - a silent widening, arriving through the batch
 * door. A scoped row is written one at a time, through the same endpoint the
 * inline editor's Approve uses, and it carries both fields: a `spaceId`
 * without a `scopeLevel` is the widening itself.
 */
export interface ScopedTarget {
  readonly family: InboxFamily;
  readonly id: string;
  readonly scopeLevel: ContextScopeLevel;
  readonly spaceId: string | null;
}

/**
 * A held how-to edit (Review's "Version 2 waits because it adds a link.").
 *
 * Its own arm rather than a `ScopedTarget`: a how-to always lives in a Space,
 * so the reviewer's pick is a Space id and never a scope level, and it moves
 * the page as the edit goes live.
 */
export interface HowToRevisionTarget {
  readonly howToId: string;
  readonly version: number;
  /** Approve only: the Space the reviewer picked, when not the page's own. */
  readonly spaceId?: string;
}

/** What a selection resolves to, per family. Empty arrays are skipped. */
export interface InboxBatchTargets {
  readonly recommendationIds: readonly string[];
  readonly conventionIds: readonly string[];
  readonly memoryIds: readonly string[];
  /** Rows carrying a reviewer-chosen scope; never merged into the arrays above. */
  readonly scoped: readonly ScopedTarget[];
  readonly howToRevisions: readonly HowToRevisionTarget[];
}

export interface InboxBatchInput {
  readonly targets: InboxBatchTargets;
  /**
   * The sonner id of the batch's own toast. The caller opens one when the undo
   * window starts (*"Approving 19 - Undo"*) and the outcome REPLACES it, so one
   * gesture keeps one toast instead of stacking an intent above a result.
   */
  readonly toastId?: string;
}

export function countTargets(targets: InboxBatchTargets): number {
  return (
    targets.recommendationIds.length +
    targets.conventionIds.length +
    targets.memoryIds.length +
    targets.scoped.length +
    targets.howToRevisions.length
  );
}

async function approveTargets(
  workspaceId: string,
  targets: InboxBatchTargets,
): Promise<SettledBatch> {
  const parts: SettledBatch[] = [];

  // Recommendations use the bulk route, which walks the rows one at a time
  // (concurrent approvals contend for a workspace row lock) and answers per row.
  // Retargeted ones go in the same request (see `scoped`), because the
  // endpoint takes `scopeLevel`/`spaceId` per item.
  const recommendationItems: ApproveParams[] = [
    ...targets.recommendationIds.map((recommendationId) => ({
      recommendationId,
    })),
    ...targets.scoped
      .filter((t) => t.family === "recommendation")
      .map((t) => ({
        recommendationId: t.id,
        scopeLevel: t.scopeLevel,
        ...(t.spaceId ? { spaceId: t.spaceId } : {}),
      })),
  ];
  if (recommendationItems.length > 0) {
    parts.push(
      await bulkApproveRecommendations(workspaceId, recommendationItems),
    );
  }
  // One request for N rows, and its permission check is per distinct scope -
  // all-or-nothing, so a rejection counts the whole family as failed rather
  // than pretending to a per-row verdict the endpoint does not give.
  if (targets.conventionIds.length > 0) {
    parts.push(
      await familyBatch(targets.conventionIds.length, () =>
        bulkUpdateConventionStatus(
          workspaceId,
          [...targets.conventionIds],
          "ACTIVE",
        ),
      ),
    );
  }
  if (targets.memoryIds.length > 0) {
    parts.push(
      await familyBatch(targets.memoryIds.length, () =>
        bulkUpdateFactStatus(workspaceId, [...targets.memoryIds], "ACTIVE"),
      ),
    );
  }
  // Recommendations were folded into the bulk request above; what is left here
  // is the other families, whose retargeted rows still go one at a time
  // through the endpoint their inline editor uses.
  const scopedRest = scopedNonRecommendations(targets);
  if (scopedRest.length > 0) {
    parts.push(
      await settleAll(
        scopedRest.map((target) => () => approveScoped(workspaceId, target)),
      ),
    );
  }
  // No bulk route: each edit is the request its row's own Approve sends, and
  // each settles alone, so one stale edit (409) does not fail the others.
  if (targets.howToRevisions.length > 0) {
    parts.push(
      await settleAll(
        targets.howToRevisions.map(
          (target) => () =>
            decideHowToRevision(
              workspaceId,
              target.howToId,
              target.version,
              "approve",
              target.spaceId,
            ),
        ),
      ),
    );
  }

  return mergeBatches(parts);
}

/**
 * A retargeted row that is not a recommendation.
 *
 * The family is excluded at the type level, so `approveScoped` below has no
 * recommendation arm. Recommendations carry their scope on the bulk request.
 */
type ScopedApproveTarget = ScopedTarget & {
  readonly family: Exclude<InboxFamily, "recommendation">;
};

/**
 * The retargeted rows that still need a request of their own.
 *
 * Recommendations are excluded because they ride on the bulk request in both
 * verbs; the predicate is what lets the callers below stay type-safe without
 * each re-deriving the same narrowing.
 */
function scopedNonRecommendations(
  targets: InboxBatchTargets,
): ScopedApproveTarget[] {
  return targets.scoped.filter(
    (t): t is ScopedApproveTarget => t.family !== "recommendation",
  );
}

/** One retargeted row, written at the scope the reviewer picked. */
function approveScoped(
  workspaceId: string,
  target: ScopedApproveTarget,
): Promise<unknown> {
  const { id, scopeLevel, spaceId } = target;
  switch (target.family) {
    case "convention":
      return updateConvention(workspaceId, id, {
        status: "ACTIVE",
        scopeLevel,
        spaceId,
      });
    case "memory":
      return updateFact(workspaceId, id, {
        status: "ACTIVE",
        scopeLevel,
        spaceId,
      });
  }
}

/**
 * Every recommendation id a batch touches, in one list: the retargeted rows
 * folded in with the plain ones.
 *
 * Two callers, and the fold is right for both. A dismiss discards the
 * row, so where it would have landed is irrelevant; the optimistic drop
 * takes the row off the queue, and a retargeted row leaves it exactly like any
 * other. Only the approve request has to keep the scope, and that one builds its
 * own list (`approveTargets`) precisely because the pick must ride along.
 */
function recommendationIdsIn(targets: InboxBatchTargets): string[] {
  return [
    ...targets.recommendationIds,
    ...targets.scoped
      .filter((t) => t.family === "recommendation")
      .map((t) => t.id),
  ];
}

async function dismissTargets(
  workspaceId: string,
  targets: InboxBatchTargets,
): Promise<SettledBatch> {
  const parts: SettledBatch[] = [];

  // Recommendations use the bulk route: `RecommendationService.dismiss` takes
  // the `Workspace.contextVersion` row lock inside its own transaction, so
  // concurrent calls would contend. The route walks the rows one at a time and
  // still answers per row.
  const recommendationIds = recommendationIdsIn(targets);
  if (recommendationIds.length > 0) {
    parts.push(
      await bulkDismissRecommendations(workspaceId, recommendationIds),
    );
  }

  // The other families keep their per-row DELETE. Deliberately the SAME
  // request the single row issues (see the table at the top of this file) rather
  // than the cheaper `bulk-status ARCHIVED`, so batch and single cannot drift
  // into two different writes of the same verb.
  const scopedRest = scopedNonRecommendations(targets);
  const perRow = [
    ...targets.conventionIds.map(
      (id) => () => archiveConvention(workspaceId, id),
    ),
    ...targets.memoryIds.map((id) => () => archiveFact(workspaceId, id)),
    ...scopedRest.map((target) => () => dismissScoped(workspaceId, target)),
    // A held how-to edit's Dismiss is its row's Decline.
    ...targets.howToRevisions.map(
      (target) => () =>
        decideHowToRevision(
          workspaceId,
          target.howToId,
          target.version,
          "reject",
        ),
    ),
  ];
  if (perRow.length > 0) parts.push(await settleAll(perRow));

  return mergeBatches(parts);
}

function dismissScoped(
  workspaceId: string,
  target: ScopedTarget,
): Promise<unknown> {
  switch (target.family) {
    case "recommendation":
      return dismissRecommendation(workspaceId, target.id);
    case "convention":
      return archiveConvention(workspaceId, target.id);
    case "memory":
      return archiveFact(workspaceId, target.id);
  }
}

/**
 * Write a batch that is being interrupted by the page going away, because
 * `/review` holds a gesture for an undo window before writing.
 *
 * Every request is fire-and-forget: the caller is inside `pagehide`, with no
 * render or retry left. It mirrors `approveTargets` / `dismissTargets`; a family
 * that gains a route there needs an arm here too. Not wired to
 * `visibilitychange`, which fires on a tab switch and would end the undo window.
 */
export function flushInboxBatchOnUnload(
  verb: "approve" | "dismiss",
  workspaceId: string,
  targets: InboxBatchTargets,
): void {
  if (!workspaceId || countTargets(targets) === 0) return;

  if (verb === "dismiss") {
    const recommendationIds = recommendationIdsIn(targets);
    // One request per chunk, all fired at once. The sequencing that matters is
    // the SERVER's (it walks the rows one at a time inside each request); there
    // is no time left here to await one chunk before starting the next.
    for (let i = 0; i < recommendationIds.length; i += BULK_DISMISS_CHUNK) {
      sendKeepalive("POST", bulkDismissPath(workspaceId), {
        recommendationIds: recommendationIds.slice(i, i + BULK_DISMISS_CHUNK),
      });
    }
    for (const id of targets.conventionIds) {
      sendKeepalive("DELETE", conventionPath(workspaceId, id));
    }
    for (const id of targets.memoryIds) {
      sendKeepalive("DELETE", factPath(workspaceId, id));
    }
    for (const target of scopedNonRecommendations(targets)) {
      sendKeepalive("DELETE", pathForScopedFamily(workspaceId, target));
    }
    for (const target of targets.howToRevisions) {
      sendKeepalive(
        "POST",
        howToDecisionPath(
          workspaceId,
          target.howToId,
          target.version,
          "reject",
        ),
      );
    }
    return;
  }

  const items: ApproveParams[] = [
    ...targets.recommendationIds.map((recommendationId) => ({
      recommendationId,
    })),
    ...targets.scoped
      .filter((t) => t.family === "recommendation")
      .map((t) => ({
        recommendationId: t.id,
        scopeLevel: t.scopeLevel,
        ...(t.spaceId ? { spaceId: t.spaceId } : {}),
      })),
  ];
  for (let i = 0; i < items.length; i += BULK_APPROVE_CHUNK) {
    sendKeepalive("POST", bulkApprovePath(workspaceId), {
      items: items.slice(i, i + BULK_APPROVE_CHUNK),
    });
  }
  if (targets.conventionIds.length > 0) {
    sendKeepalive("PATCH", conventionBulkStatusPath(workspaceId), {
      ids: [...targets.conventionIds],
      status: "ACTIVE",
    });
  }
  if (targets.memoryIds.length > 0) {
    sendKeepalive("PATCH", factBulkStatusPath(workspaceId), {
      ids: [...targets.memoryIds],
      status: "ACTIVE",
    });
  }
  // The retargeted rows carry BOTH fields or neither - a `spaceId` without a
  // `scopeLevel` is the silent widening `ScopedTarget`'s docstring names.
  for (const target of scopedNonRecommendations(targets)) {
    sendKeepalive("PATCH", pathForScopedFamily(workspaceId, target), {
      status: "ACTIVE",
      scopeLevel: target.scopeLevel,
      spaceId: target.spaceId,
    });
  }
  for (const target of targets.howToRevisions) {
    sendKeepalive(
      "POST",
      howToDecisionPath(workspaceId, target.howToId, target.version, "approve"),
      target.spaceId ? { spaceId: target.spaceId } : undefined,
    );
  }
}

/** The row's own URL, for the families that have one. */
function pathForScopedFamily(
  workspaceId: string,
  target: ScopedApproveTarget,
): string {
  switch (target.family) {
    case "convention":
      return conventionPath(workspaceId, target.id);
    case "memory":
      return factPath(workspaceId, target.id);
  }
}

/** A single request that carries N rows: it lands for all of them or none. */
async function familyBatch(
  rowCount: number,
  run: () => Promise<unknown>,
): Promise<SettledBatch> {
  const settled = await settleAll([run]);
  return settled.failed > 0
    ? { succeeded: 0, failed: rowCount, firstError: settled.firstError }
    : { succeeded: rowCount, failed: 0 };
}

/** The draft rows a batch will write, grouped by the family that lists them. */
function draftIdsByFamily(
  targets: InboxBatchTargets,
): Map<DraftFamily, Set<string>> {
  const byFamily = new Map<DraftFamily, Set<string>>();
  const add = (family: DraftFamily, id: string): void => {
    const ids = byFamily.get(family) ?? new Set<string>();
    ids.add(id);
    byFamily.set(family, ids);
  };
  for (const id of targets.conventionIds) add("convention", id);
  for (const id of targets.memoryIds) add("memory", id);
  for (const target of scopedNonRecommendations(targets)) {
    add(target.family, target.id);
  }
  return byFamily;
}

/**
 * Take the batch's TARGETED draft rows out of the queue's caches -
 * `dropFromInboxCaches`' half of the job for the other families.
 *
 * The rule about WHICH cache entries may be written lives in
 * `review-draft-cache.ts`, shared with the claimed-draft sweep a proposal drop
 * performs: the reviewer ticking a draft row and the reviewer ticking the
 * proposal hiding it must take the same row out of the same lists.
 */
function dropDraftsFromQueue(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  targets: InboxBatchTargets,
): () => void {
  const byFamily = draftIdsByFamily(targets);
  return dropDraftRows(
    queryClient,
    workspaceId,
    [...byFamily.keys()],
    (family, row) => byFamily.get(family)?.has(row.id) ?? false,
  );
}

/**
 * Take every row the batch is writing off the queue now, and hand back the
 * way to put them back.
 *
 * The hide lives in the cache, not page state: a remount before the response
 * would re-render rows already approved. In-flight reads are cancelled first,
 * or a GET already on the wire would put every row back.
 */
async function dropBatchFromQueue(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  targets: InboxBatchTargets,
): Promise<() => void> {
  // Only the caches this batch touches: rewriting a list to the value it held
  // still hands subscribers a new array.
  //
  // A batch carrying proposals cancels the draft queues as well, even with
  // no draft ticked: `dropFromInboxCaches` writes those lists, because a
  // proposal takes the draft it was masking with it.
  const recommendationIds = recommendationIdsIn(targets);
  const draftFamilies = [...draftIdsByFamily(targets).keys()];
  if (recommendationIds.length > 0) {
    await cancelInboxReads(queryClient, workspaceId);
  } else {
    await Promise.all(
      draftFamilies.map((family) =>
        queryClient.cancelQueries({
          queryKey: [DRAFT_QUEUE_CACHE[family], workspaceId],
        }),
      ),
    );
  }
  if (targets.howToRevisions.length > 0) {
    await queryClient.cancelQueries({
      queryKey: heldHowToEditsKey(workspaceId),
    });
  }
  const rollbacks = [
    ...(recommendationIds.length > 0
      ? [dropFromInboxCaches(queryClient, workspaceId, recommendationIds)]
      : []),
    ...(draftFamilies.length > 0
      ? [dropDraftsFromQueue(queryClient, workspaceId, targets)]
      : []),
    ...(targets.howToRevisions.length > 0
      ? [dropHeldHowTosFromQueue(queryClient, workspaceId, targets)]
      : []),
  ];
  return () => {
    for (const rollback of rollbacks) rollback();
  };
}

/**
 * The held how-to edits' half of `dropBatchFromQueue`, for its reason: the
 * badge counts this cache, and the batch's ledger closes the moment it starts.
 */
function dropHeldHowTosFromQueue(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  targets: InboxBatchTargets,
): () => void {
  const key = heldHowToEditsKey(workspaceId);
  const before = queryClient.getQueryData<HeldHowToEdit[]>(key);
  if (!before) return () => {};
  const leaving = new Set(
    targets.howToRevisions.map((t) => `${t.howToId}:${t.version}`),
  );
  queryClient.setQueryData<HeldHowToEdit[]>(
    key,
    before.filter((edit) => !leaving.has(`${edit.howToId}:${edit.version}`)),
  );
  return () => queryClient.setQueryData(key, before);
}

/** A batch that decided held how-to edits refetches them and their pages. */
function invalidateHowTosIn(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  targets: InboxBatchTargets,
): void {
  if (targets.howToRevisions.length === 0) return;
  invalidateHowTos(
    queryClient,
    workspaceId,
    targets.howToRevisions.map((t) => t.howToId),
  );
}

function useInboxBatch(
  verb: "Approved" | "Dismissed",
  run: (
    workspaceId: string,
    targets: InboxBatchTargets,
  ) => Promise<SettledBatch>,
) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  /**
   * Both verbs refresh every family, for different reasons.
   *
   * An approve can mint any of them and, unlike the single-row path, a mixed
   * batch cannot say which. A dismiss archives: `RecommendationService.dismiss`
   * flips the linked Fact to ARCHIVED and unlinks the Convention, so
   * those lists are stale as soon as it returns.
   */

  return useMutation({
    mutationFn: (input: InboxBatchInput) => run(workspaceId, input.targets),
    /**
     * The rows leave every surface when the write starts (see
     * `dropBatchFromQueue`), after the undo window, not when the gesture fires.
     *
     * The deferred-count ledger closes here too: the badge subtracts decided
     * rows from a sum over these caches (`useContextInboxCount`), so holding it
     * open past the drop would subtract the batch twice. A rollback restores the
     * rows, so the badge counts them again.
     *
     * Kept as a mutation callback, not one passed to `mutate()`, because
     * react-query drops call-site callbacks once the page has unmounted.
     */
    onMutate: async (input) => {
      const rollback = await dropBatchFromQueue(
        queryClient,
        workspaceId,
        input.targets,
      );
      if (input.toastId) {
        useTriageDeferredStore.getState().settle(input.toastId);
      }
      return rollback;
    },
    onSuccess: (result, input, context) => {
      // A batch that reports failures put rows back that are still pending; the
      // invalidation below is what settles which is which.
      if (result.failed > 0) context?.();
      invalidateInboxCaches(queryClient, workspaceId);
      invalidateHowTosIn(queryClient, workspaceId, input.targets);
      const { text, tone } = summarizeBatch({
        verb,
        written: result.succeeded,
        failed: result.failed,
      });
      // Same id as the undo toast, so the outcome replaces the intent in place.
      //
      // `action: undefined` is load-bearing: sonner updates a toast by merging
      // options, so an outcome without the key would inherit the Undo action.
      // `/review`'s `undoDeferred` guards the other half by refusing a toast id
      // that is not the pending batch.
      const opts = input.toastId
        ? { id: input.toastId, action: undefined }
        : undefined;
      if (tone === "error") {
        toast.error(text, { ...opts, duration: ERROR_TOAST_MS });
      } else if (tone === "success") toast.success(text, opts);
      else toast(text, opts);
    },
    onError: (error, input, context) => {
      // Every per-row rejection is already counted; reaching here means the
      // runner itself threw. Put the rows back, then invalidate anyway - an
      // unknown state is not an unchanged one, and the list must not keep
      // showing rows as pending.
      context?.();
      invalidateInboxCaches(queryClient, workspaceId);
      invalidateHowTosIn(queryClient, workspaceId, input.targets);
      const count = countTargets(input.targets);
      const what = count === 1 ? "this item" : `these ${count} items`;
      toast.error(
        `Couldn't ${verb === "Approved" ? "approve" : "dismiss"} ${what}`,
        {
          // `action: undefined` as in `onSuccess`, so no Undo is left on a failure.
          ...(input.toastId ? { id: input.toastId, action: undefined } : {}),
          description: describeApiError(
            error,
            verb === "Approved" ? "approve inbox batch" : "dismiss inbox batch",
          ),
          duration: ERROR_TOAST_MS,
        },
      );
    },
  });
}

export function useApproveInboxBatch() {
  return useInboxBatch("Approved", approveTargets);
}

export function useDismissInboxBatch() {
  return useInboxBatch("Dismissed", dismissTargets);
}
