import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ArrowUpDown, Check, CheckCircle2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { FilterPill } from "@/components/shared/filter-pill";
import { LoadError } from "@/components/shared/load-error";
import { StickyChrome } from "@/components/shared/sticky-chrome";
import { Checkbox } from "@/components/ui/checkbox";
import { Kbd } from "@/components/ui/kbd";
import { SelectItem } from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useRangeSelect } from "@/hooks/use-range-select";
import { summarizeBatch } from "@/lib/api/batch";
import {
  claimedDraftIds,
  conflictClaimedProposalIds,
} from "@/lib/api/claimed-drafts";
import { useRoutedConflicts } from "@/lib/api/conflicts";
import {
  type ConventionStatus,
  useArchiveConvention,
  useConventions,
  useUpdateConvention,
} from "@/lib/api/conventions";
import { useArchiveFact, useFacts, useUpdateFact } from "@/lib/api/facts";
import type { HeldHowToEdit } from "@/lib/api/how-tos";
import {
  type InboxBatchInput,
  countTargets,
  flushInboxBatchOnUnload,
  useApproveInboxBatch,
  useDismissInboxBatch,
} from "@/lib/api/inbox-batch";
import { useKnowledgeSource } from "@/lib/api/knowledge-sources";
import {
  useApproveRecommendation,
  useBulkApproveRecommendations,
  useBulkDismissRecommendations,
  useRecommendations,
} from "@/lib/api/recommendations";
import { useCommandStore } from "@/stores/command";
import { useTriageDeferredStore } from "@/stores/triage-deferred";
import { useWorkspaceStore } from "@/stores/workspaces";

import {
  ConflictInboxRows,
  useRoutedConflictCount,
} from "./_components/conflict-card";
import { ContextPage } from "./_components/context-primitives";
import { KbEmptyState } from "./_kb/empty-state";
import { BulkBarButton, FloatingBulkBar } from "./_kb/floating-bulk-bar";
import { LibraryToolbar } from "./_kb/library-toolbar";
import { useScopeVocabulary } from "./_kb/scope-vocabulary";
import { useUrlFilter, useUrlQuery } from "./_kb/url-filter";
import {
  HeldHowToRows,
  heldHowToKey,
  useShownHeldHowToEdits,
} from "./_review/held-how-to-rows";
import { ReviewColumnHeads } from "./_review/review-columns";
import {
  ALL_SOURCES,
  filterReviewRows,
  pagesToReach,
  parseReviewKind,
  parseReviewShown,
  parseReviewSort,
  parseReviewStatus,
  REVIEW_SORT_LABELS,
  REVIEW_SORTS,
  reviewShownParam,
  reviewWindow,
  sortReviewRows,
  type ReviewKindFilter,
} from "./_review/review-filters";
import {
  UNDO_WINDOW_MS,
  NO_KEYS,
  type InboxItem,
  type EditableValues,
  REVIEW_KIND_OPTIONS,
  originOf,
  isBodyShape,
  type RenderRow,
  factsOf,
  sortFactsOf,
  type ScopeNames,
  groupRows,
  stackRows,
  isTypingTarget,
  type DeferredBatch,
  partitionSelection,
  normalizeRec,
  normalizeDraftConv,
  normalizeDraftMemory,
} from "./_review/review-items";
import { InboxRow } from "./_review/review-row";
import { ReviewRowsSkeleton } from "./_review/review-skeleton";
import { type ScopeOverride } from "./_review/row-scope-picker";
import { StaleQueuesSection } from "./_review/stale-queues";

export {
  type SelectionPartition,
  partitionSelection,
} from "./_review/review-items";

export function meta() {
  return [{ title: "Review | Harbor" }];
}

export default function RecommendationsRoute() {
  return <RecommendationsPage />;
}

function RecommendationsPage() {
  const { t } = useTranslation("context");
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  /**
   * The queue can be pointed at a status other than PENDING.
   *
   * The capture funnel on /sources counts dismissed proposals as a drop
   * ("9 dropped · Dismissed in Review") and, until this param existed, no
   * surface in the product listed them: `useRecommendations` has always accepted
   * a status and this page hard-coded PENDING, so a dismissed proposal was
   * counted in one place and visible in none.
   */
  const statusParam = useUrlFilter("status");
  const reviewStatus = parseReviewStatus(statusParam.value);
  const isPendingQueue = reviewStatus === "PENDING";

  // A settled queue is read-only: its rows are already decided.
  const canActOn = (_item: InboxItem): boolean => isPendingQueue;

  // The caption's "Shortcuts" link opens the `?` sheet.
  const openShortcuts = useCommandStore((state) => state.openShortcuts);

  /**
   * The lens is the URL. `?kind=`, `?source=`, `?sort=`
   * and `?q=` are search params, so a narrowed Review is something you can
   * paste into a thread ("the six GitHub rules about deploys") and something
   * that survives a refresh. They were `useState`, which made both impossible.
   *
   * Search is in the URL here even though `_knowledge/use-knowledge-list.ts`
   * deliberately keeps its own query in component state. That exception's stated
   * reason - *"every keystroke writing a history entry makes Back unusable"*
   * is a property of a `push` writer, and `useUrlFilter` replaces. What is real
   * is the keystroke rate, which is why the box below debounces.
   */
  const kindParam = useUrlFilter("kind");
  const sourceParam = useUrlFilter("source");
  const sortParam = useUrlFilter("sort");

  const kindFilter = parseReviewKind(kindParam.value);
  const sourceFilter = sourceParam.value ?? ALL_SOURCES;
  const sortOrder = parseReviewSort(sortParam.value);
  const setKindFilter = (next: ReviewKindFilter) =>
    kindParam.set(next === "ALL" ? null : next);
  const setSourceFilter = (next: string) =>
    sourceParam.set(next === ALL_SOURCES ? null : next);

  // The box is local and `?q=` follows it; `useUrlQuery` says why.
  const [query, setQuery] = useUrlQuery("q");

  // `?sourceId=` turns Review into review-for-one-
  // document. That is the preview-before-commit the deleted Bootstrap dialog was
  // standing in for, except durable, shareable and behind the one approval gate.
  // Only rules carry a `sourceId`, so the other arms are hidden while
  // filtering rather than filtered to nothing.
  const [searchParams, setSearchParams] = useSearchParams();
  const sourceId = searchParams.get("sourceId");
  const { data: filteredSource } = useKnowledgeSource(sourceId);

  const clearSourceFilter = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("sourceId");
    setSearchParams(next);
  };

  const recsRead = useRecommendations({ status: reviewStatus });
  const convRead = useConventions({
    status: "DRAFT" as ConventionStatus,
    ...(sourceId ? { sourceId } : {}),
  });
  const memRead = useFacts({ status: "DRAFT" });
  const { data: recommendations, isLoading: recsLoading } = recsRead;
  const { data: draftConventions, isLoading: convLoading } = convRead;
  const { data: draftMemories, isLoading: memLoading } = memRead;
  const { data: routedConflicts } = useRoutedConflicts();

  const isLoading = recsLoading || convLoading || memLoading;
  // Only the arms this view lists count (the two narrowings in `items` below),
  // and `!data` keeps a failed background refetch on the rows it already had.
  const failedReads = [
    ...(sourceId ? [] : [recsRead]),
    ...(isPendingQueue ? [convRead] : []),
    ...(!sourceId && isPendingQueue ? [memRead] : []),
  ].filter((read) => read.isError && !read.data);
  // The Kind counts sum the reads that landed, so after a failure they would
  // show a false "All 0". They wait for every read.
  const countsKnown = failedReads.length === 0;

  const items = useMemo<InboxItem[]>(() => {
    const merged: InboxItem[] = [];
    // The inbox unions four queries, and a proposal can own a draft in the other
    // three, so the union is de-duplicated or one atom shows as two rows. The
    // Recommendation survives: it carries the provenance, source link and
    // contributor count, and approving it activates the hidden draft.
    const claimed = claimedDraftIds(sourceId ? [] : (recommendations ?? []));
    /**
     * Two DIFFERENT narrowings, and they drop different arms.
     *
     * `?sourceId=` keeps the rules and drops the other three (only a rule
     * carries a source). A non-pending `?status=` is the mirror image: it keeps
     * the PROPOSALS and drops the three DRAFT arms, because a draft convention
     * has no dismissed state and listing DRAFT rows under "dismissed" would
     * file four different things as one.
     */
    for (const c of isPendingQueue ? (draftConventions ?? []) : []) {
      if (c.recommendationId && claimed.proposalIds.has(c.recommendationId)) {
        continue;
      }
      merged.push(normalizeDraftConv(c));
    }
    if (!sourceId) {
      // A proposal held against a live rule is already the conflict card above
      // the rows (`conflictClaimedProposalIds`); listing it again as a row gave
      // it a second Approve that could not say which rule to keep.
      const heldByCard = isPendingQueue
        ? conflictClaimedProposalIds(routedConflicts)
        : new Set<string>();
      for (const r of recommendations ?? []) {
        if (heldByCard.has(r.id)) continue;
        merged.push(normalizeRec(r));
      }
      for (const m of isPendingQueue ? (draftMemories ?? []) : []) {
        if (claimed.memoryIds.has(m.id)) continue;
        merged.push(normalizeDraftMemory(m));
      }
    }
    merged.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    return merged;
  }, [
    recommendations,
    draftConventions,
    draftMemories,
    routedConflicts,
    sourceId,
    isPendingQueue,
  ]);

  // Space names for scope labels come from the workspace store (same source
  // the Approve dialog reads) - the recommendation payload itself carries only
  // ids, so resolving here avoids a backend change.
  const scopeNames = useMemo<ScopeNames>(() => {
    const spaces = new Map<string, string>();
    for (const p of activeWorkspace?.spaces ?? []) spaces.set(p.id, p.name);
    return { spaces };
  }, [activeWorkspace]);

  // Group before filtering so tab counts and rows agree (a group is always a
  // single kind, so the kind filter applies cleanly to grouped rows).
  const fannedRows = useMemo(
    () => groupRows(items, scopeNames),
    [items, scopeNames],
  );
  // Row keys of the stacks "Review one by one" opened. Page state, like
  // expansion, so it survives a stack's row unmounting.
  const [unstacked, setUnstacked] = useState<ReadonlySet<string>>(NO_KEYS);
  // A stack is one kind too, so the same holds after stacking.
  const groupedAll = useMemo(
    () => stackRows(fannedRows, unstacked),
    [fannedRows, unstacked],
  );
  useEffect(() => {
    const live = new Set(fannedRows.map((row) => row.item.key));
    setUnstacked((prev) => {
      const next = new Set([...prev].filter((key) => live.has(key)));
      return next.size === prev.size ? prev : next;
    });
  }, [fannedRows]);

  // Rows inside an open undo window are hidden, not gone: nothing is written
  // yet, so they are still `groupedAll` rows and return if the window is
  // cancelled. The refetch drops them for real and prunes this set (see the
  // effect below).
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(NO_KEYS);
  const activeRows = useMemo(
    () =>
      hiddenKeys.size === 0
        ? groupedAll
        : groupedAll.filter((row) => !hiddenKeys.has(row.item.key)),
    [groupedAll, hiddenKeys],
  );

  // The selection is held over every row, not the filtered view: ticking six
  // rows under `Rules` and approving from `All` writes those six. A key that has
  // left the list (approved, dismissed, or filtered away by `?sourceId=`) is
  // pruned, so the bar's count never exceeds what the batch will act on.
  const [selected, setSelected] = useState<ReadonlySet<string>>(NO_KEYS);
  // The column head pins under the floating controls, at their measured height.
  const [chromeHeight, setChromeHeight] = useState(0);
  const { midLabel } = useScopeVocabulary();
  // A reviewer-chosen scope per row (the row's `Space ▾`), carried to the write.
  const [scopeOverrides, setScopeOverrides] = useState<
    ReadonlyMap<string, ScopeOverride>
  >(new Map());
  /**
   * How far the list is open and which rows are open live in the URL, as
   * `?shown=` (rows in the window) and `?open=` (one per expanded row), so Back
   * returns to the same view. The selection stays in memory: a tick is a gesture
   * in progress, not a place to return to.
   *
   * One updater per event, with `replace` (see `url-filter.ts`): opening a row or
   * a page is a lens on this destination, not a step Back should walk.
   */
  const writeView = useCallback(
    (view: { shown?: string | null; open?: readonly string[] }) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (view.shown !== undefined) {
            if (view.shown) next.set("shown", view.shown);
            else next.delete("shown");
          }
          if (view.open !== undefined) {
            next.delete("open");
            for (const key of view.open) next.append("open", key);
          }
          return next;
        },
        { replace: true },
      ),
    [setSearchParams],
  );
  // Expansion is page state, not row state, because the keyboard path has to be
  // able to OPEN a connector row (`a` confirms scope instead of committing).
  // Not pruned with the maps below: a key whose row has gone matches no row,
  // and pruning on arrival would drop the open rows Back is restoring before
  // their rows load. `setExpanded` drops the dead keys on the next write.
  const expandedKeys = useMemo<ReadonlySet<string>>(
    () => new Set(searchParams.getAll("open")),
    [searchParams],
  );
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  // Held how-to edits are rows from their own read, and the server filters them
  // to ones this viewer can decide, so each holds a tick and a `Space` pick like
  // any other row. One document's review shows none.
  const heldHowTos = useShownHeldHowToEdits();
  const heldHowToKeys = useMemo(
    () => (sourceId ? [] : heldHowTos.map(heldHowToKey)),
    [heldHowTos, sourceId],
  );

  // One prune for every per-key map on the page: a row that has left the server's
  // list must not keep a tick, a scope override or the focus ring.
  useEffect(() => {
    const live = new Set([
      ...groupedAll.map((row) => row.item.key),
      ...heldHowToKeys,
    ]);
    const pruneSet = (prev: ReadonlySet<string>): ReadonlySet<string> => {
      const next = new Set([...prev].filter((key) => live.has(key)));
      return next.size === prev.size ? prev : next;
    };
    setSelected(pruneSet);
    setHiddenKeys(pruneSet);
    setScopeOverrides((prev) => {
      const next = new Map(
        [...prev].filter(([key]) => live.has(key)),
      ) as ReadonlyMap<string, ScopeOverride>;
      return next.size === prev.size ? prev : next;
    });
    setFocusedKey((prev) => (prev && live.has(prev) ? prev : null));
  }, [groupedAll, heldHowToKeys]);

  // The three filters are read ACROSS each other: the Kind chips count what the
  // chosen source and query admit, the Source list counts what the chosen kind
  // and query admit. A chip that counted the unfiltered list would promise rows
  // the click cannot produce.
  const byKind = useCallback(
    (rows: RenderRow[]) =>
      filterReviewRows(rows, { kind: kindFilter }, factsOf),
    [kindFilter],
  );
  const bySource = useCallback(
    (rows: RenderRow[]) =>
      filterReviewRows(rows, { source: sourceFilter }, factsOf),
    [sourceFilter],
  );
  const byQuery = useCallback(
    (rows: RenderRow[]) => filterReviewRows(rows, { query }, factsOf),
    [query],
  );

  // Narrowed, then ordered - the whole match set, before the page window.
  // Selection, the bulk bar and the keyboard all read THIS, never the window.
  const matchingRows = useMemo(
    () =>
      sortReviewRows(
        byQuery(bySource(byKind(activeRows))),
        sortOrder,
        sortFactsOf,
      ),
    [activeRows, byKind, bySource, byQuery, sortOrder],
  );

  /**
   * Infinite scroll: how many pages are open.
   *
   * It resets, and the focus ring with it, whenever the narrowing changes. A
   * cursor left on row 60 of the previous filter is a keystroke away from
   * approving a row nobody can see. It is read from `?shown=` (see `writeView`)
   * and does not reset on arrival, because arriving is Back restoring a window.
   */
  const pagesShown = parseReviewShown(searchParams.get("shown"));
  const setPagesShown = (pages: number): void => {
    if (pages !== pagesShown) writeView({ shown: reviewShownParam(pages) });
  };
  const narrowing = [kindFilter, sourceFilter, query, sortOrder, sourceId].join(
    "\u0000",
  );
  const narrowingRef = useRef(narrowing);
  const windowOpened = searchParams.has("shown");
  useEffect(() => {
    if (narrowingRef.current === narrowing) return;
    narrowingRef.current = narrowing;
    if (windowOpened) writeView({ shown: null });
    setFocusedKey(null);
  }, [narrowing, windowOpened, writeView]);

  const page = useMemo(
    () => reviewWindow(matchingRows, pagesShown),
    [matchingRows, pagesShown],
  );
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // What is on screen. Everything that decides *what a gesture acts on* reads
  // `matchingRows`; only rendering reads this.
  const visibleRows = page.rows as RenderRow[];
  // The conflicts render as the queue's first rows, so the queue's own empty
  // test has to count them. They answer the same search and Kind menu as the
  // rows (`conflictMatchesReview`). One document's review shows no conflict.
  const conflictFilter = { query, kind: kindFilter, source: sourceFilter };
  const shownConflictCount = useRoutedConflictCount(conflictFilter);
  const conflictCount = sourceId ? 0 : shownConflictCount;
  // Every conflict, filters aside: "nothing matched" vs "nothing to review".
  const conflictTotal = useRoutedConflictCount();
  // What the Kind menu's Conflicts entry counts: what the query and source admit.
  const conflictKindCount = useRoutedConflictCount({
    ...conflictFilter,
    kind: "CONFLICT",
  });
  // held how-to edits are rows from their own read, like
  // the conflicts, and answer the same narrowing (`heldHowToMatchesReview`).
  // A row a batch has taken is gone from the counts, as a hidden proposal is.
  const notHiddenHowTo = (edit: HeldHowToEdit): boolean =>
    !hiddenKeys.has(heldHowToKey(edit));
  const shownHeldHowTos =
    useShownHeldHowToEdits(conflictFilter).filter(notHiddenHowTo);
  const heldHowToCount = sourceId ? 0 : shownHeldHowTos.length;
  const heldHowToTotal = heldHowTos.filter(notHiddenHowTo).length;
  const heldHowToKindCount = useShownHeldHowToEdits({
    ...conflictFilter,
    kind: "HOW_TO",
  }).filter(notHiddenHowTo).length;
  const hasMore = page.to < page.total;

  // Re-arms on every dep change: once a page opens the observer is rebuilt, and
  // if the sentinel is still in view it fires again immediately - so one long
  // scroll keeps opening pages without a click. The `hasMore` guard is what
  // stops it, and the `typeof` guard is for jsdom, which ships no
  // IntersectionObserver and no layout to drive one.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore) return;
    if (typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          writeView({ shown: reviewShownParam(pagesShown + 1) });
        }
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, pagesShown, writeView]);

  // Origins present in the queue, most-populated first, counted over the rows
  // the other two filters admit.
  const originCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of byQuery(byKind(activeRows))) {
      const origin = originOf(row.item);
      counts.set(origin, (counts.get(origin) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [activeRows, byKind, byQuery]);

  /**
   * What the Kind chips count: everything the OTHER two filters admit.
   *
   * These stay counts of the match set, not of the page - true here only
   * because the merge is client-side, so the whole corpus is in hand. A later
   * move to a server-paged endpoint inherits a lie unless the counts move to the
   * server with it (D's question (b)).
   */
  const kindCounts = useMemo(() => {
    const rows = byQuery(bySource(activeRows));
    const of = (kind: RenderRow["item"]["kind"]) =>
      rows.filter((row) => row.item.kind === kind).length;
    return {
      ALL: rows.length + conflictKindCount + heldHowToKindCount,
      RULE: of("RULE"),
      MEMORY: of("MEMORY"),
      CONFLICT: conflictKindCount,
      HOW_TO: heldHowToKindCount,
    };
  }, [activeRows, byQuery, bySource, conflictKindCount, heldHowToKindCount]);

  // A filter that offers one value is a control with nothing to do - and the
  // chosen value can outlive the rows that justified it, so it is dropped when
  // the origin it names has left the queue.
  const showSourceFilter = originCounts.length > 1;
  // Through a ref for the same reason the query writer is: `setSourceFilter`
  // closes over a URL writer and is a new function every render, so listing it
  // as a dependency would re-arm this effect on every render of the page.
  const dropStaleSource = useRef(setSourceFilter);
  dropStaleSource.current = setSourceFilter;
  useEffect(() => {
    if (
      sourceFilter !== ALL_SOURCES &&
      !originCounts.some(([origin]) => origin === sourceFilter)
    ) {
      dropStaleSource.current(ALL_SOURCES);
    }
  }, [originCounts, sourceFilter]);

  /**
   * Is the queue narrowed right now? Read by the `Clear filters` button, the
   * "nothing matched" empty state and the sweep: zero rows can mean a clear queue
   * or a filtered one.
   *
   * `sourceId` is deliberately left out. That is the one-document mode arriving
   * from a citation chip, and it has its own banner with its own way out.
   */
  const isFiltered =
    kindFilter !== "ALL" ||
    sourceFilter !== ALL_SOURCES ||
    query.trim().length > 0;

  const clearFilters = () => {
    setKindFilter("ALL");
    setSourceFilter(ALL_SOURCES);
    setQuery("");
  };

  const selectedRows = useMemo(
    () => activeRows.filter((row) => selected.has(row.item.key)),
    [activeRows, selected],
  );
  // Over every held edit, not the filtered view, as `selectedRows` is.
  const selectedHowTos = useMemo(
    () =>
      heldHowTos.filter((edit) => {
        const key = heldHowToKey(edit);
        return selected.has(key) && !hiddenKeys.has(key);
      }),
    [heldHowTos, selected, hiddenKeys],
  );
  /**
   * What `Select all` selects: the whole match set, not the page. Paging is
   * client-side, so every matching row is already in memory. The label spells
   * out which set it means.
   *
   * A plain filter, not a memo: the list is tens of rows.
   */
  const selectableMatching = matchingRows.filter((row) => canActOn(row.item));
  /**
   * The held how-to rows a box can take, in the order they are drawn: above
   * the proposals, all of them (they are never paged). Only in the pending
   * queue, where every other row's box is.
   */
  const selectableHowToKeys =
    isPendingQueue && !sourceId ? shownHeldHowTos.map(heldHowToKey) : [];
  /** What `Select all` and the head's box take: the how-tos, then the rows. */
  const selectableMatchingKeys = [
    ...selectableHowToKeys,
    ...selectableMatching.map((row) => row.item.key),
  ];
  /** The toolbar's selection line has rows to speak for. */
  const showsSelectionLine =
    !isLoading && (visibleRows.length > 0 || selectableHowToKeys.length > 0);
  /**
   * What a shift-click can sweep: the rows ON SCREEN that a checkbox would
   * accept, in the order they are drawn.
   *
   * `visibleRows`, not `matchingRows`. Every other gesture on this page
   * reads the match set on purpose, but a RANGE is a thing you drag your eye
   * across and there is no gesture meaning "everything from here to a row that
   * has not been paged in". The window is a prefix of the match set, so the two
   * only differ below the fold, which is exactly where a range should stop.
   */
  const range = useRangeSelect([
    ...selectableHowToKeys,
    ...visibleRows
      .filter((row) => canActOn(row.item))
      .map((row) => row.item.key),
  ]);

  const clearSelection = () => {
    range.clearAnchor();
    setSelected(new Set());
  };

  /** The head's box: every selectable match, as the toolbar's "Select all" is. */
  const allMatchingSelected =
    selectableMatchingKeys.length > 0 &&
    selectableMatchingKeys.every((key) => selected.has(key));

  /**
   * Takes the rows a gesture just acted on out of the selection and leaves the
   * rest alone. The bulk bar passes the whole selection, so it still empties,
   * while a one-row quick approve or the keyboard's `a`/`d` keeps the other ticks.
   */
  const deselect = (keys: readonly string[]) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const key of keys) next.delete(key);
      return next.size === prev.size ? prev : next;
    });

  const approveMutation = useApproveRecommendation();
  const bulkApprove = useBulkApproveRecommendations();
  const bulkDismiss = useBulkDismissRecommendations();
  const approveBatch = useApproveInboxBatch();
  const dismissBatch = useDismissInboxBatch();
  const batchPending = approveBatch.isPending || dismissBatch.isPending;

  // The bar's Approve carries the number it will actually WRITE. Since the
  // connector gate came off (see `partitionSelection`) nothing is refused, so
  // this now equals the selection for every ordinary page - but it is still
  // derived from the partition rather than from `selected.size`, because the
  // partition is what the batch acts on and a second way to count it is how the
  // two drift.
  const approvableCount = useMemo(
    () =>
      countTargets(
        partitionSelection(
          selectedRows,
          "approve",
          scopeOverrides,
          selectedHowTos,
        ).targets,
      ),
    [selectedRows, scopeOverrides, selectedHowTos],
  );

  /**
   * The same derivation for Dismiss, on the verb where a wrong count costs more.
   *
   * It counts proposals, not rows. A collapsed Space fan-out is one row carrying
   * N recommendation ids (`groupRows`), and `partitionSelection` expands `recIds`
   * for both verbs.
   *
   * No overrides: a dismiss discards the row, so a `Space` pick is irrelevant.
   */
  const dismissableCount = useMemo(
    () =>
      countTargets(
        partitionSelection(selectedRows, "dismiss", new Map(), selectedHowTos)
          .targets,
      ),
    [selectedRows, selectedHowTos],
  );

  // The mutations, reachable from a timer that may outlive this render - and
  // from the unmount cleanup, where reading them off a stale closure would fire
  // the wrong batch or none at all.
  const mutationsRef = useRef({ approve: approveBatch, dismiss: dismissBatch });
  mutationsRef.current = { approve: approveBatch, dismiss: dismissBatch };
  const deferredRef = useRef<DeferredBatch | null>(null);
  const batchSeq = useRef(0);
  // The badge's view of "decided but not yet written". See
  // `stores/triage-deferred.ts`.
  const deferTriage = useTriageDeferredStore((state) => state.defer);
  const settleDeferred = useTriageDeferredStore((state) => state.settle);

  /**
   * Puts a batch's rows back on the list: all of them, not only the failed ones.
   * `SettledBatch` carries counts, not per-row verdicts, and the caller has
   * already invalidated the queue. The refetch drops whichever rows landed and the
   * prune effect above clears them from `hiddenKeys`, so what stays visible is
   * what is still pending on the server.
   */
  const restoreHidden = useCallback((keys: readonly string[]) => {
    const back = new Set(keys);
    setHiddenKeys((prev) => new Set([...prev].filter((k) => !back.has(k))));
  }, []);

  /**
   * Write the batch that is waiting, now.
   *
   * Called when the window elapses, when a second batch starts (a new gesture
   * never *drops* the previous one - that would be an undo the user did not
   * ask for), on unmount, and from the `pagehide` flush below. Navigating away is
   * not an undo: only Undo is.
   */
  const commitDeferred = useCallback(() => {
    const pending = deferredRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    deferredRef.current = null;
    // The batch hook's own `onSettled` settles the ledger, not this call-site
    // callback: react-query drops a call-site callback once the observer has no
    // listeners, which is the usual case for the unmount cleanup below. What
    // stays here is the page-local un-hide.
    mutationsRef.current[pending.verb].mutate(pending.input, {
      onSuccess: (result) => {
        if (result.failed > 0) restoreHidden(pending.keys);
      },
      onError: () => restoreHidden(pending.keys),
    });
  }, [restoreHidden]);

  useEffect(() => () => commitDeferred(), [commitDeferred]);

  /**
   * The undo window must not outlive the page.
   *
   * `commitDeferred` runs on unmount, which misses the document going away, so
   * this flushes the pending batch on `pagehide`. It cannot reuse
   * `commitDeferred`, because react-query and the axios interceptor are async and
   * a page being torn down does not wait. `flushInboxBatchOnUnload` dispatches
   * synchronously with `keepalive`. `visibilitychange` would end the undo window
   * on an ordinary tab switch.
   */
  useEffect(() => {
    const flush = () => {
      const pending = deferredRef.current;
      if (!pending) return;
      clearTimeout(pending.timer);
      deferredRef.current = null;
      // Settle the ledger here: the batch hook's `onMutate` normally closes it and
      // this flush does not go through react-query. `pagehide` is not always the
      // end of the document (a bfcache restore brings the heap back with the batch
      // still in `batches`), so an unsettled entry would skew the badge. It uses
      // `getState()` so the effect's deps stay `[activeWorkspace?.id]`.
      useTriageDeferredStore.getState().settle(pending.toastId);
      flushInboxBatchOnUnload(
        pending.verb,
        activeWorkspace?.id ?? "",
        pending.input.targets,
      );
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [activeWorkspace?.id]);

  /**
   * Cancels the batch that is waiting, the one this button belongs to.
   *
   * `toastId` matters because a second gesture commits the first batch and opens
   * its own, while the first batch's toast stays on screen for its 10 s. Undo on
   * that stale toast must not cancel whatever is pending now. The outcome toast
   * clears the intent's `action` (see `inbox-batch.ts`) for the same reason.
   *
   * The keyboard's `u` passes nothing: it cancels what is pending.
   */
  const undoDeferred = useCallback(
    (toastId?: string) => {
      const pending = deferredRef.current;
      if (!pending) return;
      if (toastId !== undefined && toastId !== pending.toastId) return;
      clearTimeout(pending.timer);
      deferredRef.current = null;
      settleDeferred(pending.toastId);
      toast.dismiss(pending.toastId);
      // The rows come back exactly as they were, ticks included - an undo that
      // restored the list but not the selection would leave the reviewer
      // re-picking rows they had already picked.
      const restored = new Set(pending.keys);
      setHiddenKeys(
        (prev) => new Set([...prev].filter((k) => !restored.has(k))),
      );
      setSelected(new Set(pending.selectionBefore));
    },
    [settleDeferred],
  );

  /**
   * One gesture, one fan-out, one sentence, and nothing is written for 10 s.
   *
   * Every fast path lands here: the bulk bar, the keyboard's `a`/`d` and a row's
   * quick Approve. The deliberate paths (committing from the inline editor, or
   * dismissing through the row's confirm popover) write immediately: each
   * gesture gets one safety net, a confirmation or an undo.
   *
   * The batch hook composes the outcome sentence, including the refusal clause,
   * so this call site cannot report "Approved 19" while skipping two.
   */
  const runBatchOn = (
    rows: RenderRow[],
    verb: "approve" | "dismiss",
    howTos: readonly HeldHowToEdit[] = [],
  ) => {
    const { targets } = partitionSelection(rows, verb, scopeOverrides, howTos);
    const written = countTargets(targets);
    // Nothing writable: never fire an empty batch, which would toast a success
    // carrying a zero. Reachable only from an empty selection now that no row
    // is refused, but it is the same guard either way.
    if (written === 0) return;

    commitDeferred();

    const keys = [
      ...rows.map((row) => row.item.key),
      ...howTos.map(heldHowToKey),
    ];
    const toastId = `inbox-batch-${++batchSeq.current}`;
    const input: InboxBatchInput = { targets, toastId };
    const timer = setTimeout(() => {
      deferredRef.current = null;
      mutationsRef.current[verb].mutate(input, {
        // Same rollback `commitDeferred` applies (see `restoreHidden`). Both
        // paths write the same batch, so both owe the rows the same honesty
        // about whether it landed. The ledger settles in the hook, for the
        // reason `commitDeferred` gives.
        onSuccess: (result) => {
          if (result.failed > 0) restoreHidden(keys);
        },
        onError: () => restoreHidden(keys),
      });
    }, UNDO_WINDOW_MS);
    deferredRef.current = {
      verb,
      input,
      keys,
      toastId,
      timer,
      selectionBefore: [...selected],
    };

    setHiddenKeys((prev) => new Set([...prev, ...keys]));
    // Tell the sidebar badge these are decided. The rows leave this page at once
    // and the server holds them for 10s, so the badge would read high for the
    // whole window. It counts rows, not proposals, matching what this page draws
    // (`useContextInboxCount`).
    deferTriage(toastId, keys.length);
    // Every row in the gesture was written, so it leaves the bar, and only it
    // (see `deselect`).
    deselect(keys);

    const { text } = summarizeBatch({
      verb: verb === "approve" ? "Approving" : "Dismissing",
      written,
      failed: 0,
    });
    toast(text, {
      id: toastId,
      duration: UNDO_WINDOW_MS,
      // Bound to THIS batch's id, not to "whatever is pending" - see
      // `undoDeferred`. A toast outlives the window it was opened for.
      action: { label: "Undo", onClick: () => undoDeferred(toastId) },
    });
  };

  const runBatch = (verb: "approve" | "dismiss") =>
    runBatchOn(selectedRows, verb, selectedHowTos);
  const updateConvMutation = useUpdateConvention();
  const archiveConvMutation = useArchiveConvention();
  const updateMemMutation = useUpdateFact();
  const archiveMemMutation = useArchiveFact();

  /**
   * Takes a row off the list the moment its write leaves, and puts it back if
   * the write fails.
   *
   * A recommendation is removed from the query cache itself
   * (`dropFromInboxCaches`). A draft convention or memory goes through shared
   * `useUpdate*` hooks, so it reuses the page-local `hiddenKeys` instead. A
   * hidden row whose write failed is never pruned, so the rollback restores it.
   */
  const hideWhilePending = (key: string) => {
    setHiddenKeys((prev) => new Set([...prev, key]));
    return {
      onError: () =>
        setHiddenKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        }),
    };
  };

  // Approve a row. `edited` is supplied when the user committed from the inline
  // editor (carrying any field/scope tweaks); a bare quick-approve passes none
  // and commits the row as-captured. Space fan-out groups always bulk-approve.
  const handleApprove = (row: RenderRow, edited?: EditableValues) => {
    const item = row.item;
    // A quick approve (collapsed, unedited) is the same gesture as the keyboard's
    // `a`, so it takes the same deferred writer and the same 10 s undo. A stack's
    // or a fan-out's Approve all does too. Only an edited commit writes
    // immediately, because it came from the editor. Dismiss all writes at once;
    // its confirm is its safety net.
    if (!edited) {
      runBatchOn([row], "approve");
      return;
    }
    if (item.source === "recommendation") {
      if (row.recIds.length > 1) {
        bulkApprove.mutate(row.recIds);
        return;
      }
      const recommendationId = item.recommendation.id;
      if (!edited) {
        approveMutation.mutate({ recommendationId });
        return;
      }
      const scope = {
        scopeLevel: edited.scopeLevel,
        spaceId: edited.spaceId || undefined,
      };
      approveMutation.mutate(
        isBodyShape(item)
          ? { recommendationId, body: edited.body.trim(), ...scope }
          : {
              recommendationId,
              name: edited.name.trim(),
              description: edited.description.trim() || undefined,
              content: edited.content.trim() || undefined,
              ...scope,
            },
      );
      return;
    }

    const scopeData = edited
      ? {
          scopeLevel: edited.scopeLevel,
          spaceId: edited.spaceId || null,
        }
      : {};

    if (item.source === "draft-convention") {
      updateConvMutation.mutate(
        {
          conventionId: item.convention.id,
          data: {
            status: "ACTIVE",
            ...(edited ? { body: edited.body.trim() } : {}),
            ...scopeData,
          },
        },
        hideWhilePending(item.key),
      );
      return;
    }
    if (item.source === "draft-memory") {
      updateMemMutation.mutate(
        {
          memoryId: item.memory.id,
          data: {
            status: "ACTIVE",
            ...(edited
              ? {
                  name: edited.name.trim(),
                  description: edited.description.trim(),
                  content: edited.content.trim(),
                }
              : {}),
            ...scopeData,
          },
        },
        hideWhilePending(item.key),
      );
    }
  };

  const handleDismiss = (row: RenderRow) => {
    const item = row.item;
    // A recommendation needs no page-local hide: `useBulkDismissRecommendations`
    // drops it from the proposals cache itself, so it leaves this list and the
    // sidebar badge together.
    if (item.source === "recommendation") {
      bulkDismiss.mutate(row.recIds);
      return;
    }
    if (item.source === "draft-convention") {
      archiveConvMutation.mutate(
        item.convention.id,
        hideWhilePending(item.key),
      );
      return;
    }
    if (item.source === "draft-memory") {
      archiveMemMutation.mutate(item.memory.id, hideWhilePending(item.key));
    }
  };

  // Written whole to `?open=`, keeping only keys whose rows are still here.
  const setExpanded = (key: string, open: boolean) => {
    const live = new Set(groupedAll.map((row) => row.item.key));
    const kept = [...expandedKeys].filter(
      (openKey) => openKey !== key && live.has(openKey),
    );
    writeView({ open: open ? [...kept, key] : kept });
  };

  // "Review one by one". The stack opens where it stood (its rows sort as it
  // did, see `sortAs`) and the cursor lands on its newest.
  const unstack = (row: RenderRow) => {
    const stacked = row.stacked;
    if (!stacked) return;
    setUnstacked(
      (prev) => new Set([...prev, ...stacked.map((entry) => entry.item.key)]),
    );
    setFocusedKey(stacked[0].item.key);
  };

  const toggleSelect = (key: string) => {
    // Ticking a box (or hitting `x`) is what MOVES the anchor; expanding a row
    // is not a selection.
    range.anchorAt(key);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const extendSelection = (key: string) =>
    setSelected((prev) => new Set([...prev, ...range.extendTo(key)]));

  /**
   * Keyboard triage, and the gesture the review-speed goal is
   * measured on (*a week of proposals in under three minutes*).
   *
   * `a` on a connector row EXPANDS it rather than committing - the same
   * throttle the mouse path enforces, one keystroke over. A keyboard shortcut
   * that bypassed the scope confirmation would be a second door into the graph.
   * Every key is inert while the caret is in a field: the inline editor is a
   * textarea, and `d` while someone is typing a convention body would dismiss
   * the row they are editing.
   */
  const focusedRow =
    matchingRows.find((row) => row.item.key === focusedKey) ?? null;

  /**
   * The cursor walks the MATCH SET, not the page, and opens whatever page
   * it lands on. `j` at the bottom of a page pulling the next one is the
   * difference between a keyboard sweep and a keyboard sweep that stops every
   * 25 rows - and it is why the ceiling below is `matchingRows.length`.
   */
  const ensureVisible = (index: number) =>
    setPagesShown(Math.max(pagesShown, pagesToReach(index)));

  const moveFocus = (delta: 1 | -1) => {
    if (matchingRows.length === 0) return;
    const index = matchingRows.findIndex((row) => row.item.key === focusedKey);
    const next =
      index === -1
        ? delta === 1
          ? 0
          : matchingRows.length - 1
        : Math.min(matchingRows.length - 1, Math.max(0, index + delta));
    ensureVisible(next);
    setFocusedKey(matchingRows[next].item.key);
  };

  // Move off a row that is about to leave the list, so a repeated keystroke
  // sweeps the queue instead of stalling on a row that has gone.
  const focusPast = (row: RenderRow) => {
    const index = matchingRows.findIndex((r) => r.item.key === row.item.key);
    const nextIndex = index + 1 < matchingRows.length ? index + 1 : index - 1;
    const next = matchingRows[nextIndex] ?? null;
    if (next) ensureVisible(nextIndex);
    setFocusedKey(next ? next.item.key : null);
  };

  const actOnFocused = (verb: "approve" | "dismiss") => {
    const row = focusedRow;
    if (!row || !canActOn(row.item)) return;
    // `a` approves on every row, connector rows included, so a `j`/`a` sweep does
    // not stall on the rows it is there to clear.
    focusPast(row);
    runBatchOn([row], verb);
  };

  // The handler is re-created every render (it closes over the filtered list and
  // the selection); the LISTENER is bound once and reads the current one, so a
  // stale closure can neither act on stale rows nor leak a listener.
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isTypingTarget(event.target)) return;

    switch (event.key) {
      case "j":
        moveFocus(1);
        break;
      case "k":
        moveFocus(-1);
        break;
      case "x":
        if (focusedRow && canActOn(focusedRow.item))
          toggleSelect(focusedRow.item.key);
        break;
      case "a":
        actOnFocused("approve");
        break;
      case "d":
        actOnFocused("dismiss");
        break;
      case "u":
        // The undo toast's button is a mouse target; a hand on the keys needs
        // the window to be cancellable without leaving them.
        undoDeferred();
        break;
      case "Escape":
        if (selected.size > 0) clearSelection();
        else setFocusedKey(null);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyHandlerRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  return (
    <ContextPage
      // Part E moved Review off the settings shell (`max-w-4xl` centred) - a
      // reading column for a form, not a work surface for a queue. Slice 5 then
      // made that the DEFAULT for every context page, so the opt-out is gone.
      title={t("recommendations.title")}
      description={t("recommendations.description")}
      // The pinned chrome below carries its own vertical padding, so the shell's
      // default gap is overridden to avoid a void between the controls and the
      // first row. Same value as `/knowledge`.
      className="gap-3 md:gap-4"
    >
      {/* The queue is ONE child of `ContextPage`. Its shell puts a gap
          between children, and it was spending it twice over between a search
          box, its chips and the rows they filter. Wrapping the toolbar, the
          counters and the list in one block lets them keep a `gap-2` of their
          own, and gives the pinned bar below a single positioning context
          instead of three siblings that scroll independently under it. */}
      <div className="flex flex-col gap-2">
        {/* The pinned band is a `StickyChrome`, the same one `/knowledge` floats
            its controls on. `top-[--app-header-h]` lives in the shared component
            so the filters do not pin behind the app's own sticky toolbar.
            `onHeightChange` feeds the sticky column head that pins below this
            layer (`review-columns.tsx`). */}
        <StickyChrome onHeightChange={setChromeHeight}>
          <LibraryToolbar
            query={query}
            onQueryChange={setQuery}
            placeholder="Search suggestions"
            // `searchbox`, not a second `textbox` on a page whose rows expand
            // into textareas - see the prop's own note.
            inputType="search"
            filters={
              <>
                {/* Kind menu, like the `Source` menu beside it. It describes a
                    mixed queue, so it is hidden when filtered to one document:
                    there is only one kind there. */}
                {!sourceId && (
                  <FilterPill
                    value={kindFilter}
                    onValueChange={(next) =>
                      setKindFilter(next as ReviewKindFilter)
                    }
                    active={kindFilter !== "ALL"}
                    label="Kind"
                    ariaLabel="Filter by kind"
                    placeholder="Kind"
                  >
                    <SelectItem value="ALL">All kinds</SelectItem>
                    {REVIEW_KIND_OPTIONS.map(([key, label]) => (
                      <SelectItem key={key} value={key}>
                        {label}
                        {countsKnown && (
                          <span className="ml-1.5 tabular-nums text-text-tertiary">
                            {kindCounts[key]}
                          </span>
                        )}
                      </SelectItem>
                    ))}
                  </FilterPill>
                )}

                {/* `Source ▾` - the origin filter, rendered only when the queue
                    holds more than one origin: a dropdown whose every choice
                    shows the same rows teaches nothing. */}
                {!sourceId && showSourceFilter && (
                  <FilterPill
                    value={sourceFilter}
                    onValueChange={setSourceFilter}
                    active={sourceFilter !== ALL_SOURCES}
                    label="Source"
                    ariaLabel="Source"
                  >
                    <SelectItem value={ALL_SOURCES}>All sources</SelectItem>
                    {originCounts.map(([origin, count]) => (
                      <SelectItem key={origin} value={origin}>
                        {origin} {count}
                      </SelectItem>
                    ))}
                  </FilterPill>
                )}

                <FilterPill
                  value={sortOrder}
                  onValueChange={(next) =>
                    sortParam.set(next === "newest" ? null : next)
                  }
                  // Sort never narrows, so it never raises - but it carries the
                  // divider that separates *what is in the list* from *what
                  // order it is in*. Same treatment as `/knowledge`'s.
                  active={false}
                  icon={ArrowUpDown}
                  ariaLabel="Sort"
                  className="ml-auto"
                >
                  {REVIEW_SORTS.map((option) => (
                    <SelectItem key={option} value={option}>
                      {REVIEW_SORT_LABELS[option]}
                    </SelectItem>
                  ))}
                </FilterPill>
              </>
            }
            /**
             * One caption line: the metadata about the list (which document it
             * is scoped to, how much of it you are looking at, and the link to
             * the shortcuts sheet). `/knowledge` makes the same split.
             *
             * It renders while `isFiltered` even with zero rows, because the way
             * out of a filter that matched nothing has to survive the list
             * disappearing: it carries `Clear filters`.
             */
            footer={
              (sourceId ||
                !isPendingQueue ||
                isFiltered ||
                showsSelectionLine) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-text-tertiary">
                  {/* One-document mode, arriving from a citation chip. It was a
                      full-width bordered card above the toolbar; inside the
                      pinned panel it is still on screen at row 400, which is
                      where the question "wait, why is this queue so short?"
                      actually gets asked. */}
                  {sourceId && (
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-text-secondary">
                        {t("recommendations.reviewingSource", {
                          source:
                            filteredSource?.name ??
                            t("recommendations.thatFile"),
                        })}
                      </span>
                      <button
                        type="button"
                        onClick={clearSourceFilter}
                        className="shrink-0 text-text-tertiary underline-offset-2 transition-colors hover:text-text-primary hover:underline"
                      >
                        {t("recommendations.showEverything")}
                      </button>
                      <span aria-hidden className="h-3 w-px bg-border/70" />
                    </span>
                  )}

                  {/*
                    A settled queue says it is settled. Every row here is already
                    decided and has no action, so without this a reader would take
                    the list for a broken queue instead of an archive.
                  */}
                  {!isPendingQueue && (
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-text-secondary">
                        {reviewStatus === "DISMISSED"
                          ? "Dismissed suggestions. Nothing here is waiting on you."
                          : "Approved suggestions. Nothing here is waiting on you."}
                      </span>
                      <button
                        type="button"
                        onClick={() => statusParam.set(null)}
                        className="shrink-0 text-text-tertiary underline-offset-2 transition-colors hover:text-text-primary hover:underline"
                      >
                        Back to the queue
                      </button>
                      <span aria-hidden className="h-3 w-px bg-border/70" />
                    </span>
                  )}

                  {showsSelectionLine && (
                    <>
                      {selectableMatchingKeys.length > 0 && (
                        <button
                          type="button"
                          className="font-medium text-text-secondary hover:text-text-primary hover:underline"
                          onClick={() =>
                            setSelected((prev) => {
                              const next = new Set(prev);
                              for (const key of selectableMatchingKeys)
                                next.add(key);
                              return next;
                            })
                          }
                        >
                          {/* D question (a), on screen: which set is this? The
                              word only appears when the two sets differ, so it
                              reads as information rather than as boilerplate. */}
                          Select all {selectableMatchingKeys.length}
                          {hasMore ? " matching" : ""}
                        </button>
                      )}
                      {selected.size > 0 && (
                        <button
                          type="button"
                          className="font-medium text-text-secondary hover:text-text-primary hover:underline"
                          onClick={clearSelection}
                        >
                          Clear
                        </button>
                      )}
                      {hasMore && (
                        <span className="select-none tabular-nums">
                          Showing {page.to} of {page.total}
                        </span>
                      )}
                    </>
                  )}

                  {/* One click back to the whole queue. It appears only when
                      something is narrowing it, so it reads as a way out rather
                      than as a permanent control. */}
                  {isFiltered && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="text-text-tertiary underline-offset-2 transition-colors hover:text-text-primary hover:underline"
                    >
                      Clear filters
                    </button>
                  )}

                  {/* The keys exist whether or not this line renders. This is one
                      link to the `?` sheet, where the legend lives. */}
                  {/* `pr-2.5`: the sort menu above ends its text 10px inside its
                      box (the pill's padding) and these end flush, so this insets
                      the right edge to the sort's text. */}
                  <button
                    type="button"
                    onClick={openShortcuts}
                    className="ml-auto hidden items-center gap-1.5 pr-2.5 text-xs text-text-tertiary transition-colors hover:text-text-primary sm:flex"
                  >
                    Shortcuts
                    <Kbd>?</Kbd>
                  </button>
                </div>
              )
            }
          />
        </StickyChrome>

        {/* The placeholder rows live in the list below (see `review-skeleton.tsx`),
            so this is the sentence a screen reader needs. */}
        {isLoading && (
          <p role="status" className="sr-only">
            Loading the review queue
          </p>
        )}

        {/* Rows the other reads did return stay listed under the card, so it
            says "all of" once there are any. */}
        {!isLoading && failedReads.length > 0 && (
          <LoadError
            what={
              visibleRows.length > 0 ? "all of the suggestions" : "suggestions"
            }
            onRetry={() => failedReads.forEach((read) => void read.refetch())}
            retrying={failedReads.some((read) => read.isFetching)}
          />
        )}

        {!isLoading &&
          failedReads.length === 0 &&
          visibleRows.length === 0 &&
          conflictCount === 0 &&
          heldHowToCount === 0 && (
            <>
              {/* `rounded-2xl`, matching the glass panel above and the list
                below: surfaces that sit next to each other on the
                floating-chrome layer share a radius, or they read as two
                components that happen to be adjacent. */}
              {sourceId ? (
                <div className="rounded-2xl border border-border bg-card p-8 text-center">
                  <p className="text-sm text-text-tertiary">
                    {t("recommendations.emptySource")}
                  </p>
                </div>
              ) : isFiltered &&
                (activeRows.length > 0 ||
                  conflictTotal > 0 ||
                  heldHowToTotal > 0) ? (
                <div className="rounded-2xl border border-border bg-card p-8 text-center">
                  <p className="text-sm text-text-tertiary">
                    {t("recommendations.emptyFiltered")}
                  </p>
                </div>
              ) : (
                <KbEmptyState
                  icon={CheckCircle2}
                  iconTone="emerald"
                  title={t("recommendations.empty")}
                  subtitle={t("recommendations.emptySubtitle")}
                />
              )}
            </>
          )}

        {/* The card renders while loading. Its border, radius and `divide-y`
            rhythm do not depend on the read, so only the rows are drawn empty and
            the queue does not snap into place when they arrive. */}
        {(isLoading ||
          visibleRows.length > 0 ||
          conflictCount > 0 ||
          heldHowToCount > 0) && (
          <TooltipProvider delayDuration={400}>
            {/* `rounded-2xl` - the list is the surface the glass panel floats
                above, and the design system pairs them at the same radius. */}
            {/* A card holding a column head and the list, as `/knowledge` holds
                its table. `overflow-clip`, not `hidden`, because `hidden` makes a
                scroll container and the sticky head would pin inside the card
                instead of under the page's floating controls. */}
            <div
              className="overflow-clip rounded-2xl border border-border bg-card"
              style={
                { "--chrome-h": `${chromeHeight}px` } as React.CSSProperties
              }
            >
              <ReviewColumnHeads
                spaceLabel={midLabel}
                selectAll={
                  selectableMatchingKeys.length > 0 && (
                    <Checkbox
                      checked={
                        allMatchingSelected
                          ? true
                          : selected.size > 0
                            ? "indeterminate"
                            : false
                      }
                      onCheckedChange={() => {
                        if (allMatchingSelected) {
                          clearSelection();
                          return;
                        }
                        setSelected(new Set(selectableMatchingKeys));
                      }}
                      aria-label={`Select all ${selectableMatchingKeys.length}`}
                    />
                  )
                }
              />
              <ul className="divide-y divide-border/60">
                {/* Routed contradictions the ladder could not auto-resolve, as
                  the first rows of the queue. Same list and divider rhythm; they
                  expand in place to both rules in full, because nobody should
                  supersede a rule from a summary. Renders nothing when there are
                  none. */}
                {!sourceId && <ConflictInboxRows filter={conflictFilter} />}
                {/* an agent's how-to edit that waits for
                  a person. Its own read like the conflicts above it, but in
                  the selection and the batch like the rows below it. */}
                {!sourceId && (
                  <HeldHowToRows
                    filter={conflictFilter}
                    hiddenKeys={hiddenKeys}
                    selection={
                      isPendingQueue
                        ? {
                            selected,
                            onToggle: toggleSelect,
                            onExtend: extendSelection,
                            onDecided: (key) => deselect([key]),
                          }
                        : undefined
                    }
                    spacePicks={scopeOverrides}
                    onSpacePick={(key, scope) =>
                      setScopeOverrides((prev) => {
                        const next = new Map(prev);
                        next.set(key, scope);
                        return next;
                      })
                    }
                  />
                )}
                {isLoading && <ReviewRowsSkeleton />}
                {visibleRows.map((row) => (
                  <InboxRow
                    key={row.item.key}
                    item={row.item}
                    groupCount={row.groupCount}
                    onUnstack={row.stacked ? () => unstack(row) : undefined}
                    editable={canActOn(row.item)}
                    selected={selected.has(row.item.key)}
                    focused={focusedKey === row.item.key}
                    expanded={expandedKeys.has(row.item.key)}
                    scopeOverride={scopeOverrides.get(row.item.key)}
                    onToggleExpand={() =>
                      setExpanded(row.item.key, !expandedKeys.has(row.item.key))
                    }
                    onFocusRow={() => setFocusedKey(row.item.key)}
                    onToggleSelect={() => toggleSelect(row.item.key)}
                    onShiftSelect={() => extendSelection(row.item.key)}
                    onScopeChange={(scope) =>
                      setScopeOverrides((prev) => {
                        const next = new Map(prev);
                        next.set(row.item.key, scope);
                        return next;
                      })
                    }
                    onApprove={(edited) => handleApprove(row, edited)}
                    onDismiss={() => handleDismiss(row)}
                  />
                ))}
              </ul>
            </div>
          </TooltipProvider>
        )}

        {/* Infinite scroll. The sentinel sits below the list and opens one more
            page when it comes into view; `rootMargin` starts the next page
            before the reader reaches the bottom, so a continuous scroll never
            stutters. No `root`: the default is the viewport, and `<main>`'s
            scrollport fills it, so the sentinel intersects on the way in. */}
        {!isLoading && hasMore && (
          <div
            ref={sentinelRef}
            data-testid="review-page-sentinel"
            className="h-px w-full"
            aria-hidden
          />
        )}
      </div>

      {/* The usage-and-time lane, below the queue because the queue is the work.
          It lands on this page rather than a route of its own, and renders
          nothing when both lanes are empty. */}
      <StaleQueuesSection />

      <FloatingBulkBar
        visible={selected.size > 0}
        count={selected.size}
        onClear={clearSelection}
        clearLabel="Clear selection"
        selectedLabel="selected"
        // The count is rows and the buttons are suggestions, and a stack makes one
        // row hold several. Saying what the rows hold makes the numbers agree.
        detail={
          dismissableCount !== selected.size
            ? `${dismissableCount} suggestion${dismissableCount === 1 ? "" : "s"}`
            : undefined
        }
      >
        <BulkBarButton
          icon={Check}
          label={`Approve ${approvableCount}`}
          disabled={batchPending || approvableCount === 0}
          onClick={() => runBatch("approve")}
        />
        {/* Not red: the batch waits out an Undo before it writes. */}
        <BulkBarButton
          icon={X}
          label={`Dismiss ${dismissableCount}`}
          disabled={batchPending || dismissableCount === 0}
          onClick={() => runBatch("dismiss")}
        />
      </FloatingBulkBar>

      {/* `<CoverageGaps />` was here, was unmounted by part D, and part E
          DELETED it (component, hook and endpoint) in one commit. Every one of its CTAs linked to `/context/review`, so on
          Review it was a panel pointing at the page you were already reading.
          The IDEA survives the deletion - *which Spaces have no Space-level
          rules* is a measurement, and Insights is the measurement screen - but
          a served route with no reader does not. */}
    </ContextPage>
  );
}
