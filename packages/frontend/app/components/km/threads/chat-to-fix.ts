/**
 * To fix, met inside the chat it came from. A learning Harbor took from this
 * chat that waits for review, or that disagrees with a rule Harbor already
 * has, is decided where it was said: on its "Harbor learned" line and at the
 * top of the Memory panel. The writes are the review queue's own (approve,
 * dismiss, resolve), so the To fix count moves with them.
 *
 * A learning ties to its review item by `recommendationId` (staged) or to a
 * held pair by the rule it became (`rule.id`, once live). A chat row's count
 * comes from the sessions each waiting item was captured in (`sessionIds`).
 */
import { createContext, useCallback, useContext, useMemo } from "react";

import {
  type ConflictResolveAction,
  type RoutedConflict,
  useResolveConflict,
  useRoutedConflicts,
} from "@/lib/api/conflicts";
import { useContextInboxCount } from "@/lib/api/context-inbox-count";
import {
  type Recommendation,
  useApproveRecommendation,
  useBulkApproveRecommendations,
  useBulkDismissRecommendations,
  useRecommendations,
} from "@/lib/api/recommendations";

import type { ThreadLearning } from "./model";

/** One thing from this chat that waits for the person. */
export type ChatFixItem =
  | {
      readonly kind: "review";
      readonly learning: ThreadLearning;
      /**
       * Every waiting suggestion the learning became: one per Space it was
       * saved to, decided together as the review queue decides its row.
       */
      readonly recommendationIds: readonly string[];
      /** One sentence to reword: a single suggestion of a rule or a bare memory. */
      readonly editable: boolean;
    }
  | {
      readonly kind: "conflict";
      readonly learning: ThreadLearning;
      readonly conflict: RoutedConflict;
    };

/** What the person chose on an item. */
export type FixChoice =
  | { readonly type: "keep" }
  | { readonly type: "edit"; readonly text: string }
  | { readonly type: "drop" }
  | { readonly type: "resolve"; readonly action: ConflictResolveAction };

/** The line's state once a choice went through, in plain words. */
export function decidedWords(item: ChatFixItem, choice: FixChoice): string {
  switch (choice.type) {
    case "keep":
      return "Kept, every agent gets it now";
    case "edit":
      return "Kept as you wrote it, every agent gets it now";
    case "drop":
      return "Dropped";
    case "resolve":
      return resolvedWords(item, choice.action);
  }
}

function resolvedWords(
  item: ChatFixItem,
  action: ConflictResolveAction,
): string {
  const landed =
    item.kind === "conflict" && item.conflict.challenger.kind === "LANDED";
  switch (action) {
    case "KEEP_CHALLENGER":
      return "Kept, it replaces your old rule";
    case "KEEP_INCUMBENT":
      return landed
        ? "Your old rule stays, this one is archived"
        : "Your old rule stays";
    case "KEEP_BOTH":
      return "Both kept";
    case "MERGE":
      return "Merged into one rule";
  }
}

/** Whether the choice took the learning out of use, so its line reads struck through. */
export function choiceDrops(item: ChatFixItem, choice: FixChoice): boolean {
  if (choice.type === "drop") return true;
  return (
    choice.type === "resolve" &&
    choice.action === "KEEP_INCUMBENT" &&
    item.kind === "conflict"
  );
}

/** "Disagrees with a rule you have", or "Close to a rule you have" for a look-alike. */
export function conflictState(conflict: RoutedConflict): string {
  return conflict.label === "CONTRADICTS"
    ? "Disagrees with a rule you have"
    : "Close to a rule you have";
}

/** The pair a learning is held in, if any: by the suggestion it became, or the rule it landed as. */
function conflictOf(
  learning: ThreadLearning,
  conflicts: readonly RoutedConflict[],
): RoutedConflict | undefined {
  return conflicts.find((conflict) =>
    conflict.challenger.kind === "PROPOSAL"
      ? learning.recommendationId !== null &&
        conflict.challenger.recommendationId === learning.recommendationId
      : learning.rule?.type === "convention" &&
        conflict.challenger.conventionId === learning.rule.id,
  );
}

function editable(recommendations: readonly Recommendation[]): boolean {
  if (recommendations.length !== 1) return false;
  const [only] = recommendations;
  if (!only) return false;
  // The review queue's own test (`isBodyShape`): a memory with a Fact row has
  // three fields to edit, which only the queue's editor holds.
  return only.type !== "FACT" || !only.fact;
}

/**
 * What from this chat waits for the person, by learning id. A learning held
 * against a rule is a conflict, and only that (the queue counts it once, as
 * its conflict card); otherwise a waiting suggestion is to review. A
 * dismissed learning has nothing to decide.
 */
export function chatToFix(
  learned: readonly ThreadLearning[] | null | undefined,
  pending: readonly Recommendation[],
  conflicts: readonly RoutedConflict[],
): Map<string, ChatFixItem> {
  const items = new Map<string, ChatFixItem>();
  for (const learning of learned ?? []) {
    if (learning.status === "dismissed") continue;
    const conflict = conflictOf(learning, conflicts);
    if (conflict) {
      items.set(learning.id, { kind: "conflict", learning, conflict });
      continue;
    }
    if (learning.status !== "staged" || learning.recommendationId === null) {
      continue;
    }
    const rec = pending.find((r) => r.id === learning.recommendationId);
    if (!rec) continue;
    // A learning saved to several Spaces is one suggestion per Space, all
    // sharing the capture (`sourceId`): decided as one, as the queue does.
    const family =
      rec.sourceId === null
        ? [rec]
        : pending.filter((r) => r.sourceId === rec.sourceId);
    items.set(learning.id, {
      kind: "review",
      learning,
      recommendationIds: family.map((r) => r.id),
      editable: editable(family),
    });
  }
  return items;
}

/**
 * How many waiting items each agent session left, for the chat list. Counted
 * the way the review queue counts rows: a learning fanned out to several
 * Spaces is one, by its capture (`sourceId`).
 */
export function toFixBySession(
  pending: readonly Recommendation[],
): Map<string, number> {
  const seen = new Map<string, Set<string>>();
  for (const rec of pending) {
    const key = rec.sourceId ?? rec.id;
    for (const sessionId of rec.sessionIds ?? []) {
      const keys = seen.get(sessionId) ?? new Set<string>();
      keys.add(key);
      seen.set(sessionId, keys);
    }
  }
  return new Map([...seen].map(([sessionId, keys]) => [sessionId, keys.size]));
}

/** What a chat's lines and panel read: the items, the To fix total, and the way to decide one. */
export interface ChatToFix {
  readonly byLearning: ReadonlyMap<string, ChatFixItem>;
  /** Everything waiting for review in To fix, every chat. */
  readonly total: number;
  /** Resolves true when the choice went through. */
  readonly decide: (item: ChatFixItem, choice: FixChoice) => Promise<boolean>;
}

/** Absent outside Threads: a "Harbor learned" line there has nothing to decide. */
export const ChatToFixContext = createContext<ChatToFix | null>(null);

/** The item a learning waits as in this chat, or null. */
export function useChatFixItem(learning: ThreadLearning): ChatFixItem | null {
  return useContext(ChatToFixContext)?.byLearning.get(learning.id) ?? null;
}

export function useChatToFixContext(): ChatToFix | null {
  return useContext(ChatToFixContext);
}

const NO_RECS: readonly Recommendation[] = [];
const NO_CONFLICTS: readonly RoutedConflict[] = [];

/** The waiting suggestions, from the review queue's own read (shared cache). */
function usePending(): readonly Recommendation[] {
  return useRecommendations({ status: "PENDING" }).data ?? NO_RECS;
}

/** Per chat list row: how many items each session left waiting. */
export function useToFixBySession(): Map<string, number> {
  const pending = usePending();
  return useMemo(() => toFixBySession(pending), [pending]);
}

/**
 * The open chat's items, with the review queue's writes behind them.
 * `onDecided` runs after a choice went through, to read the chat again.
 */
export function useChatToFix(
  learned: readonly ThreadLearning[] | null | undefined,
  onDecided?: () => void,
): ChatToFix {
  const pending = usePending();
  const conflicts = useRoutedConflicts().data ?? NO_CONFLICTS;
  const total = useContextInboxCount();
  const approve = useApproveRecommendation();
  const bulkApprove = useBulkApproveRecommendations();
  const bulkDismiss = useBulkDismissRecommendations();
  const resolve = useResolveConflict();
  const byLearning = useMemo(
    () => chatToFix(learned, pending, conflicts),
    [learned, pending, conflicts],
  );

  const write = useCallback(
    async (item: ChatFixItem, choice: FixChoice): Promise<boolean> => {
      if (item.kind === "conflict") {
        if (choice.type !== "resolve") return false;
        await resolve.mutateAsync({
          conflictId: item.conflict.id,
          action: choice.action,
        });
        return true;
      }
      const ids = [...item.recommendationIds];
      const [first] = ids;
      if (!first) return false;
      if (choice.type === "edit") {
        if (!item.editable) return false;
        await approve.mutateAsync({
          recommendationId: first,
          body: choice.text.trim(),
        });
        return true;
      }
      if (choice.type === "keep") {
        if (ids.length === 1) {
          await approve.mutateAsync({ recommendationId: first });
          return true;
        }
        return (await bulkApprove.mutateAsync(ids)).failed === 0;
      }
      if (choice.type === "drop") {
        return (await bulkDismiss.mutateAsync(ids)).failed === 0;
      }
      return false;
    },
    [approve, bulkApprove, bulkDismiss, resolve],
  );

  const decide = useCallback(
    async (item: ChatFixItem, choice: FixChoice): Promise<boolean> => {
      try {
        const done = await write(item, choice);
        if (done) onDecided?.();
        return done;
      } catch {
        // Each mutation's own toast already said what went wrong.
        return false;
      }
    },
    [write, onDecided],
  );

  return useMemo(
    () => ({ byLearning, total, decide }),
    [byLearning, total, decide],
  );
}
