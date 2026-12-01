// The "May be out of date" lens: one derivation, read by every surface.
//
// `proposed` receipts are the whole population. A rule that reaches two repos
// cannot be retired on one repo's deletion, so the product declines and says
// so. A `retired` receipt describes a row already out of recall. The flagged
// set is the rows still being served while the product believes they are wrong.
//
// The predicate lives here, not in the component that draws it, because the
// banner, the filter and the count are three renders of one fact.

import type { AtomRetirement } from "@/lib/api/retirements";

import type { KnowledgeRow, KnowledgeRowStatus } from "./knowledge-rows";

// ── The lens ────────────────────────────────────────────────────────────────

export type FlagFilter = "ALL" | "MAY_BE_STALE" | "RETIRED_UNUSED";

export const FLAG_FILTERS: readonly FlagFilter[] = [
  "ALL",
  "MAY_BE_STALE",
  "RETIRED_UNUSED",
];

export const FLAG_FILTER_LABELS: Readonly<Record<FlagFilter, string>> = {
  ALL: "Any state",
  MAY_BE_STALE: "May be out of date",
  RETIRED_UNUSED: "Archived for no use",
};

/** A flag that narrows: every {@link FlagFilter} but `ALL`. */
export type FlagState = Exclude<FlagFilter, "ALL">;

export const FLAG_STATES: readonly FlagState[] = [
  "MAY_BE_STALE",
  "RETIRED_UNUSED",
];

export function isFlagState(value: string): value is FlagState {
  return (FLAG_STATES as readonly string[]).includes(value);
}

/**
 * The status each flag lives under, so picking one from the Status menu lands
 * where its notice's deep link does (`lib/constants/routes.ts`).
 *
 * A rule the sweep archived is ARCHIVED by definition, and under the default
 * ACTIVE lens that flag would land on an empty table.
 */
export const FLAG_STATE_STATUS: Readonly<
  Record<FlagState, KnowledgeRowStatus>
> = {
  MAY_BE_STALE: "ACTIVE",
  RETIRED_UNUSED: "ARCHIVED",
};

/**
 * Falls back rather than erroring, matching every other parser on this page:
 * a stale link in a Slack thread must render the list, not a validation error.
 */
export function parseFlagFilter(raw: string | null): FlagFilter {
  return (FLAG_FILTERS as readonly string[]).includes(raw ?? "")
    ? (raw as FlagFilter)
    : "ALL";
}

// ── The predicate ───────────────────────────────────────────────────────────

/**
 * Does this row's receipt say the product thinks the rule is wrong?
 *
 * Takes the RECEIPT rather than the row, so it reads the same whether the
 * caller holds a `Map` lookup or a single row's receipt. `undefined` is the
 * common input: most rows have no receipt at all.
 */
export function isMayBeStale(receipt: AtomRetirement | undefined): boolean {
  return receipt?.outcome === "proposed";
}

/**
 * Was this row taken by the weekly unused-rule sweep?
 *
 * Both halves of the test matter. `cause` alone would also match the
 * `proposed` receipts subject-death writes, and `outcome` alone would match
 * every automatic retirement whatever prompted it.
 */
export function isRetiredForNoUse(
  receipt: AtomRetirement | undefined,
): boolean {
  return receipt?.outcome === "retired" && receipt.cause === "unused";
}

/**
 * How many rules the product is currently flagging, for the banner.
 *
 * ACTIVE only: a flagged row can be archived by hand and the receipt
 * survives, but an archived rule is not being served.
 *
 * Counted over `allRows`, before the reader's own narrowing, because the button
 * beside the count clears that narrowing. A count is a promise about where the
 * button next to it will take you.
 */
export function countMayBeStale(
  rows: readonly KnowledgeRow[],
  index: ReadonlyMap<string, AtomRetirement>,
): number {
  return rows.filter(
    (row) => row.status === "ACTIVE" && isMayBeStale(index.get(row.id)),
  ).length;
}

/**
 * The list narrowing, applied beside `filterByUsage`.
 *
 * No ACTIVE test here, unlike `countMayBeStale` above, and the asymmetry is
 * deliberate. This runs AFTER `filterKnowledgeRows`, which already applied the
 * reader's own `status` lens; re-asserting ACTIVE would silently override
 * somebody who explicitly asked to see archived rows, which is the one case
 * where they are looking for a flagged row they already dealt with.
 */
export function filterByFlag(
  rows: readonly KnowledgeRow[],
  index: ReadonlyMap<string, AtomRetirement>,
  filter: FlagFilter,
): KnowledgeRow[] {
  if (filter === "ALL") return [...rows];
  const matches = filter === "MAY_BE_STALE" ? isMayBeStale : isRetiredForNoUse;
  return rows.filter((row) => matches(index.get(row.id)));
}
