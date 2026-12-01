/**
 * The two review queues' rules and sentences, as pure functions.
 *
 * Kept apart from the component so the rules about what a row may claim can be
 * tested without mounting a page. Rows render the server's `evidence`
 * sentence verbatim.
 */
import { FACT_LABEL } from "@/lib/edition-copy";

import type { ContextQueueRow } from "../../../../lib/api/context-queues";

/**
 * Can this row be called unused at all?
 *
 * The pruning lane rests on the serve ledger, which states its window once per
 * snapshot. With no ledger there is no window, and with no window no row may be
 * called unused. The server could break that invariant, so it is checked here.
 */
export function isJudgeableAsUnused(instrumentSince: string | null): boolean {
  return instrumentSince !== null;
}

export interface PruningPartition {
  /** Rows the lane's claim actually holds for. */
  prunable: ContextQueueRow[];
  /**
   * Rows that arrived in the pruning lane with no measurement behind them.
   *
   * Kept and shown, not dropped. The backend's predicate should make this
   * empty; if it is not, filtering the rows away would hide a contract break.
   * They show under their own heading and are never presented as prunable.
   */
  unmeasured: ContextQueueRow[];
}

export function partitionPruning(
  rows: ContextQueueRow[],
  instrumentSince: string | null,
): PruningPartition {
  const judgeable = isJudgeableAsUnused(instrumentSince);
  return {
    prunable: judgeable ? rows : [],
    unmeasured: judgeable ? [] : rows,
  };
}

/**
 * The instrument window, in words.
 *
 * `null` means nothing has ever been recorded, which is why the pruning lane
 * can be legitimately empty rather than broken. The date bounds the window,
 * not the rules: the serve ledger is backfilled from the retrieval archive, and
 * silence only counts over a period something was watching.
 */
export function instrumentSentence(since: string | null): string {
  if (since === null) {
    return "Nothing has recorded which rules reach agents here yet, so nothing can be called unused.";
  }
  const day = since.slice(0, 10);
  return `We have recorded which rules reach agents since ${day}, and only count silence inside that window.`;
}

/**
 * Who owns the row - or plainly that nobody does.
 *
 * Unowned is a state, not a missing value. The digest hides these rows
 * because it needs an address to mail; this surface must not, so the absence
 * gets a word rather than an empty cell.
 */
export function ownerLabel(row: ContextQueueRow): string {
  return row.ownerName ?? "Unowned";
}

/**
 * The three groups the surface renders, named so the verb rules can be stated
 * about them rather than about a component's position on the page.
 */
export type QueueLane = "pruning" | "verification" | "unmeasured";

/**
 * `retire` archives the atom; `confirm` and `keep` both stamp `lastReviewedAt`.
 *
 * Two names for one write: verification asks "is this still true?" and pruning
 * asks "nobody used this, do you want it anyway?", so each lane gets its own
 * label.
 */
export type QueueVerb = "retire" | "confirm" | "keep";

/**
 * What a reader may do in each lane. A verb is offered only where it has a
 * measurable effect on the server.
 *
 * - pruning: `retire` and `keep`. Keep stamps `lastReviewedAt`, which moves the
 *   row out of the lane for a full window and out of the retirement sweep.
 * - verification: `confirm` only. These rules are in use; correcting one is the
 *   Ask surface's job, and retiring one agents rely on is not a queue verb.
 * - unmeasured: nothing. The group says these cannot be judged.
 */
export function verbsForLane(lane: QueueLane): QueueVerb[] {
  switch (lane) {
    case "pruning":
      return ["retire", "keep"];
    case "verification":
      return ["confirm"];
    case "unmeasured":
      return [];
  }
}

// "Archive" is the word every other screen uses for the same act (and the
// status it leaves the rule in). The verb's key stays `retire`.
export const VERB_LABELS: Record<QueueVerb, string> = {
  retire: "Archive",
  confirm: "Still true",
  keep: "Keep",
};

export const KIND_LABELS: Record<ContextQueueRow["kind"], string> = {
  CONVENTION: "Rule",
  FACT: FACT_LABEL,
};

/**
 * The two lanes are disjoint by predicate on the server (`unused` vs
 * `needs_reverify`). This is the client-side assertion of that, used by the
 * tests and by nothing else.
 */
export function laneOverlap(
  pruning: ContextQueueRow[],
  verification: ContextQueueRow[],
): string[] {
  const inPruning = new Set(pruning.map((r) => r.id));
  return verification.filter((r) => inPruning.has(r.id)).map((r) => r.id);
}
