// The one list's state, in one place.
//
// `knowledge.tsx` is presentation over this: the screen has five data sources
// and six controls, and one component owning all of them would be too large.
//
// The lens is a URL. `kind`, `status`, `sort` and `space` are search params,
// so a filtered state can be pasted into a message.
//
// Search is the exception: it stays in component state. Every keystroke
// writing a history entry would make Back unusable, and nobody links to a
// half-typed query.

import { useMemo, useState } from "react";

import { useSearchParams } from "react-router";

import { useAlwaysOnRules } from "@/lib/api/always-on-rules";
import {
  useAtomUsage,
  type AtomUsageResponse,
  type AtomUsageWindow,
} from "@/lib/api/context-overview";
import { useConventions } from "@/lib/api/conventions";
import { useFacts } from "@/lib/api/facts";
import { useHowTos } from "@/lib/api/how-tos";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import {
  indexRetirementsByRow,
  useRetirements,
  type AtomRetirement,
} from "@/lib/api/retirements";

import {
  DEFAULT_KNOWLEDGE_SORT,
  filterByUsage,
  indexAtomUsage,
  isUsageSort,
  parseUsageFilter,
  sortByUsage,
  type UsageFilter,
  type UsageIndex,
} from "./atom-usage-join";
import { EDIT_PUSHED_STATE } from "./edit-deeplink";
import {
  countMayBeStale,
  filterByFlag,
  FLAG_STATE_STATUS,
  FLAG_STATES,
  isFlagState,
  parseFlagFilter,
  type FlagFilter,
  type FlagState,
} from "./flagged-rows";
import {
  filterKnowledgeRows,
  isNarrowed,
  paginateRows,
  parseAddedBy,
  parseKind,
  parseNewKind,
  parsePage,
  parsePageSize,
  parseSort,
  parseSource,
  parseStatus,
  parseWindow,
  sortKnowledgeRows,
  type KnowledgeFilterState,
  type KnowledgePage,
  type KnowledgeSort,
  type NewAtomKind,
} from "./knowledge-filters";
import {
  buildKnowledgeRows,
  type KnowledgeRow,
  type KnowledgeRowKind,
  type KnowledgeRowStatus,
} from "./knowledge-rows";
import { knowledgeSources, type KnowledgeSourceOption } from "./row-source";
import {
  LEGACY_SPACE_PARAM,
  SPACE_PARAM,
  useSpaceFilter,
  type SpaceFilter,
} from "../_kb/space-filter";

/**
 * What the one Status menu holds: a status, or a flag that brings its own
 * status (`FLAG_STATE_STATUS`). Both URL params (`?status=`, `?flag=`) are
 * still read, so deep links from the notices land.
 */
export type StatusLens = KnowledgeRowStatus | "ALL" | FlagState;

export interface KnowledgeList {
  /** Narrowed, ordered and paged - what the table renders. */
  readonly rows: readonly KnowledgeRow[];
  /** Narrowed and ordered, before the page slice. Selection and bulk read this. */
  readonly matchedRows: readonly KnowledgeRow[];
  /** The merge before any filter. The budget meter and the caps read this. */
  readonly allRows: readonly KnowledgeRow[];
  /**
   * How many rows survive the default lens, i.e. what `Clear filters` lands on.
   *
   * The denominator of the toolbar's "N of M". It is not `allRows`, which also
   * counts archived rows that the default `status=ACTIVE` lens hides.
   */
  readonly defaultTotal: number;
  /**
   * Per kind, the rows every OTHER lens lets through: what each kind tab
   * would show if clicked, which is what `/review`'s tabs count too. `ALL` is
   * the same set unsplit.
   */
  readonly kindCounts: Readonly<Record<KnowledgeRowKind | "ALL", number>>;
  /**
   * The `Source ▾` options: every origin in {@link allRows}, each counted
   * under every OTHER lens, as {@link kindCounts} counts kinds.
   */
  readonly sourceOptions: readonly KnowledgeSourceOption[];
  readonly page: KnowledgePage<KnowledgeRow>;
  readonly pageSize: number;
  readonly setPage: (next: number) => void;
  readonly setPageSize: (next: number) => void;
  readonly isLoading: boolean;
  /** `SERVED · CITED · LAST USED`, keyed by entity id. */
  readonly usage: UsageIndex;
  /** The endpoint's own envelope: `asOf`, `readiness`, `excluded`, `truncated`. */
  readonly usageMeta: AtomUsageResponse | undefined;
  readonly usageWindow: AtomUsageWindow;
  readonly usageFilter: UsageFilter;
  /**
   * The receipts, keyed by row id, so the table renders `RetirementNote` from a
   * lookup rather than a scan per row.
   *
   * Read here rather than in `knowledge.tsx` because the flag is a filter, and
   * a filter applied after the page slice would page over rows it then removes.
   */
  readonly retirements: ReadonlyMap<string, AtomRetirement>;
  /** How many still-served rules the product currently believes are wrong. */
  readonly mayBeStaleCount: number;
  readonly flagFilter: FlagFilter;
  /** The Status menu's value: the flag when `?flag=` is set, else `?status=`. */
  readonly statusLens: StatusLens;
  /**
   * Per Status option, the rows every OTHER lens lets through: what the
   * option would show if picked, as {@link kindCounts} does for kinds.
   */
  readonly statusLensCounts: Readonly<Record<StatusLens, number>>;
  /**
   * What the banner's button does: the flag lens, and nothing else narrowing.
   *
   * The banner counts over `allRows`, so anything left narrowing the list
   * would land the reader on a smaller number than the one they just clicked.
   * One `setSearchParams`, per the rule on `writeParams`.
   */
  readonly showMayBeStale: () => void;
  /** True while the columns have not arrived - the list still renders. */
  readonly isUsageLoading: boolean;
  /** The sort the list opens on when `?sort=` is absent. */
  readonly defaultSort: KnowledgeSort;
  readonly setUsageWindow: (next: AtomUsageWindow) => void;
  readonly setUsageFilter: (next: UsageFilter) => void;
  /**
   * Writes `?status=` and `?flag=` together, in one write (see `writeParams`):
   * a status clears the flag, a flag sets its own status.
   */
  readonly setStatusLens: (next: StatusLens) => void;
  readonly state: KnowledgeFilterState;
  readonly isNarrowed: boolean;
  readonly spaceFilter: SpaceFilter;
  /**
   * `?edit=<entityId>`: the deep link every citation chip, graph node and
   * cite-rate row produces. Dropping it would leave citations that cannot be
   * opened.
   */
  readonly editId: string | null;
  readonly clearEdit: () => void;
  /**
   * Opens a row's drawer by pushing `?edit=<id>`, so the
   * open drawer is a place in history for as long as it is open: Back closes
   * it, a reload or a pasted link reopens it. The push carries
   * `EDIT_PUSHED_STATE`, which is how the close knows it may step Back rather
   * than leave a second entry for the same list behind.
   */
  readonly openEdit: (id: string) => void;
  /**
   * `?new=rule`: the create deep link, emitted by the Get Started checklist's
   * "Write a rule" step. Held here so every param this list owns is cleared
   * through the one `writeParams` updater.
   */
  readonly newKind: NewAtomKind | null;
  /**
   * `?asked=`: what the agents searched for, from the Write button on the
   * suggested-rules panel.
   *
   * These are tokenized, lowercased search words, not a sentence, so the drawer
   * shows them above an empty body rather than as its content. Cleared with
   * `new`, so a leftover param cannot label the next rule with a stale
   * question.
   */
  readonly newAsked: string | null;
  /**
   * `?command=`, from "Write the rule" on a guardrail suggestion: the command
   * a suggestion would stop. Shown above the empty body like `asked`, never put
   * into it, and cleared with `new` for the same reason.
   */
  readonly newCommand: string | null;
  readonly clearNew: () => void;
  readonly setQuery: (next: string) => void;
  readonly setKind: (next: KnowledgeRowKind | "ALL") => void;
  /** `null` widens back to everyone - see `added-by.ts`. */
  readonly setAddedBy: (next: string | null) => void;
  /** `null` widens back to every origin, see `row-source.ts`. */
  readonly setSource: (next: string | null) => void;
  readonly setSort: (next: KnowledgeSort) => void;
  readonly clearFilters: () => void;
}

export function useKnowledgeList(): KnowledgeList {
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const spaceFilter = useSpaceFilter();

  // Unfiltered fetches on purpose. These endpoints are unpaginated and
  // slow-moving, so narrowing client-side makes every chip a zero-request
  // interaction and keeps the counts in step with the list.
  const conventions = useConventions();
  const alwaysOn = useAlwaysOnRules();
  const memories = useFacts();
  const tree = useKnowledgeTree();
  const howTos = useHowTos();

  const allRows = useMemo(
    () =>
      buildKnowledgeRows({
        conventions: conventions.data,
        alwaysOn: alwaysOn.data,
        memories: memories.data,
        tree: tree.data,
        howTos: howTos.data,
      }),
    [conventions.data, alwaysOn.data, memories.data, tree.data, howTos.data],
  );

  // The measurement lens. Nightly data with a long `staleTime`, so this is a
  // cache hit on every revisit and the `asOf` line keeps the staleness visible.
  const usageWindow = parseWindow(searchParams.get("window"));
  const usageQuery = useAtomUsage(usageWindow, "leastUsed");
  const usage = useMemo(
    // The as-of rides with the index: three of the five reasons a row has no
    // number can only be told apart by comparing its age to when the join
    // last wrote.
    () =>
      indexAtomUsage(
        usageQuery.data?.rows ?? [],
        usageQuery.data?.asOf ?? null,
      ),
    [usageQuery.data],
  );

  // The retirement receipts, indexed by the row they belong to. Feeds three things
  // that must never disagree: the note on the row, the banner's count, and the
  // `?flag=` narrowing.
  const retirementsQuery = useRetirements();
  const retirements = useMemo(
    () => indexRetirementsByRow(retirementsQuery.data),
    [retirementsQuery.data],
  );

  /**
   * What the list opens on when nothing is asked for. An explicit `?sort=`
   * always wins: the deep link is the contract. See `DEFAULT_KNOWLEDGE_SORT`.
   */
  const defaultSort = DEFAULT_KNOWLEDGE_SORT;

  const state: KnowledgeFilterState = {
    query,
    kind: parseKind(searchParams.get("kind")),
    status: parseStatus(searchParams.get("status")),
    spaceId: spaceFilter.spaceId,
    addedById: parseAddedBy(searchParams.get("addedBy")),
    source: parseSource(searchParams.get("source")),
    sort: parseSort(searchParams.get("sort"), defaultSort),
  };
  const usageFilter = parseUsageFilter(searchParams.get("usage"));
  const flagFilter = parseFlagFilter(searchParams.get("flag"));

  const matchedRows = useMemo(() => {
    const narrowed = filterByFlag(
      filterByUsage(filterKnowledgeRows(allRows, state), usage, usageFilter),
      retirements,
      flagFilter,
    );
    return isUsageSort(state.sort)
      ? sortByUsage(narrowed, usage, state.sort)
      : sortKnowledgeRows(narrowed, state.sort);
    // `state` is rebuilt every render from the params; spreading its fields
    // keeps the memo keyed on values rather than on a fresh object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allRows,
    usage,
    usageFilter,
    retirements,
    flagFilter,
    state.query,
    state.kind,
    state.status,
    state.spaceId,
    state.addedById,
    state.source,
    state.sort,
  ]);

  // The kind tabs' counts: the same passes as `matchedRows` with the kind lens
  // left open, so a tab's number is the rows its click lands on, under every
  // other lens the reader has set.
  const kindCounts = useMemo(() => {
    const unkinded = filterByFlag(
      filterByUsage(
        filterKnowledgeRows(allRows, { ...state, kind: "ALL" }),
        usage,
        usageFilter,
      ),
      retirements,
      flagFilter,
    );
    const counts: Record<KnowledgeRowKind | "ALL", number> = {
      ALL: unkinded.length,
      RULE: 0,
      PATTERN: 0,
      GOTCHA: 0,
      ALWAYS_ON: 0,
      MEMORY: 0,
      SOURCE: 0,
      HOW_TO: 0,
    };
    for (const row of unkinded) counts[row.kind] += 1;
    return counts;
    // Keyed on `state`'s fields, as `matchedRows` is and for its reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allRows,
    usage,
    usageFilter,
    retirements,
    flagFilter,
    state.query,
    state.status,
    state.spaceId,
    state.addedById,
    state.source,
  ]);

  // The Source menu's counts, built the way `kindCounts` is: every lens but
  // source, so an option's number is the rows its pick lands on.
  const sourceOptions = useMemo(() => {
    const unsourced = filterByFlag(
      filterByUsage(
        filterKnowledgeRows(allRows, { ...state, source: undefined }),
        usage,
        usageFilter,
      ),
      retirements,
      flagFilter,
    );
    return knowledgeSources(allRows, unsourced);
    // Keyed on `state`'s fields, as `matchedRows` is and for its reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allRows,
    usage,
    usageFilter,
    retirements,
    flagFilter,
    state.query,
    state.kind,
    state.status,
    state.spaceId,
    state.addedById,
  ]);

  const statusLens: StatusLens =
    flagFilter === "ALL" ? state.status : flagFilter;

  // The Status menu's counts, built the way `kindCounts` is:
  // every lens but status and flag, then each option's own narrowing, so an
  // option's number is the rows its pick lands on. A flag counts under the
  // status it brings (`FLAG_STATE_STATUS`), through the list's one predicate.
  const statusLensCounts = useMemo(() => {
    const unstatused = filterByUsage(
      filterKnowledgeRows(allRows, {
        query: state.query,
        kind: state.kind,
        status: "ALL",
        spaceId: state.spaceId,
        addedById: state.addedById,
        source: state.source,
        sort: state.sort,
      }),
      usage,
      usageFilter,
    );
    const counts: Record<StatusLens, number> = {
      ALL: unstatused.length,
      ACTIVE: 0,
      DRAFT: 0,
      ARCHIVED: 0,
      MAY_BE_STALE: 0,
      RETIRED_UNUSED: 0,
    };
    for (const row of unstatused) counts[row.status] += 1;
    for (const flag of FLAG_STATES) {
      counts[flag] = filterByFlag(
        unstatused.filter((row) => row.status === FLAG_STATE_STATUS[flag]),
        retirements,
        flag,
      ).length;
    }
    return counts;
  }, [
    allRows,
    usage,
    usageFilter,
    retirements,
    state.query,
    state.kind,
    state.spaceId,
    state.addedById,
    state.source,
    state.sort,
  ]);

  // Over `allRows`, not `matchedRows`. The banner is a claim about the
  // workspace, and `showMayBeStale` clears the narrowing so the number the
  // reader clicked is the number they land on.
  const mayBeStaleCount = useMemo(
    () => countMayBeStale(allRows, retirements),
    [allRows, retirements],
  );

  // Where `Clear filters` lands: every other default is "no narrowing at all",
  // so the only one that removes rows is `status=ACTIVE`.
  const defaultTotal = useMemo(
    () => allRows.filter((row) => row.status === "ACTIVE").length,
    [allRows],
  );

  const pageSize = parsePageSize(searchParams.get("pageSize"));
  const page = paginateRows(
    matchedRows,
    parsePage(searchParams.get("page")),
    pageSize,
  );

  /**
   * One `setSearchParams` per event, always. React Router's `setSearchParams`
   * builds its next value from the `searchParams` captured in the current
   * render's closure, so two calls in one handler read the same snapshot and
   * their navigations race, and one write is lost.
   *
   * Hence `writeParams`: every caller states its whole intent in a single
   * updater, so there is only one navigation.
   */
  const writeParams = (
    entries: Readonly<Record<string, string | null>>,
  ): void => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        // A Space write replaces the filter's old name too (`space-filter.tsx`).
        if (SPACE_PARAM in entries) next.delete(LEGACY_SPACE_PARAM);
        for (const [key, value] of Object.entries(entries)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { replace: true },
    );
  };

  /**
   * Narrowing resets the page: filtering 400 rows to 12 while `?page=5` is set
   * would render an empty table under a toolbar that says "12 of 400".
   * Sorting does not reset, since page 3 of any sort is a meaningful place.
   */
  const writeParam = (key: string, value: string | null): void => {
    // `edit` and `new` open a panel; neither narrows the list, so neither
    // may throw away the page the reader is standing on when it clears.
    const resetsPage = key !== "page" && key !== "edit" && key !== "new";
    writeParams(resetsPage ? { [key]: value, page: null } : { [key]: value });
  };

  return {
    rows: page.rows,
    matchedRows,
    allRows,
    kindCounts,
    sourceOptions,
    defaultTotal,
    page,
    pageSize,
    setPage: (next) => writeParam("page", next <= 1 ? null : String(next)),
    setPageSize: (next) =>
      writeParam(
        "pageSize",
        next === parsePageSize(null) ? null : String(next),
      ),
    // Loading means any of the five sources is in flight, so the list does not
    // fill in twice. `isPending`, not `isLoading`: a disabled query with no data
    // (waiting for the workspace id) reports `isLoading: false`.
    isLoading:
      conventions.isPending ||
      alwaysOn.isPending ||
      memories.isPending ||
      tree.isPending ||
      howTos.isPending,
    usage,
    usageMeta: usageQuery.data,
    usageWindow,
    usageFilter,
    retirements,
    mayBeStaleCount,
    flagFilter,
    statusLens,
    statusLensCounts,
    // Not folded into `isLoading`: the list renders as soon as its rows exist
    // rather than waiting on nightly measurement data for three columns.
    isUsageLoading: usageQuery.isLoading,
    defaultSort,
    setUsageWindow: (next) =>
      writeParam("window", next === "30d" ? null : next),
    setUsageFilter: (next) => writeParam("usage", next === "ALL" ? null : next),
    // ONE updater for both params, per `writeParams`: two writes would race
    // and the reader would land on the flag under the wrong status.
    setStatusLens: (next) => {
      const status = isFlagState(next) ? FLAG_STATE_STATUS[next] : next;
      writeParams({
        status: status === "ACTIVE" ? null : status,
        flag: isFlagState(next) ? next : null,
        page: null,
      });
    },
    // One updater, clearing what `clearFilters` clears: leaving the reader's
    // `space` or `kind` in place would promise a number the list does not show.
    showMayBeStale: () => {
      setQuery("");
      writeParams({
        flag: "MAY_BE_STALE",
        kind: null,
        status: null,
        space: null,
        addedBy: null,
        source: null,
        usage: null,
        page: null,
      });
    },
    state,
    isNarrowed:
      isNarrowed(state) || usageFilter !== "ALL" || flagFilter !== "ALL",
    // These narrow the list, so they reset the page in the same updater
    // rather than through a second writer (see `writeParams`).
    spaceFilter: {
      ...spaceFilter,
      set: (next: string | null) => writeParams({ space: next, page: null }),
      clear: () => writeParams({ space: null, page: null }),
    },
    editId: searchParams.get("edit"),
    clearEdit: () => writeParam("edit", null),
    // The one push this list makes; every other write here replaces.
    openEdit: (id) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("edit", id);
          return next;
        },
        { state: EDIT_PUSHED_STATE },
      ),
    newKind: parseNewKind(searchParams.get("new")),
    newAsked: searchParams.get("asked"),
    newCommand: searchParams.get("command"),
    // Every param, one write: a leftover `?asked=` would label the next rule
    // the reader opened from this page with a stale question.
    clearNew: () => writeParams({ new: null, asked: null, command: null }),
    setQuery: (next: string) => {
      setQuery(next);
      // Guarded so typing is not one history write per keystroke - with no
      // `?page=` there is nothing to reset.
      if (searchParams.has("page")) writeParams({ page: null });
    },
    setKind: (next) => writeParam("kind", next === "ALL" ? null : next),
    setAddedBy: (next) => writeParam("addedBy", next),
    setSource: (next) => writeParam("source", next),
    /**
     * An explicit pick always writes `?sort=`, even when it matches the
     * default. Absent means "whatever the product opens on" and present means
     * "the reader chose"; tying the writer to the current default would break
     * the control whenever the default changes.
     */
    setSort: (next) => writeParam("sort", next),
    /**
     * Clears everything `isNarrowed` counts, and nothing else; the two must
     * name the same set or the button stays on screen after it has cleared.
     *
     * `page` goes too, since page 3 of a list you just widened may be empty.
     * `sort` and `window` stay: they are how the list is viewed, not what has
     * been hidden from it.
     */
    clearFilters: () => {
      setQuery("");
      writeParams({
        kind: null,
        status: null,
        space: null,
        addedBy: null,
        source: null,
        usage: null,
        flag: null,
        page: null,
      });
    },
  };
}
