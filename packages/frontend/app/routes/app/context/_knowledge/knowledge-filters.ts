// Narrowing and ordering the one list.
//
// Everything here is client-side and pure. The five endpoints behind
// `knowledge-rows.ts` are unpaginated (`_kb/library-toolbar.tsx` says so in as
// many words), so a round trip per chip would only add latency to something
// that should feel immediate - and `README.md`'s first standard is that a
// destination renders from something we already have.
//
// The filter state is a real URL
// (`/knowledge?kind=rule&sort=leastUsed&window=30d`), so the parsing lives
// here rather than in `useState` mirrored from the params.

import {
  ATOM_USAGE_WINDOWS,
  type AtomUsageWindow,
} from "@/lib/api/context-overview";

import type {
  KnowledgeRow,
  KnowledgeRowKind,
  KnowledgeRowStatus,
} from "./knowledge-rows";
import { KNOWLEDGE_ROW_KINDS } from "./knowledge-rows";
import { rowSource } from "./row-source";

// The three usage orderings join the two structural ones. They
// are ordered by the numbers in `atom-usage-join.ts`, not here, because only
// that module holds the measurement index.
export type KnowledgeSort =
  | "recentlyAdded"
  | "alphabetical"
  | "leastUsed"
  | "mostUsed"
  | "recentlyUsed";

export const KNOWLEDGE_SORTS: readonly KnowledgeSort[] = [
  "leastUsed",
  "mostUsed",
  "recentlyUsed",
  "recentlyAdded",
  "alphabetical",
];

export const SORT_LABELS: Readonly<Record<KnowledgeSort, string>> = {
  // *"every other tool sorts knowledge by recency
  // or alphabetically - both of which show you what you already know about.
  // Sorting by least used puts the maintenance work at the top of the page.
  // This single default is the product's opinion."* Hence it leads the list.
  leastUsed: "Least used",
  mostUsed: "Most used",
  recentlyUsed: "Recently used",
  recentlyAdded: "Recently added",
  alphabetical: "A–Z",
};

export interface KnowledgeFilterState {
  readonly query: string;
  readonly kind: KnowledgeRowKind | "ALL";
  readonly status: KnowledgeRowStatus | "ALL";
  /** `?space=`, or `?project=` from a link made before the rename. */
  readonly spaceId: string | undefined;
  /** `?addedBy=` - a user id, or nothing at all. See `added-by.ts`. */
  readonly addedById: string | undefined;
  /** `?source=`: an origin label, or nothing at all. See `row-source.ts`. */
  readonly source: string | undefined;
  readonly sort: KnowledgeSort;
}

/** `?kind=` accepts the lowercase form the deep links in the specs use. */
export function parseKind(raw: string | null): KnowledgeRowKind | "ALL" {
  if (!raw) return "ALL";
  const upper = raw.toUpperCase().replace(/-/g, "_");
  return (KNOWLEDGE_ROW_KINDS as readonly string[]).includes(upper)
    ? (upper as KnowledgeRowKind)
    : "ALL";
}

/**
 * `?new=rule` - the create deep link, and the twin of `?edit=<id>`.
 *
 * There is no row to resolve, so nothing to wait for: the drawer opens empty
 * on the first render that knows who the reader is. It is a param rather than
 * a route because the panel lives on this page, over the list.
 */
export type NewAtomKind = "rule" | "memory";

export function parseNewKind(raw: string | null): NewAtomKind | null {
  const value = raw?.trim().toLowerCase();
  return value === "rule" || value === "memory" ? value : null;
}

export function parseStatus(raw: string | null): KnowledgeRowStatus | "ALL" {
  if (raw === "ALL") return "ALL";
  if (raw === "DRAFT" || raw === "ARCHIVED" || raw === "ACTIVE") return raw;
  // The list is about what agents read, so the unfiltered view is the live one.
  return "ACTIVE";
}

/**
 * `?addedBy=` - a user id deliberately not validated against the workspace.
 *
 * An id that names nobody matches no row and the list says `0 of N` with
 * `Clear` beside it. Rejecting it would mean an error page for a shared link or
 * a silent widening, and a filter that shows more than the link promised is
 * the worse of the two.
 */
export function parseAddedBy(raw: string | null): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * `?source=`: an origin label from `row-source.ts`, unvalidated for
 * `parseAddedBy`'s reason: a label no row carries matches nothing and the list
 * says `0 of N` beside `Clear`, where widening would show more than the link
 * promised.
 */
export function parseSource(raw: string | null): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Falls back rather than erroring, matching the endpoint's own convention:
 * a stale link in a Slack thread must render the page, not a validation error.
 */
export function parseSort(
  raw: string | null,
  fallback: KnowledgeSort,
): KnowledgeSort {
  return (KNOWLEDGE_SORTS as readonly string[]).includes(raw ?? "")
    ? (raw as KnowledgeSort)
    : fallback;
}

export function isNarrowed(state: KnowledgeFilterState): boolean {
  return (
    state.query.trim().length > 0 ||
    state.kind !== "ALL" ||
    state.status !== "ACTIVE" ||
    state.spaceId !== undefined ||
    state.addedById !== undefined ||
    state.source !== undefined
  );
}

export function filterKnowledgeRows(
  rows: readonly KnowledgeRow[],
  state: KnowledgeFilterState,
): KnowledgeRow[] {
  const query = state.query.trim().toLowerCase();

  return rows.filter((row) => {
    if (state.kind !== "ALL" && row.kind !== state.kind) return false;
    if (state.status !== "ALL" && row.status !== state.status) return false;
    // "Filed here", not "reaches here": workspace-wide rows that also reach a
    // Space's agents are absent, and the Space bands say so in words. It is set
    // access, not equality with `spaceId` (the first of `spaceIds`), so a
    // rule filed in two Spaces shows in both.
    if (state.spaceId !== undefined && !row.spaceIds.includes(state.spaceId))
      return false;
    // On the id, never on the name: two people can share a display name.
    if (state.addedById !== undefined && row.addedBy?.id !== state.addedById)
      return false;
    // The origin `/review` names, so one rule answers "where did this come
    // from" the same way on both pages.
    if (state.source !== undefined && rowSource(row) !== state.source)
      return false;
    if (query && !row.search.includes(query)) return false;
    return true;
  });
}

/**
 * Rows per page.
 *
 * Paging is client-side because this list is a union of four unpaginated
 * endpoints (`conventions`, `always-on-rules`, `facts`,
 * `context/sources/tree`). Page 2 of a merged, re-sorted list is not page 2 of
 * anything upstream, so server-side paging would need a backend union endpoint.
 */
export const KNOWLEDGE_PAGE_SIZE = 50;

export const PAGE_SIZE_OPTIONS: readonly number[] = [25, 50, 100, 200];

export interface KnowledgePage<T> {
  readonly rows: readonly T[];
  /** 1-based, clamped into range - a stale `?page=9` renders the last page. */
  readonly page: number;
  readonly pageCount: number;
  readonly total: number;
  /** 1-based index of the first row on this page; 0 when there are none. */
  readonly from: number;
  readonly to: number;
}

/**
 * Filter → sort → page, in that order and never another.
 *
 * Paging before sorting would return an arbitrary slice under the heading
 * the reader asked for - the same ordering bug `atom-usage.service.ts` calls
 * out for its own bound (`MAX_ATOM_ROWS` is applied *after* the exclusions and
 * *after* the sort). "Least used, page 1" has to mean the least-used rows.
 */
export function paginateRows<T>(
  rows: readonly T[],
  page: number,
  pageSize: number,
): KnowledgePage<T> {
  const total = rows.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(Math.max(page, 1), pageCount);
  const start = (current - 1) * pageSize;

  return {
    rows: rows.slice(start, start + pageSize),
    page: current,
    pageCount,
    total,
    from: total === 0 ? 0 : start + 1,
    to: Math.min(start + pageSize, total),
  };
}

/**
 * `?window=` - the measurement window.
 *
 * Defaults to 30d, not to the endpoint's `7d`. Seven days of nightly
 * observations is a thin basis for telling someone a rule is dead weight, and
 * the design writes the dead-row explanation as *"no citation in
 * 30 days"*. The endpoint keeps its own default for callers that pass nothing.
 */
export function parseWindow(raw: string | null): AtomUsageWindow {
  return (ATOM_USAGE_WINDOWS as readonly string[]).includes(raw ?? "")
    ? (raw as AtomUsageWindow)
    : "30d";
}

export function parsePage(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  // Falls back rather than erroring - a hand-edited or stale `?page=` must
  // render the list, not a validation error.
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export function parsePageSize(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return PAGE_SIZE_OPTIONS.includes(parsed) ? parsed : KNOWLEDGE_PAGE_SIZE;
}

export function sortKnowledgeRows(
  rows: readonly KnowledgeRow[],
  sort: KnowledgeSort,
): KnowledgeRow[] {
  const next = [...rows];

  if (sort === "alphabetical") {
    return next.sort((a, b) => a.title.localeCompare(b.title));
  }

  // `buildKnowledgeRows` already returns `createdAt` descending; re-sorting
  // keeps this function total rather than relying on the caller's input order.
  return next.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
