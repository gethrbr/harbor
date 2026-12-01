// Joining measurement onto the list.
//
// The served, cited and last-used columns are joined onto the rows
// `knowledge-rows.ts` already built. The join is one-directional: measurement
// is looked up from a list row, never the other way round. Iterating the usage
// payload to build rows would resurrect atoms whose entity is archived or
// deleted, because an observation outlives the thing it observed.

import type { AtomUsageRow } from "@/lib/api/context-overview";

import type { KnowledgeSort } from "./knowledge-filters";
import type { KnowledgeRow } from "./knowledge-rows";

export interface MeasuredUsage {
  readonly state: "measured";
  /** Every serve in the window. */
  readonly served: number;
  /**
   * The serves that could have been cited - `cited`'s denominator. The
   * difference from `served` is the serves whose session reported nothing back,
   * and it is a gap in the return leg rather than a verdict on the rule.
   */
  readonly citableServed: number;
  readonly cited: number;
  /** ISO, or null for "served, never cited" - the row the screen exists for. */
  readonly lastUsedAt: string | null;
}

/**
 * Not the same as zero. Rendering any of these as `0 · 0 · never` tells a user
 * a rule is dead weight when it was simply never counted. A number we cannot
 * stand behind is not rendered, and "we have no number" has four causes.
 */
export type UnmeasuredReason =
  /** A document, not an atom. Nothing serves it; its extracted rules carry the numbers. */
  | "source"
  /** Sent on every session by construction, so excluded from usage (the always-on exclusion). */
  | "always-on"
  /** The join has not run since this was created: up to 24h by design. */
  | "not-yet-joined"
  /** The join ran and holds nothing for this atom in this window. */
  | "no-observation"
  /**
   * A how-to counts its own opens over its whole life, and
   * the columns name a window. Its page shows the numbers.
   */
  | "how-to";

export interface UnmeasuredUsage {
  readonly state: "unmeasured";
  readonly reason: UnmeasuredReason;
}

export type RowUsage = MeasuredUsage | UnmeasuredUsage;

/**
 * The measurement, not merely its index.
 *
 * `asOf` travels WITH the map on purpose. Some of the unmeasured
 * reasons above can only be told apart by comparing a row's age to when the
 * nightly join last wrote, so an index handed round without its as-of is an
 * index that can only guess. Bundling them makes the guess unrepresentable
 * rather than merely discouraged.
 */
export interface UsageIndex {
  readonly byEntity: ReadonlyMap<string, MeasuredUsage>;
  /** ISO. Null → the join has never run for this workspace. */
  readonly asOf: string | null;
}

/**
 * Keyed by `entityId`: the live convention or fact id
 * (`resolveAtoms` in `spawn-injection-log.service.ts`), which is what
 * `KnowledgeRow.id` is.
 *
 * Rows with a null `entityId` (memory chunks, unknown atoms) are dropped: they
 * name nothing this list can show, so indexing them could only ever produce a
 * miss.
 */
export function indexAtomUsage(
  rows: readonly AtomUsageRow[],
  asOf: string | null,
): UsageIndex {
  const byEntity = new Map<string, MeasuredUsage>();

  for (const row of rows) {
    if (!row.entityId) continue;
    byEntity.set(row.entityId, {
      state: "measured",
      served: row.served,
      citableServed: row.citableServed,
      cited: row.cited,
      lastUsedAt: row.lastUsedAt,
    });
  }

  return { byEntity, asOf };
}

/**
 * A miss means "we have no number", not "a real zero": an observation can
 * exist and be dropped by the endpoint's fit filter. Which kind of no-number
 * it is, is the only thing this function decides.
 */
export function usageFor(row: KnowledgeRow, index: UsageIndex): RowUsage {
  const measured = row.measurable ? index.byEntity.get(row.id) : undefined;
  if (measured) return measured;

  return { state: "unmeasured", reason: unmeasuredReason(row, index.asOf) };
}

function unmeasuredReason(
  row: KnowledgeRow,
  asOf: string | null,
): UnmeasuredReason {
  // The two unmeasurable kinds; see `KnowledgeRow.measurable`.
  if (row.kind === "HOW_TO") return "how-to";
  if (!row.measurable) return "source";

  // Checked on a MISS only. A rule pinned last week still carries real
  // observations from before it was pinned, and discarding them to make a
  // category tidy would throw away a measurement we actually have.
  if (row.kind === "ALWAYS_ON") return "always-on";

  // The join has never run here, or it last ran before this row existed. Both
  // are "come back after the next pass", which is a different sentence from
  // "we looked and found nothing".
  if (!asOf || row.createdAt > asOf) return "not-yet-joined";

  return "no-observation";
}

// ── When a number becomes advice ────────────────────────────────────────────

/**
 * The citable serves a row needs before "never cited" is evidence rather than
 * merely a small number.
 *
 * A rule shown once and not cited is indistinguishable from a rule shown once
 * in a session that had no occasion to use it. Zero citations across `n`
 * citable serves is only surprising once `n` is large: at a 20% cite rate,
 * `0 of 5` happens by chance about a third of the time and `0 of 10` about a
 * tenth. Under the floor the row goes silent; the `Cited` and `Last used`
 * cells already state the honest reading, so it carries no advice.
 */
export const MIN_CITABLE_SERVES_FOR_ADVICE = 10;

/**
 * Is this row's silence worth a maintainer's attention?
 *
 * The bar for advice lives here, not in the component that renders it, so
 * every surface that says "these are the rules to prune" shares one definition.
 *
 * A type predicate, so the caller keeps the narrowing and can print
 * `citableServed` without re-checking `state === "measured"`.
 */
export function isDeadWeight(usage: RowUsage): usage is MeasuredUsage {
  return (
    usage.state === "measured" &&
    usage.cited === 0 &&
    usage.citableServed >= MIN_CITABLE_SERVES_FOR_ADVICE
  );
}

// ── The usage lens ──────────────────────────────────────────────────────────

export type UsageFilter =
  | "ALL"
  | "NEVER_SENT"
  | "NEVER_CITED"
  | "GOING_QUIET"
  | "USED";

/**
 * Ordered as the loop runs, not alphabetically: never sent, then sent and never
 * cited, then thinning, then working. A reader scanning the capsule is walking
 * one funnel, and the two ends of it are the two different maintenance jobs.
 * `NEVER_SENT` opens the rules no agent got, which `leastUsed` sorts below the
 * served-but-never-cited rows ({@link sortByUsage}).
 */
export const USAGE_FILTERS: readonly UsageFilter[] = [
  "ALL",
  "NEVER_SENT",
  "NEVER_CITED",
  "GOING_QUIET",
  "USED",
];

export const USAGE_FILTER_LABELS: Readonly<Record<UsageFilter, string>> = {
  ALL: "Any usage",
  // "Sent", matching the word the impact block and `UNMEASURED_REASON` both
  // already use for a serve. "Never served" is the same fact in the vocabulary
  // of the table it comes out of, and this capsule sits beside "Never cited",
  // where the whole point is that a reader can tell the two apart at a glance.
  NEVER_SENT: "Never sent",
  NEVER_CITED: "Never cited",
  GOING_QUIET: "Going quiet",
  USED: "Used recently",
};

/** Below this many citations in the window, a row is "going quiet". */
const QUIET_THRESHOLD = 10;

export function parseUsageFilter(raw: string | null): UsageFilter {
  return (USAGE_FILTERS as readonly string[]).includes(raw ?? "")
    ? (raw as UsageFilter)
    : "ALL";
}

/**
 * An unmeasured row is excluded from every usage filter except `ALL`, so
 * "never cited" means "we looked and it was not cited" and the list stays safe
 * to act on.
 *
 * `NEVER_SENT` is the one exception: a rule nothing ever matched to a task has
 * no observation, so its absence from the index is the fact being asked about.
 * It selects only the `no-observation` reason, and it is silent when `asOf` is
 * null, because {@link usageFor} then calls every row `not-yet-joined`.
 */
export function filterByUsage(
  rows: readonly KnowledgeRow[],
  index: UsageIndex,
  filter: UsageFilter,
): KnowledgeRow[] {
  if (filter === "ALL") return [...rows];

  return rows.filter((row) => {
    const usage = usageFor(row, index);
    // Answered above the measured guard: this is the one question whose
    // answer lives in the unmeasured half of the union.
    if (filter === "NEVER_SENT")
      return usage.state === "unmeasured" && usage.reason === "no-observation";
    if (usage.state !== "measured") return false;
    // `citableServed`, not `served`: "never cited" means a citation was
    // possible and did not happen.
    //
    // `MIN_CITABLE_SERVES_FOR_ADVICE` does not apply here. This filter is an
    // observation the user asked for; the floor gates `isDeadWeight`, which is
    // the advice. `leastUsed` sorts thin rows to the bottom of the uncited block.
    if (filter === "NEVER_CITED")
      return usage.citableServed > 0 && usage.cited === 0;
    if (filter === "GOING_QUIET")
      return usage.cited > 0 && usage.cited < QUIET_THRESHOLD;
    return usage.cited >= QUIET_THRESHOLD;
  });
}

/**
 * The three usage orderings.
 *
 * `leastUsed` puts served-but-never-cited at the very top, ahead of
 * never-served rows. A rule nobody has been shown is not dead weight - it is
 * untested; a rule shown 84 times that never changed an answer is the thing
 * a maintainer should be looking at. Ordering by raw `cited` alone would bury
 * it under every new rule in the workspace.
 *
 * Unmeasured rows sort last in every usage ordering. They carry no number,
 * so any position claims something about them that is not known.
 */
export function sortByUsage(
  rows: readonly KnowledgeRow[],
  index: UsageIndex,
  sort: KnowledgeSort,
): KnowledgeRow[] {
  const next = [...rows];

  if (sort === "leastUsed") {
    return next.sort((a, b) => {
      const ua = usageFor(a, index);
      const ub = usageFor(b, index);
      if (ua.state !== ub.state) return ua.state === "measured" ? -1 : 1;
      if (ua.state !== "measured" || ub.state !== "measured") return 0;
      // Never cited first; among those, the most-served (most wasted) first -
      // and "served" here is the citable count, matching the backend's own
      // `leastUsed` tiebreak. Ranking on the wider count would put a rule at the
      // top of the retirement list for serves nobody was asked about.
      if (ua.cited !== ub.cited) return ua.cited - ub.cited;
      return ub.citableServed - ua.citableServed;
    });
  }

  if (sort === "mostUsed") {
    return next.sort((a, b) => {
      const ua = usageFor(a, index);
      const ub = usageFor(b, index);
      if (ua.state !== ub.state) return ua.state === "measured" ? -1 : 1;
      if (ua.state !== "measured" || ub.state !== "measured") return 0;
      return ub.cited - ua.cited;
    });
  }

  if (sort === "recentlyUsed") {
    return next.sort((a, b) => {
      const ua = usageFor(a, index);
      const ub = usageFor(b, index);
      const la = ua.state === "measured" ? ua.lastUsedAt : null;
      const lb = ub.state === "measured" ? ub.lastUsedAt : null;
      if (la === lb) return 0;
      // Never-used sorts last: "recently used" is a question about rows that
      // have been used, and a null is not a very old date.
      if (!la) return 1;
      if (!lb) return -1;
      return lb.localeCompare(la);
    });
  }

  return next;
}

export function isUsageSort(sort: KnowledgeSort): boolean {
  return sort === "leastUsed" || sort === "mostUsed" || sort === "recentlyUsed";
}

/**
 * What the list opens on: `Recently added`, always.
 *
 * The page is where you come to see what the brain now holds, so it opens on
 * what changed. The maintenance view is one click away in the sort pill.
 *
 * A constant, not a function of data that arrives mid-render: otherwise a
 * reader could pick a sort before the payload lands and have it overrule them.
 */
export const DEFAULT_KNOWLEDGE_SORT: KnowledgeSort = "recentlyAdded";
