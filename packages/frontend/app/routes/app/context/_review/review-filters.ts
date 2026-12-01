// Review's narrowing, ordering and window, as pure functions.
//
// `recommendations.tsx` is 2,100 lines of render over four families; the rules
// for *which rows and in what order* do not need any of it, and pulling them
// out is what lets the falsifiers run without mounting a page.
//
// Generic over the row, with an accessor. The route owns `RenderRow` and
// the four normalizers; this module owns the rules. Passing `factsOf` instead of
// importing the row type keeps the dependency one-way - the page imports the
// rules, the rules never import the page.

import type { KnowledgePage } from "../_knowledge/knowledge-filters";
import { paginateRows } from "../_knowledge/knowledge-filters";

export type ReviewKind = "RULE" | "MEMORY";
/**
 * The Kind menu's values. `CONFLICT` is not a row kind: the routed conflicts
 * render as the queue's first rows from their own read (`ConflictInboxRows`),
 * with "Conflict" in their Kind column, so no proposal row ever matches it.
 * `HOW_TO` is the same: held how-to edits come from their own read
 * (`HeldHowToRows`).
 */
export type ReviewKindFilter = "ALL" | ReviewKind | "CONFLICT" | "HOW_TO";

export type ReviewSort = "newest" | "oldest" | "contributors" | "origin";

export const REVIEW_SORTS: readonly ReviewSort[] = [
  "newest",
  "oldest",
  "contributors",
  "origin",
];

export const REVIEW_SORT_LABELS: Record<ReviewSort, string> = {
  newest: "Newest first",
  oldest: "Oldest first",
  contributors: "Most contributors",
  origin: "By source",
};

/** The `Source ▾` value meaning "don't filter". */
export const ALL_SOURCES = "ALL";

/**
 * Rows per page.
 *
 * Paging is for readability, not performance. The merge is client-side, so the
 * whole match set is in memory, which keeps "select all N matching" and the
 * chip counts honest.
 */
export const REVIEW_PAGE_SIZE = 25;

/** Everything the rules need to know about a row. Nothing else. */
export interface ReviewFacts {
  readonly kind: ReviewKind;
  readonly createdAt: string;
  /**
   * How many people independently produced this learning.
   *
   * `0` means UNMEASURED, not "nobody". `uniqueUserCount` is a column on
   * `Recommendation` alone - the draft families (convention,
   * memory) have no such column and normalize to 0. The contributors sort
   * therefore ranks them last as a block rather than as a tie at the bottom of
   * a real scale, and no row renders a fabricated count. (` - ` is not `0`,
   * one surface over.)
   */
  readonly contributorCount: number;
  /** The row's origin label - derived for all four families, so it can sort. */
  readonly origin: string;
  /** Lowercased haystack, built once at normalize time. */
  readonly search: string;
}

export interface ReviewFilterState {
  readonly query: string;
  readonly kind: ReviewKindFilter;
  readonly source: string;
  readonly sort: ReviewSort;
}

export function parseReviewKind(
  raw: string | null | undefined,
): ReviewKindFilter {
  return raw === "RULE" ||
    raw === "MEMORY" ||
    raw === "CONFLICT" ||
    raw === "HOW_TO"
    ? raw
    : "ALL";
}

/**
 * Which STATUS of proposal the queue is pointed at.
 *
 * PENDING is the queue's whole reason to exist, so an absent or unrecognised
 * param resolves there - a typo in a pasted URL lands on the working queue, not
 * on an empty archive.
 *
 * `APPROVED` is deliberately accepted alongside `DISMISSED`: both are
 * SETTLED states the capture funnel counts ("11 Live", "9 dropped"), and a
 * surface that could show one but not the other would make the funnel's two
 * outcomes unequally answerable for no reason a reader could guess.
 */
export function parseReviewStatus(
  raw: string | null | undefined,
): "PENDING" | "APPROVED" | "DISMISSED" {
  return raw === "DISMISSED" || raw === "APPROVED" ? raw : "PENDING";
}

export function parseReviewSort(raw: string | null | undefined): ReviewSort {
  return REVIEW_SORTS.includes(raw as ReviewSort)
    ? (raw as ReviewSort)
    : "newest";
}

/**
 * The search haystack for one row.
 *
 * It must span every family, or "no results" would hide rows. A recommendation
 * carries its text on `body`; a draft memory on `name` / `description` /
 * `content`; a draft convention on `body`.
 *
 * Provenance prose ("drafted by ...") is left out: it is on every row, so
 * common words would match everything.
 */
export function buildSearchText(
  parts: readonly (string | null | undefined)[],
): string {
  return parts
    .filter((part): part is string => !!part)
    .join(" ")
    .toLowerCase();
}

/**
 * Narrow by kind, origin and query.
 *
 * The three read ACROSS each other at the call site - the kind chips count
 * what the chosen source and query admit, and the source list counts what the
 * chosen kind and query admit. A chip that counted the unfiltered list would
 * promise rows the click cannot produce, so the page composes these predicates
 * per axis rather than filtering once.
 */
export function filterReviewRows<T>(
  rows: readonly T[],
  state: Partial<ReviewFilterState>,
  factsOf: (row: T) => ReviewFacts,
): T[] {
  const query = state.query?.trim().toLowerCase() ?? "";
  return rows.filter((row) => {
    const facts = factsOf(row);
    if (state.kind && state.kind !== "ALL" && facts.kind !== state.kind) {
      return false;
    }
    if (
      state.source &&
      state.source !== ALL_SOURCES &&
      facts.origin !== state.source
    ) {
      return false;
    }
    if (query && !facts.search.includes(query)) return false;
    return true;
  });
}

/**
 * Whether a routed conflict shows under the queue's narrowing. `search` is the
 * conflict's haystack: both rules' text, as {@link buildSearchText} builds it.
 *
 * - Kind: under All kinds and Conflicts, which is what its Kind column says.
 * - Source: hidden while one origin is picked. The Source menu lists the
 *   proposals' origins, and a conflict is between two rules, not from one.
 * - Query: either rule's text, so a search for the live rule finds the
 *   pair that would retire it.
 */
export function conflictMatchesReview(
  search: string,
  state: Pick<ReviewFilterState, "query" | "kind" | "source">,
): boolean {
  if (state.kind !== "ALL" && state.kind !== "CONFLICT") return false;
  if (state.source !== ALL_SOURCES) return false;
  const query = state.query.trim().toLowerCase();
  return !query || search.includes(query);
}

/**
 * Whether a held how-to edit shows under the queue's narrowing, by the
 * conflicts' rules: under All kinds and How-tos, hidden while one Source is
 * picked (an agent's edit is not from a connector), and found by its title
 * and when-line.
 */
export function heldHowToMatchesReview(
  search: string,
  state: Pick<ReviewFilterState, "query" | "kind" | "source">,
): boolean {
  if (state.kind !== "ALL" && state.kind !== "HOW_TO") return false;
  if (state.source !== ALL_SOURCES) return false;
  const query = state.query.trim().toLowerCase();
  return !query || search.includes(query);
}

const newestFirst = (a: ReviewFacts, b: ReviewFacts): number =>
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

/**
 * Order the narrowed set. Never mutates its input.
 *
 * Every comparator falls back to `newest`, so an order is total: two rows from
 * the same origin, or with the same contributor count, still have a stable and
 * meaningful position instead of whatever order the merge happened to produce.
 */
export function sortReviewRows<T>(
  rows: readonly T[],
  sort: ReviewSort,
  factsOf: (row: T) => ReviewFacts,
): T[] {
  const sorted = [...rows];
  sorted.sort((left, right) => {
    const a = factsOf(left);
    const b = factsOf(right);
    switch (sort) {
      case "oldest":
        return -newestFirst(a, b);
      case "contributors":
        // Unmeasured (0) sinks by construction - see `contributorCount`.
        return b.contributorCount - a.contributorCount || newestFirst(a, b);
      case "origin":
        // Clusters, so "6 proposals from GitHub" reads as six adjacent rows.
        return a.origin.localeCompare(b.origin) || newestFirst(a, b);
      case "newest":
      default:
        return newestFirst(a, b);
    }
  });
  return sorted;
}

/**
 * The rendered window: infinite scroll expressed as page 1 of a growing size.
 *
 * Reuses `paginateRows` rather than a second slice: that function is where
 * *filter → sort → page, in that order and never another* is written down, and
 * a second implementation of "which rows are on screen" is how the count in the
 * header and the rows under it start disagreeing.
 */
export function reviewWindow<T>(
  rows: readonly T[],
  pagesShown: number,
): KnowledgePage<T> {
  return paginateRows(rows, 1, REVIEW_PAGE_SIZE * Math.max(1, pagesShown));
}

/** How many pages must be open for `index` to be on screen. */
export function pagesToReach(index: number): number {
  return Math.max(1, Math.ceil((index + 1) / REVIEW_PAGE_SIZE));
}

/**
 * `?shown=` → how many pages are open. The param counts ROWS, so a shared link
 * reads as what it shows (`?shown=100`); a count between pages rounds up to the
 * page that holds it, and anything else is the first page.
 */
export function parseReviewShown(raw: string | null | undefined): number {
  const rows = Number(raw);
  if (!raw || !Number.isInteger(rows) || rows <= 0) return 1;
  return pagesToReach(rows - 1);
}

/** The `?shown=` for `pages` open; `null` for one, so the default has no param. */
export function reviewShownParam(pages: number): string | null {
  return pages > 1 ? String(pages * REVIEW_PAGE_SIZE) : null;
}
