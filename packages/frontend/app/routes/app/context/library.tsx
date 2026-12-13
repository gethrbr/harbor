// Knowledge, one list.
//
// Rules, always-on rules, memory and sources share one filterable list: the
// kind is a filter value, not a URL. Where you drop something is who reads it,
// so the Space chip states "where": filter to a Space and the drop target, the
// scope sentence, the Space bands and the budget count all follow it.
// Graph is its own page (`/graph`), not a view toggle here.

import { useEffect, useMemo, useRef, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  Archive,
  ArrowUpDown,
  Check,
  ChevronDown,
  Clock,
  ListOrdered,
  Move,
  Network,
  Plus,
  Settings,
  Upload,
} from "lucide-react";
import { useDropzone } from "react-dropzone";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router";
import { toast } from "sonner";

import { type HowToDraft } from "@/components/km/how-to-draft";
import { SaveHowToSheet } from "@/components/km/how-to-sheet";
import { FilterPill } from "@/components/shared/filter-pill";
import { ListPagination } from "@/components/shared/list-pagination";
import { StickyChrome } from "@/components/shared/sticky-chrome";
import {
  UploadProgress,
  type UploadProgressValue,
} from "@/components/shared/upload-progress";
import { CreateSpaceDialog } from "@/components/spaces/create-space-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SelectItem, SelectSeparator } from "@/components/ui/select";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useRangeSelect } from "@/hooks/use-range-select";
import { useDeleteAlwaysOnRule } from "@/lib/api/always-on-rules";
import {
  type ArchivedItem,
  kindsSentence,
  useArchiveUndo,
} from "@/lib/api/archive-undo";
import {
  ATOM_USAGE_WINDOWS,
  type AtomUsageWindow,
} from "@/lib/api/context-overview";
import { useSpaceHome } from "@/lib/api/context-spaces";
import {
  useArchiveConvention,
  useBulkRescopeConventions,
  useBulkUpdateConventionStatus,
  useUpdateConvention,
  type ContextScopeLevel,
  type Convention,
} from "@/lib/api/conventions";
import { toastError } from "@/lib/api/error-toast";
import {
  useArchiveFact,
  useBulkRescopeFacts,
  useBulkUpdateFactStatus,
  useUpdateFact,
  type Fact,
} from "@/lib/api/facts";
import { namesACommand, useDraftGuardrail } from "@/lib/api/guardrails";
import {
  useArchiveKnowledgeSource,
  useBulkArchiveKnowledgeSources,
  useExtractKnowledgeSource,
  useUploadKnowledgeSource,
  type KnowledgeDropTarget,
} from "@/lib/api/knowledge-sources";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import { howToPath, SPACES_PATH } from "@/lib/constants/routes";
import { FACTS_MENU_LABEL, FACTS_NOUN, FACT_NOUN } from "@/lib/edition-copy";
import { SPRING, springOrFade } from "@/lib/motion";
import { spacesShown } from "@/lib/spaces-shown";
import { cn } from "@/lib/utils";
import { describeRejectedFiles } from "@/lib/utils/file-rejections";
import { useUserStore } from "@/stores/user";
import { useWorkspaceStore } from "@/stores/workspaces";

import { HarborPage } from "./_components/harbor-page";
import { BulkRescopeDialog } from "./_kb/bulk-rescope-dialog";
import { KbEmptyState } from "./_kb/empty-state";
import { BulkBarButton, FloatingBulkBar } from "./_kb/floating-bulk-bar";
import { LibraryToolbar } from "./_kb/library-toolbar";
import { MemoryDetailDrawer } from "./_kb/memory-detail-drawer";
import { RuleDetailDrawer } from "./_kb/rule-detail-drawer";
import { useScopeVocabulary } from "./_kb/scope-vocabulary";
import { AddKnowledgeDialog } from "./_knowledge/add-knowledge-dialog";
import {
  contributorLabel,
  contributors,
  showsAddedBy,
} from "./_knowledge/added-by";
import {
  AddAlwaysOnRuleDialog,
  ALWAYS_ON_MAX_RULES,
  AlwaysOnCapNotice,
  alwaysOnRowsPastCap,
} from "./_knowledge/always-on";
import {
  USAGE_FILTER_LABELS,
  USAGE_FILTERS,
  usageFor,
  type UsageFilter,
} from "./_knowledge/atom-usage-join";
import { isEditPushed, resolveEditDeepLink } from "./_knowledge/edit-deeplink";
import { FLAG_FILTER_LABELS, FLAG_STATES } from "./_knowledge/flagged-rows";
import { HeldEditNote } from "./_knowledge/held-edit-note";
import { InheritedNotice } from "./_knowledge/inherited-notice";
import { KIND_ICON, KIND_TEXT } from "./_knowledge/kind-visuals";
import {
  KNOWLEDGE_SORTS,
  PAGE_SIZE_OPTIONS,
  SORT_LABELS,
  type KnowledgeSort,
} from "./_knowledge/knowledge-filters";
import {
  ADDED_COLUMN,
  KnowledgeListRow,
  type KnowledgeRowAction,
  SPACE_COLUMN,
} from "./_knowledge/knowledge-row";
import {
  KNOWLEDGE_ROW_KINDS,
  type KnowledgeRow,
  type KnowledgeRowKind,
  type KnowledgeRowStatus,
} from "./_knowledge/knowledge-rows";
import {
  KnowledgePaginationSkeleton,
  KnowledgeRowsSkeleton,
} from "./_knowledge/knowledge-skeleton";
import { MayBeStaleBanner } from "./_knowledge/may-be-stale-banner";
import {
  MeasurementHeader,
  WINDOW_LABELS,
} from "./_knowledge/measurement-header";
import { NeverSentNotice } from "./_knowledge/never-sent-notice";
import { RetireDialog } from "./_knowledge/retire-dialog";
import { RetirementNote } from "./_knowledge/retirement-note";
import { showsSource } from "./_knowledge/row-source";
import { SuggestedRules } from "./_knowledge/suggested-rules";
import { TruncationNote } from "./_knowledge/truncation-note";
import { KNOWLEDGE_UPLOAD_RULES } from "./_knowledge/upload-rules";
import {
  DeadWeightNote,
  USAGE_COLUMN,
  UsageCells,
} from "./_knowledge/usage-cells";
import {
  useKnowledgeList,
  type StatusLens,
} from "./_knowledge/use-knowledge-list";
import { useLazyMount } from "./_knowledge/use-lazy-mount";
import { YourPreferences } from "./_knowledge/your-preferences";

const STATUSES: KnowledgeRowStatus[] = ["ACTIVE", "DRAFT", "ARCHIVED"];

/** The Kind menu counts each kind, so it names them in the plural. */
const KIND_MENU_LABELS: Readonly<Record<KnowledgeRowKind, string>> = {
  RULE: "Rules",
  PATTERN: "Patterns",
  GOTCHA: "Gotchas",
  ALWAYS_ON: "Always-on",
  MEMORY: FACTS_MENU_LABEL,
  SOURCE: "Sources",
  HOW_TO: "How-tos",
};

/**
 * The kinds a row checkbox takes.
 *
 * Always-on is excluded: its "Archive" is a delete, and a bulk delete behind a
 * checkbox should not be possible. Sources are in, for Archive only (the bar
 * fans it out per document; see `SOURCE_ONLY_ARCHIVES`). How-tos are out: no
 * bulk endpoint takes one.
 */
const BULK_KINDS: ReadonlySet<KnowledgeRowKind> = new Set<KnowledgeRowKind>([
  "RULE",
  "PATTERN",
  "GOTCHA",
  "MEMORY",
  "SOURCE",
]);

/**
 * The `Space ▾` menu's "New Space" row. Not a Space id: the pill opens the
 * create dialog on it and keeps its filter.
 */
const NEW_SPACE_VALUE = "__new_space__";

/** The same menu's "Manage Spaces" row: it opens the Spaces settings page. */
const MANAGE_SPACES_VALUE = "__manage_spaces__";

/** Why Re-scope and Activate are off while a document is ticked. */
const SOURCE_ONLY_ARCHIVES =
  "Documents can only be archived from here. Untick them for the rest.";

export function meta() {
  return [{ title: "Knowledge | Harbor" }];
}

export default function KnowledgePage() {
  const { t } = useTranslation("context");
  const list = useKnowledgeList();
  const { midLabel, midLabelPlural } = useScopeVocabulary();

  // the as-of, on the column rather than only above the table. A
  // ` - ` is only readable next to when we last looked.
  const measuredTo = list.usageMeta?.asOf
    ? `, counted to ${new Date(list.usageMeta.asOf).toLocaleString()}`
    : "";

  const user = useUserStore((s) => s.user);
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  /**
   * The `Space ▾` options are the tree's spaces, not
   * `activeWorkspace.spaces`: the workspace payload lists only spaces the
   * user is in, while the tree hands people with manage rights every space. So "this id
   * names nothing" can only mean deleted, which makes the self-heal below safe.
   * Same query key as `use-knowledge-list`, so no extra request.
   */
  const { data: knowledgeTree } = useKnowledgeTree();
  const spaces = useMemo(
    () => knowledgeTree?.spaces ?? [],
    [knowledgeTree?.spaces],
  );
  const canEditAny = true;
  const canCreateSpace = true;
  const showSpacesPage = true;
  const [creatingSpace, setCreatingSpace] = useState(false);

  /**
   * The `Added by ▾` options - the people who have actually added something,
   * over the UNFILTERED merge. `added-by.ts` says why it is the rows rather
   * than a list of people, and why this list can be empty.
   */
  const people = useMemo(
    () => contributors(list.allRows, user?.id ?? null),
    [list.allRows, user?.id],
  );

  const [editingConvention, setEditingConvention] = useState<Convention | null>(
    null,
  );
  const [editingMemory, setEditingMemory] = useState<Fact | null>(null);
  const [drawer, setDrawer] = useState<"rule" | "memory" | null>(null);
  /**
   * What the agents searched for, carried in on `?asked=`: the question a new
   * rule is being written to answer, not a draft of it.
   *
   * Held in state because `clearNew` drops the param at once and the drawer
   * still needs it on the next render. Every other way of opening the rule
   * drawer clears it.
   */
  const [newRuleAsked, setNewRuleAsked] = useState<string | null>(null);
  // `?command=` from a guardrail suggestion's *Write the rule*, held for `asked`'s reason.
  const [newRuleCommand, setNewRuleCommand] = useState<string | null>(null);
  const [addKnowledgeOpen, setAddKnowledgeOpen] = useState(false);
  const [addAlwaysOnOpen, setAddAlwaysOnOpen] = useState(false);
  // New how-to: the same form a chat's Save as how-to opens, empty here.
  const [howToDraft, setHowToDraft] = useState<HowToDraft | null>(null);
  const [rescopeOpen, setRescopeOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The row IS the dialog's open state - there is no second boolean to drift.
  const [retiring, setRetiring] = useState<KnowledgeRow | null>(null);

  /**
   * How far down the pinned chrome reaches - see `sticky-chrome.tsx`.
   *
   * Two sticky layers share this scrollport: the controls (`z-30`) and the
   * table's column labels. The labels stick BELOW the controls, so their offset
   * is whatever the controls currently measure - a constant would be wrong the
   * first time the toolbar wraps.
   */
  // `setChromeHeight` is passed down BARE, not wrapped in an inline arrow:
  // `StickyChrome` re-subscribes its ResizeObserver whenever the callback's
  // identity changes, and React guarantees a `useState` setter is stable while
  // an arrow would be new on every render.
  const [chromeHeight, setChromeHeight] = useState(0);

  // Reduced motion is read once, here, and handed down, so the drop overlay
  // and the list cannot disagree about what the user asked for.
  const reducedMotion = useReducedMotion();

  // Quiet: every archive here says one toast with its Undo (`archiveRow`,
  // `handleBulkStatus`), however many of these hooks the gesture fanned out to.
  const archiveConvention = useArchiveConvention({ quiet: true });
  const archiveMemory = useArchiveFact({ quiet: true });
  const announceArchived = useArchiveUndo();
  const navigate = useNavigate();
  const location = useLocation();
  const draftGuardrail = useDraftGuardrail();
  const canCurateGuardrails = true;
  const updateConvention = useUpdateConvention();
  const updateMemory = useUpdateFact();
  const bulkConventionStatus = useBulkUpdateConventionStatus({ quiet: true });
  const rescopeConventions = useBulkRescopeConventions();
  const deleteAlwaysOn = useDeleteAlwaysOnRule();
  const bulkMemoryStatus = useBulkUpdateFactStatus({ quiet: true });
  const rescopeMemories = useBulkRescopeFacts();
  const archiveSource = useArchiveKnowledgeSource({ quiet: true });
  const archiveSources = useBulkArchiveKnowledgeSources({ quiet: true });
  const extractSource = useExtractKnowledgeSource();
  const uploadSource = useUploadKnowledgeSource();
  // A drop of files in flight, for the progress line in the pinned chrome.
  const [dropProgress, setDropProgress] = useState<UploadProgressValue | null>(
    null,
  );

  // One answer to "where am I standing", and it is the Space chip. The drop
  // target, the scope sentence, the bands and the budget scope all read this.
  const spaceId = list.spaceFilter.spaceId ?? null;
  const space = spaces.find((p) => p.id === spaceId) ?? null;
  const dropTarget: KnowledgeDropTarget = spaceId ? { spaceId: spaceId } : {};
  const dropTargetLabel = space?.name ?? t("knowledge.workspaceRoot");
  /**
   * What the create button says. In a Space it names the target ("Add to Data
   * & ML"), because that is where the addition lands. At the root it says "Add
   * knowledge", since "Workspace" would only restate the default.
   * `dropTargetLabel` always names the target: a file in the air needs an answer.
   */
  const addLabel = space
    ? t("knowledge.addTo", { target: space.name })
    : t("knowledge.addKnowledge");

  /**
   * A `?space=` naming a deleted Space heals itself instead of rendering an
   * empty list with no reason on screen. A link, a second tab or the back
   * button can outlive a Space, and the drop target would keep its dead id.
   *
   * Gated on the tree having arrived: `spaces` is `[]` while it loads, and
   * clearing then would drop a legitimate deep link on every cold open.
   */
  useEffect(() => {
    if (!knowledgeTree || !spaceId || space) return;
    list.spaceFilter.clear();
  }, [knowledgeTree, spaceId, space, list.spaceFilter]);

  const { data: spaceHome } = useSpaceHome(spaceId);

  // The retirement receipts, indexed by the row they explain. Read off
  // `useKnowledgeList` because they drive a filter as well as the note, and a
  // filter applied here would run after `page` was sliced.
  const retirementByRow = list.retirements;

  const mountRuleDrawer = useLazyMount(drawer === "rule");
  const mountMemoryDrawer = useLazyMount(drawer === "memory");
  const mountAddKnowledge = useLazyMount(addKnowledgeOpen);
  const mountAddAlwaysOn = useLazyMount(addAlwaysOnOpen);

  const canEditRow = (_row: KnowledgeRow): boolean => true;

  /**
   * May this row be opened at all - the read-only half of `canEditRow`.
   * Anyone who can see a rule, memory or always-on entry may read it;
   * `readOnly` strips the affordances.
   *
   * A source row does not open: its document page is retired, and the add
   * dialog would show an empty create form. Its ⋯ menu (Re-sync, Archive) stays.
   */
  const canOpenRow = (row: KnowledgeRow): boolean =>
    row.entity.type !== "source";

  const pastCap = useMemo(
    () => alwaysOnRowsPastCap(list.allRows),
    [list.allRows],
  );

  const alwaysOnCount = useMemo(
    () =>
      list.allRows.filter(
        (row) => row.kind === "ALWAYS_ON" && row.status === "ACTIVE",
      ).length,
    [list.allRows],
  );

  /**
   * The ticked rows, resolved over the unfiltered merge. A filter must never
   * change what a batch writes: resolving over the filtered rows would let the
   * bar promise rows the write does not touch. The bar's count is
   * `selectedRows.length`, so the number and the write share one derivation.
   */
  const selectedRows = useMemo(
    () => list.allRows.filter((row) => selected.has(row.id)),
    [list.allRows, selected],
  );

  /**
   * A tick cannot outlive its row: a row archived from its own menu or dropped
   * by a refetch would otherwise stay counted by the bar and be impossible to
   * untick. Gated on the merge having arrived, since `allRows` is empty on a
   * cold load and pruning then would clear a restored selection.
   */
  useEffect(() => {
    if (list.isLoading) return;
    const live = new Set(list.allRows.map((row) => row.id));
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [list.allRows, list.isLoading]);
  /**
   * What a shift-click can sweep: the rows on this page that a checkbox would
   * accept, in drawn order. `list.rows`, not `matchedRows`: a range is something
   * you drag your eye across. A plain filter, not a memo, because
   * `useRangeSelect` holds it through a ref anyway.
   */
  const pageSelectableIds = list.rows
    .filter((row) => BULK_KINDS.has(row.kind) && canEditRow(row))
    .map((row) => row.id);
  const range = useRangeSelect(pageSelectableIds);

  /**
   * The header box: every row on this page that a checkbox would accept, so
   * it ticks exactly what the eye can see, like a shift-click. A partial page
   * is `indeterminate`, and clicking it fills the page rather than emptying it.
   */
  const pageTicked = pageSelectableIds.filter((id) => selected.has(id)).length;
  const pageSelection: boolean | "indeterminate" =
    pageTicked === 0
      ? false
      : pageTicked === pageSelectableIds.length
        ? true
        : "indeterminate";
  const togglePageSelection = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of pageSelectableIds) {
        if (pageSelection === true) next.delete(id);
        else next.add(id);
      }
      return next;
    });

  const toggleSelect = (row: KnowledgeRow) => {
    // Ticking a box is what MOVES the anchor; opening a row is not a selection.
    range.anchorAt(row.id);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(row.id)) next.delete(row.id);
      else if (BULK_KINDS.has(row.kind)) next.add(row.id);
      return next;
    });
  };

  const extendSelection = (row: KnowledgeRow) =>
    setSelected((prev) => new Set([...prev, ...range.extendTo(row.id)]));

  const clearSelection = () => {
    range.clearAnchor();
    setSelected(new Set());
  };

  /** A bulk write is on the wire; a second click would stack another one. */
  const bulkPending =
    bulkConventionStatus.isPending ||
    bulkMemoryStatus.isPending ||
    archiveSources.isPending ||
    rescopeConventions.isPending ||
    rescopeMemories.isPending;

  /** A ticked document: Archive is the one bulk verb it has. */
  const sourceSelected = selectedRows.some((row) => row.kind === "SOURCE");

  /**
   * Can anything on screen actually become active? Activate is a transition
   * into ACTIVE, and the list defaults to `status=ACTIVE`, so there the button
   * would be a no-op. It appears only where a row can still become active.
   */
  const canActivate = list.state.status !== "ACTIVE";

  const rowsOf = (
    rows: readonly KnowledgeRow[],
    kinds: readonly KnowledgeRowKind[],
  ) => rows.filter((row) => kinds.includes(row.kind));
  const idsOf = (
    rows: readonly KnowledgeRow[],
    kinds: readonly KnowledgeRowKind[],
  ) => rowsOf(rows, kinds).map((row) => row.id);

  const kindOf = (row: KnowledgeRow): ArchivedItem["kind"] =>
    row.entity.type === "convention"
      ? "rule"
      : row.entity.type === "memory"
        ? "memory"
        : "document";

  /**
   * What Undo needs to put a row back as it was. A how-to is never archived
   * from this page, and Undo has no endpoint for one, so it is left out.
   */
  const archivedItems = (rows: readonly KnowledgeRow[]): ArchivedItem[] =>
    rows.flatMap((row) =>
      row.entity.type === "howTo"
        ? []
        : [
            {
              kind: kindOf(row),
              id: row.id,
              status: row.status,
              lastReviewedAt:
                row.entity.type === "source"
                  ? null
                  : row.entity.data.lastReviewedAt,
            },
          ],
    );

  /**
   * A selection can span kinds, so a bulk action fans out to the endpoint each
   * kind has. The `catch` keeps the selection on failure: nothing was written,
   * so the rows are still the work left and the gesture is retryable (the
   * hooks' own `onError` toasts say what happened). The hooks are quiet; one
   * toast for the gesture, with its Undo, is said here once the writes land.
   */
  const handleBulkStatus = async (status: "ACTIVE" | "ARCHIVED") => {
    const rules = rowsOf(selectedRows, ["RULE", "PATTERN", "GOTCHA"]);
    const memories = rowsOf(selectedRows, ["MEMORY"]);
    // Only Archive has a source half; Activate is off while one is ticked.
    const sources =
      status === "ARCHIVED" ? rowsOf(selectedRows, ["SOURCE"]) : [];
    const landed: KnowledgeRow[] = [];
    const ids = (rows: KnowledgeRow[]) => rows.map((row) => row.id);

    let failed = false;
    try {
      if (rules.length) {
        await bulkConventionStatus.mutateAsync({ ids: ids(rules), status });
        landed.push(...rules);
      }
      if (memories.length) {
        await bulkMemoryStatus.mutateAsync({ ids: ids(memories), status });
        landed.push(...memories);
      }
      if (sources.length) {
        await archiveSources.mutateAsync(ids(sources));
        landed.push(...sources);
      }
    } catch {
      failed = true;
    }

    if (status === "ARCHIVED") announceArchived(archivedItems(landed));
    else if (landed.length > 0)
      toast.success(kindsSentence(landed.map(kindOf), "activated"));
    if (!failed) clearSelection();
  };

  /**
   * The reach writer, across two kinds with two reach models. Rules take the
   * set; `Fact` takes one target, so a memory is sent the first
   * `spaceId`. That is only honest because the dialog refuses a multi-target
   * selection while a memory is selected.
   */
  const handleBulkRescope = async (scope: {
    scopeLevel: ContextScopeLevel;
    spaceIds: string[];
  }) => {
    const conventionIds = idsOf(selectedRows, ["RULE", "PATTERN", "GOTCHA"]);
    const memoryIds = idsOf(selectedRows, ["MEMORY"]);

    // As in `handleBulkStatus`, the dialog drops the promise. On failure it
    // stays open with the selection intact: re-picking the Spaces is the
    // expensive part of the gesture to lose.
    try {
      if (conventionIds.length)
        await rescopeConventions.mutateAsync({ ids: conventionIds, ...scope });
      if (memoryIds.length)
        await rescopeMemories.mutateAsync({
          ids: memoryIds,
          scopeLevel: scope.scopeLevel,
          spaceId: scope.spaceIds[0] ?? null,
        });
    } catch {
      return;
    }

    setRescopeOpen(false);
    clearSelection();
  };

  /**
   * Put a rule back into recall. One helper for the row menu's Activate, the
   * retirement note's Restore and the bulk bar, because a memory row's id
   * belongs to a different table than a rule's. The `lastReviewedAt` stamp that
   * keeps a restored rule out of the next unused-rule sweep is written
   * server-side on the ARCHIVED to ACTIVE transition.
   */
  const restoreRow = (row: KnowledgeRow): void => {
    // A how-to id names neither table; its page is where it is changed.
    if (row.entity.type === "howTo") return;
    if (row.entity.type === "memory") {
      updateMemory.mutate({ memoryId: row.id, data: { status: "ACTIVE" } });
      return;
    }
    updateConvention.mutate({
      conventionId: row.id,
      data: { status: "ACTIVE" },
    });
  };

  /**
   * Take a rule or memory out of recall, and say so once with its Undo. The
   * entity decides the endpoint, as in `restoreRow` (see the row menu's
   * Archive for the bug that taught it).
   */
  const archiveRow = (row: KnowledgeRow): void => {
    // As in `restoreRow`: a how-to is archived on its own page.
    if (row.entity.type === "howTo") return;
    const announce = {
      onSuccess: () => announceArchived(archivedItems([row])),
    };
    if (row.entity.type === "memory") archiveMemory.mutate(row.id, announce);
    else archiveConvention.mutate(row.id, announce);
  };

  const openRow = (row: KnowledgeRow): void => {
    switch (row.entity.type) {
      case "convention":
        setEditingConvention(row.entity.data);
        setNewRuleAsked(null);
        setNewRuleCommand(null);
        setDrawer("rule");
        return;
      case "memory":
        setEditingMemory(row.entity.data);
        setDrawer("memory");
        return;
      case "source":
        // Unreachable while `canOpenRow` refuses sources; see there.
        return;
      case "howTo":
        // A how-to has no drawer: `?edit=<howToId>` lands on its page, and
        // the replace takes the param with it so Back does not bounce here.
        navigate(howToPath(row.id), { replace: true });
        return;
    }
  };

  /**
   * A row opens through the URL: the click pushes `?edit=<id>` and the effect
   * below opens the drawer, the same road a citation chip's link takes. A
   * how-to opens its own page instead.
   */
  const showRow = (row: KnowledgeRow): void => {
    if (row.entity.type === "howTo") {
      navigate(howToPath(row.id));
      return;
    }
    list.openEdit(row.id);
  };

  /**
   * The `?edit=` id the open drawer was opened FOR, or null. It is what keeps
   * a refetch (new `allRows`, same id) from re-opening a drawer over the
   * reader's edits, and what lets Back close only the drawer the URL opened.
   */
  const shownEditRef = useRef<string | null>(null);

  // `?edit=<entityId>` from a row, a citation chip, a graph node or the
  // cite-rate bar. Resolved against `allRows`, never the filtered ones: a
  // citation may name an archived rule. The three-state rule, and why
  // `waiting` may not clear the param, lives in `resolveEditDeepLink`. The
  // param stays while the drawer is open (see `isEditPushed`), so losing it
  // is Back, and Back closes the drawer.
  useEffect(() => {
    const resolution = resolveEditDeepLink({
      editId: list.editId,
      isLoading: list.isLoading,
      rows: list.allRows,
    });
    if (resolution.state === "waiting") return;
    if (resolution.state === "idle") {
      const shownId =
        drawer === "rule"
          ? editingConvention?.id
          : drawer === "memory"
            ? editingMemory?.id
            : undefined;
      // Only the drawer the param opened: a new rule has no id to lose.
      if (shownEditRef.current !== null && shownId === shownEditRef.current) {
        setDrawer(null);
      }
      shownEditRef.current = null;
      return;
    }
    if (resolution.state === "missing") {
      toastError(t("knowledge.editTargetMissing"));
      list.clearEdit();
      return;
    }
    if (shownEditRef.current === list.editId) return;
    shownEditRef.current = list.editId;
    openRow(resolution.row);
    // Runs when the link or the rows change, not when the drawer it opens does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.editId, list.allRows, list.isLoading]);

  /**
   * Shut the drawer, and take its `?edit=` with it: Back after our own push,
   * so the list is one entry again, or a replace after arriving on a link, so
   * Back still reaches the page the link was on. A new rule or memory has no
   * param to take.
   */
  const closeDrawer = (): void => {
    setDrawer(null);
    if (!list.editId) return;
    if (isEditPushed(location.state)) navigate(-1);
    else list.clearEdit();
  };

  /**
   * `?new=rule` - the create deep link the Get Started checklist emits.
   *
   * Gated on the workspace having arrived, as `resolveEditDeepLink` is:
   * `canEditAny` reads the workspace store, empty on a cold navigation, so
   * deciding early would wrongly refuse someone with manage rights and burn the param.
   */
  useEffect(() => {
    if (!list.newKind || !activeWorkspace) return;
    if (list.newKind === "rule") {
      setEditingConvention(null);
      // Captured into state before `clearNew` drops the param, so the drawer
      // still has it once the URL does not.
      setNewRuleAsked(list.newAsked);
      setNewRuleCommand(list.newCommand);
      setDrawer("rule");
    } else {
      setEditingMemory(null);
      setDrawer("memory");
    }
    list.clearNew();
    // Runs once per `?new=` param; `list` is a new object every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.newKind, activeWorkspace]);

  /**
   * "Enforce this": draft a guardrail from the rule, then hand the draft to
   * /guardrails, where the form opens filled in and saves bound to the rule.
   *
   * Drafted HERE, before leaving: a rule that names no command to stop
   * says so on the row it came from, instead of on a page about guardrails.
   */
  const enforceRule = (conventionId: string): void => {
    const drafting = toast.loading("Drafting a guardrail from this rule…");
    draftGuardrail.mutate(conventionId, {
      onSuccess: (draft) => {
        toast.dismiss(drafting);
        if (draft.outcome === "unbindable") {
          toast.info("This rule cannot be enforced as a command.", {
            description: draft.reason ?? undefined,
          });
          return;
        }
        navigate("/guardrails", { state: { enforce: draft } });
      },
      onError: () => toast.dismiss(drafting),
    });
  };

  const rowActions = (row: KnowledgeRow): KnowledgeRowAction[] => {
    // Approve, Revert and Archive live on the how-to's page, and no
    // convention endpoint takes its id. An empty list draws no `⋯`.
    if (row.entity.type === "howTo") return [];
    if (row.entity.type === "source") {
      const source = row.entity.data;
      return [
        {
          label: t("sources.resync"),
          onSelect: () => extractSource.mutate(source.id),
          disabled: extractSource.isPending,
        },
        {
          label: t("sources.archive"),
          onSelect: () =>
            archiveSource.mutate(source.id, {
              onSuccess: () => announceArchived(archivedItems([row])),
            }),
        },
      ];
    }

    if (row.kind === "ALWAYS_ON") {
      return [
        {
          label: "Edit",
          onSelect: () => showRow(row),
        },
        {
          // No "un-pin": `updateConventionSchema` does not declare
          // `alwaysInject`, so the validator strips it and an update would
          // report success while the rule stays pinned. Removing is the only
          // ending the HTTP API offers.
          label: "Remove",
          destructive: true,
          onSelect: () => deleteAlwaysOn.mutate(row.id),
        },
      ];
    }

    const actions: KnowledgeRowAction[] = [];
    /**
     * The entity decides the endpoint, as in the Archive arm below. The
     * `source` branch has already returned, so this is a rule or a memory.
     */
    if (row.status !== "ACTIVE") {
      actions.push({
        label: "Activate",
        onSelect: () => restoreRow(row),
      });
    }
    actions.push({
      label: t("conventions.edit"),
      onSelect: () => showRow(row),
    });
    /**
     * Only on an active rule that names a command in backticks. Most rules
     * name none, so offered everywhere this would be an
     * item that mostly answers "cannot be enforced".
     */
    if (
      row.entity.type === "convention" &&
      row.status === "ACTIVE" &&
      canCurateGuardrails &&
      namesACommand(row.entity.data.body)
    ) {
      const conventionId = row.entity.data.id;
      actions.push({
        label: "Enforce this",
        disabled: draftGuardrail.isPending,
        onSelect: () => enforceRule(conventionId),
      });
    }
    if (row.status !== "ARCHIVED") {
      actions.push({
        // Not red: Archive is undone from its toast, or by Activate.
        label: t("conventions.archive"),
        // The entity decides the endpoint: a memory row's id is not a convention id.
        onSelect: () => archiveRow(row),
      });
    }
    return actions;
  };

  /**
   * One file at a time. The server extracts PDF, Word and Excel files one at a
   * time and refuses a workspace's sixth waiting file with a 429, so each
   * upload waits for the last. A failed file is toasted by the mutation's
   * `onError` and the rest still go. Progress ("2 of 5 uploaded") shows in the
   * pinned chrome so it stays on screen while the reader scrolls.
   */
  const onDrop = async (accepted: File[]) => {
    const total = accepted.length;
    try {
      for (const [done, file] of accepted.entries()) {
        setDropProgress({ done, total, current: 0 });
        await uploadSource
          .mutateAsync({
            file,
            ...dropTarget,
            onProgress: (current) => setDropProgress({ done, total, current }),
          })
          .catch(() => undefined);
      }
    } finally {
      setDropProgress(null);
    }
  };

  // `noClick`: the list is a drop target, not a file picker. Clicking a row
  // must open that row, never a system dialog; "Add" is the deliberate path.
  // A refused file is said, once per drop.
  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    onDropRejected: (rejections) =>
      toastError(
        rejections.length === 1
          ? "Couldn't add that file"
          : `Couldn't add ${rejections.length} files`,
        describeRejectedFiles(rejections, KNOWLEDGE_UPLOAD_RULES),
      ),
    noClick: true,
    noKeyboard: true,
    ...KNOWLEDGE_UPLOAD_RULES,
  });

  return (
    <HarborPage
      title={t("knowledge.title")}
      // No count line here. The toolbar already says "270 of 806 items" and
      // the budget banner already says how many are in this Space - three
      // counters over one list is how a reader finds two that disagree.
      description={t("knowledge.description")}
      // The shell's `gap-6 md:gap-8` was tuned for pages whose children are
      // separate cards. Here the pinned chrome carries its own vertical padding
      // (it has to - the fade behind it needs room to work), so the inherited
      // gap stacked on top of it and left a 56px void between the controls and
      // the first row.
      className="gap-3"
      actions={
        <>
          {/* Harbor's own graph is a page of its own, linked from here. */}
          <Button asChild variant="ghost">
            <Link to="/library/graph">
              <Network aria-hidden />
              Graph
            </Link>
          </Button>

          {/* The two "work for you" controls sit beside the action they lead
              to, as plain secondary buttons. Each renders nothing when it has
              nothing to offer and owns its own react-query hook. */}
          {/* Dismissing a gap asks for the same grant as drafting a
              guardrail: curate at the WORKSPACE, because the list spans
              every Space. */}
          <SuggestedRules canDismiss={canCurateGuardrails} />
          <YourPreferences />
          {/* On the how-tos (Kind: How-tos), writing one is the page's own action. */}
          {canEditAny && list.state.kind === "HOW_TO" && (
            <Button
              variant="ghost"
              onClick={() =>
                setHowToDraft({ title: "", whenToUse: "", body: "" })
              }
            >
              <ListOrdered aria-hidden />
              New how-to
            </Button>
          )}
          {canEditAny && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="default">
                  {addLabel}
                  <ChevronDown aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setAddKnowledgeOpen(true)}>
                  Upload or link a document
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => {
                    setEditingConvention(null);
                    setNewRuleAsked(null);
                    setNewRuleCommand(null);
                    setDrawer("rule");
                  }}
                >
                  Write a rule
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setAddAlwaysOnOpen(true)}>
                  Pin an always-on rule
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setEditingMemory(null);
                    setDrawer("memory");
                  }}
                >
                  Record a {FACT_NOUN}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    setHowToDraft({ title: "", whenToUse: "", body: "" })
                  }
                >
                  Write a how-to
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      }
    >
      {/* One pinned glass layer for the filter bar, the measurement caveat and
          the match count. See `sticky-chrome.tsx` for why it is pinned and why
          the height is measured. */}
      <StickyChrome onHeightChange={setChromeHeight}>
        {/* Inside the pinned layer so scrolling cannot hide it. It renders only
            while `?flag=` is off: once set, the toolbar's own count and
            `Clear filters` say the same thing. */}
        {list.flagFilter === "ALL" && (
          <MayBeStaleBanner
            count={list.mayBeStaleCount}
            onShow={list.showMayBeStale}
          />
        )}
        <LibraryToolbar
          query={list.state.query}
          onQueryChange={list.setQuery}
          placeholder="Search knowledge"
          // The four count props are deliberately absent - the toolbar's
          // built-in count line would be a THIRD row inside the panel, and this
          // page has somewhere better to put it. See the footer below.
          filters={
            <>
              {/* Kind ▾, with how many of each the other lenses let through
                  (`kindCounts`), as `/review`'s Source menu counts its origins. */}
              <FilterPill
                value={list.state.kind}
                onValueChange={(v) =>
                  list.setKind(v as KnowledgeRowKind | "ALL")
                }
                active={list.state.kind !== "ALL"}
                label="Kind"
                ariaLabel="Filter by kind"
                placeholder="Kind"
              >
                <SelectItem value="ALL">All kinds</SelectItem>
                {KNOWLEDGE_ROW_KINDS.map((kind) => {
                  // The same icon in the same hue the Kind column renders.
                  // A filter whose options look nothing like the rows they
                  // select is a colour scheme, not a legend.
                  const Icon = KIND_ICON[kind];
                  return (
                    <SelectItem key={kind} value={kind}>
                      <span className="flex items-center gap-1.5">
                        <Icon
                          className={cn("size-3 shrink-0", KIND_TEXT[kind])}
                        />
                        {KIND_MENU_LABELS[kind]}
                        {!list.isLoading && (
                          <span className="tabular-nums text-text-tertiary">
                            {list.kindCounts[kind]}
                          </span>
                        )}
                      </span>
                    </SelectItem>
                  );
                })}
              </FilterPill>
              {/* With one Space there is nothing to pick between (`spaces-shown.ts`). */}
              {spacesShown(spaces) && (
                <FilterPill
                  value={spaceId ?? "ALL"}
                  onValueChange={(v) => {
                    // An action, not a filter value: the pill keeps its pick.
                    if (v === NEW_SPACE_VALUE) {
                      setCreatingSpace(true);
                      return;
                    }
                    if (v === MANAGE_SPACES_VALUE) {
                      navigate(SPACES_PATH);
                      return;
                    }
                    list.spaceFilter.set(v === "ALL" ? null : v);
                  }}
                  active={spaceId !== null}
                  label={midLabel}
                  ariaLabel={`Filter by ${midLabel.toLowerCase()}`}
                  placeholder={midLabel}
                >
                  <SelectItem value="ALL">
                    All {midLabelPlural.toLowerCase()}
                  </SelectItem>
                  {spaces.map((space) => (
                    <SelectItem key={space.id} value={space.id}>
                      {space.name}
                    </SelectItem>
                  ))}
                  {(canCreateSpace || showSpacesPage) && <SelectSeparator />}
                  {canCreateSpace && (
                    <SelectItem value={NEW_SPACE_VALUE}>
                      <span className="flex items-center gap-1.5">
                        <Plus className="size-3 shrink-0" />
                        New Space
                      </span>
                    </SelectItem>
                  )}
                  {showSpacesPage && (
                    <SelectItem value={MANAGE_SPACES_VALUE}>
                      <span className="flex items-center gap-1.5">
                        <Settings className="size-3 shrink-0" />
                        Manage Spaces
                      </span>
                    </SelectItem>
                  )}
                </FilterPill>
              )}
              {/* One Status menu: the statuses first, then the flags, each with
                  the rows its pick lands on. `?status=` and `?flag=` are both
                  read (`statusLens`), so old links and the notices' deep links
                  still land. */}
              <FilterPill
                value={list.statusLens}
                onValueChange={(v) => list.setStatusLens(v as StatusLens)}
                // `ACTIVE` is the default, not a narrowing: the list is about
                // what agents read, so a raised chip for it would be a permanent
                // chip on a page nobody filtered (`parseStatus`).
                active={list.statusLens !== "ACTIVE"}
                label="Status"
                ariaLabel="Filter by status"
                placeholder="Status"
              >
                {(["ALL", ...STATUSES] as const).map((status) => (
                  <SelectItem key={status} value={status}>
                    <StatusOption
                      label={
                        status === "ALL"
                          ? "All statuses"
                          : t(`conventions.statuses.${status}`)
                      }
                      count={
                        list.isLoading
                          ? undefined
                          : list.statusLensCounts[status]
                      }
                    />
                  </SelectItem>
                ))}
                <SelectSeparator />
                {FLAG_STATES.map((flag) => (
                  <SelectItem key={flag} value={flag}>
                    <StatusOption
                      label={FLAG_FILTER_LABELS[flag]}
                      count={
                        list.isLoading ? undefined : list.statusLensCounts[flag]
                      }
                    />
                  </SelectItem>
                ))}
              </FilterPill>
              {/* The usage lens. Client-side over the joined
                      rows, so switching it is a zero-request interaction. */}
              <FilterPill
                value={list.usageFilter}
                onValueChange={(v) => list.setUsageFilter(v as UsageFilter)}
                active={list.usageFilter !== "ALL"}
                label="Usage"
                ariaLabel="Filter by usage"
                placeholder="Usage"
              >
                {USAGE_FILTERS.map((filter) => (
                  <SelectItem key={filter} value={filter}>
                    {USAGE_FILTER_LABELS[filter]}
                  </SelectItem>
                ))}
              </FilterPill>
              {/* The banner's button writes `?flag=`, so the count it shows and
                  the list below agree about what "may be out of date" means. */}
              {/* The `where from` lens: `/review`'s Source menu, in its words
                  (`row-source.ts`), counted under every other lens the way Kind
                  is, and drawn only when there is a choice to make. */}
              {showsSource(list.sourceOptions, list.state.source) && (
                <FilterPill
                  value={list.state.source ?? "ALL"}
                  onValueChange={(v) => list.setSource(v === "ALL" ? null : v)}
                  active={list.state.source !== undefined}
                  label="Source"
                  ariaLabel="Filter by source"
                  // Shown when `?source=` names an origin no row carries.
                  placeholder="Source"
                >
                  <SelectItem value="ALL">All sources</SelectItem>
                  {list.sourceOptions.map((option) => (
                    <SelectItem key={option.label} value={option.label}>
                      <span className="flex items-center gap-1.5">
                        {option.label}
                        {!list.isLoading && (
                          <span className="tabular-nums text-text-tertiary">
                            {option.count}
                          </span>
                        )}
                      </span>
                    </SelectItem>
                  ))}
                </FilterPill>
              )}
              {/* The `who` lens. Client-side over the same merged rows as every
                  capsule beside it; the options are derived in `added-by.ts` and
                  it hides itself where only one person has added anything. */}
              {showsAddedBy(people, list.state.addedById) && (
                <FilterPill
                  value={list.state.addedById ?? "ALL"}
                  onValueChange={(v) => list.setAddedBy(v === "ALL" ? null : v)}
                  active={list.state.addedById !== undefined}
                  label="Added by"
                  ariaLabel="Filter by who added it"
                  // Shown when `?addedBy=` names somebody this list has no row
                  // for - an id from a link whose rows were since archived or
                  // moved. The pill reads as itself rather than as blank.
                  placeholder="Added by"
                >
                  <SelectItem value="ALL">Anyone</SelectItem>
                  <SelectSeparator />
                  {people.map((contributor) => (
                    <SelectItem
                      key={contributor.person.id}
                      value={contributor.person.id}
                    >
                      <span className="flex items-center gap-2">
                        <UserAvatar size="xxs" user={contributor.person} />
                        {contributorLabel(contributor)}
                      </span>
                    </SelectItem>
                  ))}
                </FilterPill>
              )}
              {/* No `SpaceFilterChip` here: the `Space ▾` pill above already
                  shows the Space, so a chip would name it twice in one
                  toolbar. */}

              {/* Sort never narrows, so it never raises; `ml-auto` parts
                  "what is in the list" from "what order it is in", as on
                  `/review`. */}
              <FilterPill
                value={list.state.sort}
                onValueChange={(v) => list.setSort(v as KnowledgeSort)}
                active={false}
                icon={ArrowUpDown}
                ariaLabel="Sort order"
                className="ml-auto"
              >
                {KNOWLEDGE_SORTS.map((sort) => (
                  <SelectItem key={sort} value={sort}>
                    {SORT_LABELS[sort]}
                  </SelectItem>
                ))}
              </FilterPill>
            </>
          }
          /**
           * The numbers are nightly, and the screen has to say so. The caveat
           * rides inside the pinned panel so it is still on screen at row 400,
           * with the match count on the same line: both are facts about the
           * list, not controls on it. The usage window sits at the line's right
           * end, since it is a window of the measurement beside it.
           */
          footer={
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {list.isNarrowed && (
                <span className="flex items-center gap-1.5 text-xs">
                  <span className="tabular-nums text-text-secondary">
                    {/* Not `allRows.length`: see `defaultTotal`. The two counters
                        on this screen must read the same list. */}
                    {list.page.total} of {list.defaultTotal} items
                  </span>
                  <button
                    type="button"
                    onClick={list.clearFilters}
                    className="text-text-tertiary underline-offset-2 transition-colors hover:text-text-primary hover:underline"
                  >
                    Clear
                  </button>
                  <span aria-hidden className="h-3 w-px bg-border/70" />
                </span>
              )}
              <MeasurementHeader
                data={list.usageMeta}
                isLoading={list.isUsageLoading}
              />
              <FilterPill
                value={list.usageWindow}
                onValueChange={(v) => list.setUsageWindow(v as AtomUsageWindow)}
                active={false}
                icon={Clock}
                ariaLabel="Usage window"
                className="ml-auto"
              >
                {ATOM_USAGE_WINDOWS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {WINDOW_LABELS[option]}
                  </SelectItem>
                ))}
              </FilterPill>
            </div>
          }
        />
        {dropProgress && <UploadProgress value={dropProgress} />}
      </StickyChrome>
      {/* The one surviving sentence - "filed here" is not "reaches
              here". The rest of the bands became a second copy of the list
              they sat on; see `inherited-notice.tsx`. */}
      {space && spaceHome && (
        <InheritedNotice data={spaceHome} rungLabel={midLabel} />
      )}

      {/* Only when it is the subject or when it is a hazard. Rendering the
              cap on every view would be a standing paragraph about a feature
              most visits are not here for. */}
      {(list.state.kind === "ALWAYS_ON" ||
        alwaysOnCount > ALWAYS_ON_MAX_RULES) && (
        <AlwaysOnCapNotice count={alwaysOnCount} />
      )}

      {/* The reading, where the action is: `/insights`'s "Rules nobody got"
          lands here. It argues against retiring on a short window on purpose:
          never sent is untested, not dead. */}
      {list.usageFilter === "NEVER_SENT" && (
        <NeverSentNotice
          window={list.usageWindow}
          matched={list.page.total}
          truncated={list.usageMeta?.truncated ?? false}
        />
      )}

      {/* The loading state is inside the table (see `knowledge-skeleton.tsx`),
          so only the sentence a screen reader needs is left here. */}
      {list.isLoading && (
        <p role="status" className="sr-only">
          Loading knowledge
        </p>
      )}

      {!list.isLoading && list.page.total === 0 && (
        <KbEmptyState
          icon={Upload}
          title={
            list.isNarrowed
              ? t("conventions.emptyFiltered")
              : t("knowledge.emptyTitle")
          }
          subtitle={list.isNarrowed ? undefined : t("knowledge.emptyHint")}
          actions={
            list.isNarrowed ? (
              <Button variant="ghost" size="sm" onClick={list.clearFilters}>
                Clear filters
              </Button>
            ) : (
              canEditAny && (
                // Secondary: the header's Add knowledge is the primary.
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setAddKnowledgeOpen(true)}
                >
                  {addLabel}
                </Button>
              )
            )
          }
        />
      )}

      {/* The surface renders while loading: the card, its radius, the
          `<colgroup>`, the column headers, the drop zone and the scope footer
          owe nothing to the read, and standing them up late made the page
          jump. Only the rows are unknown, so only the rows are drawn empty. */}
      {(list.isLoading || list.page.total > 0) && (
        <section
          {...getRootProps()}
          className={cn(
            /**
             * `overflow-clip`, not `hidden`. The sticky `<thead>` paints an
             * opaque rectangle that would square off the card's rounded top
             * corners. `hidden` makes a scroll container, which strands the
             * sticky header; `clip` clips without one. Menus and tooltips in
             * the table are portalled, so nothing else needs the overflow.
             */
            "overflow-clip",
            // Full-strength `border-border`, not the `/70` the glass panel
            // carries: dark UI separates with a hairline, and at `/70` the
            // list's edge all but disappears. The glass has `--glass-edge` and
            // a shadow doing that job.
            // No card: the rows sit on the page (KM_LOOK_SPEC.md). A dashed
            // edge appears only while a file is dragged over the list.
            "relative rounded-lg border transition-colors",
            isDragActive
              ? "border-dashed border-primary"
              : "border-transparent",
          )}
        >
          <input {...getInputProps()} />
          {/* The drop state is an overlay, not a replacement, so the list stays
              put and "where will this land, and what is already there?" stays
              answerable. The blur is a static class and the opacity animates:
              `opacity` on a backdrop-filtered element composites the blur at
              that alpha, so it ramps with the scale. */}
          <AnimatePresence>
            {isDragActive && (
              <motion.div
                initial={
                  reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }
                }
                animate={
                  reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }
                }
                exit={
                  reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }
                }
                transition={springOrFade(SPRING, reducedMotion)}
                className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-lg bg-background/80 text-center backdrop-blur-[6px]"
              >
                <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-muted px-6 py-5">
                  <Upload className="size-4 text-text-tertiary" />
                  <p className="text-sm font-medium text-text-primary">
                    {t("knowledge.dropInto", { target: dropTargetLabel })}
                  </p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          {/* `text-sm leading-5` on the table: without it every cell inherits
              the body's 24px line and rows come out taller than `/review`'s. */}
          <table
            className="w-full table-auto text-sm leading-5"
            // The second sticky layer's offset, published as a variable so
            // every `<th>` reads one number instead of eight props threading
            // the same value. `StickyChrome` measures it; `HeadCell` consumes
            // it as `top-[var(--chrome-h)]`.
            style={{ "--chrome-h": `${chromeHeight}px` } as React.CSSProperties}
          >
            {/* The widths live here and nowhere else, not also on each `<th>`
                and `<td>`, so a column cannot drift between files. Below `md`
                the sentence gets the width: Added, Served, Cited and Last used
                hide as whole columns (`<col>`, head and cells; `ADDED_COLUMN`,
                `USAGE_COLUMN`), and so does Space (`SPACE_COLUMN`) while Kind
                narrows to its glyph. */}
            <colgroup>
              <col className="w-11" />
              <col />
              <col className="w-10 md:w-28" />
              <col className="hidden w-36 md:table-column" />
              <col className="hidden w-20 md:table-column" />
              <col className="hidden w-20 md:table-column" />
              <col className="hidden w-24 md:table-column" />
              <col className="hidden w-24 md:table-column" />
              <col className="w-11" />
            </colgroup>
            <thead>
              <tr className="text-left">
                <HeadCell className="pl-4 pr-3">
                  {pageSelectableIds.length > 0 && (
                    <Checkbox
                      checked={pageSelection}
                      onCheckedChange={togglePageSelection}
                      aria-label="Select every row on this page"
                      className="align-middle"
                    />
                  )}
                </HeadCell>
                <HeadCell>Knowledge</HeadCell>
                <HeadCell>Kind</HeadCell>
                <HeadCell className={SPACE_COLUMN}>{midLabel}</HeadCell>
                <HeadCell
                  align="right"
                  title="How long ago it was added to your brain. Hover a row for the date."
                  className={ADDED_COLUMN}
                >
                  Added
                </HeadCell>
                {/* The three usage columns are right-aligned and tabular so a
                    column of numbers scans as a column. Each title says what it
                    counts and when, since a dash needs its meaning beside it. */}
                <HeadCell
                  align="right"
                  title={`Every time it was sent to an agent in the last ${WINDOW_LABELS[list.usageWindow]}${measuredTo}`}
                  className={USAGE_COLUMN}
                >
                  Served
                </HeadCell>
                <HeadCell
                  align="right"
                  title="How often an agent cited it, out of the times it could have. A session that reported nothing back does not count."
                  className={USAGE_COLUMN}
                >
                  Cited
                </HeadCell>
                <HeadCell
                  align="right"
                  title="The last time an agent cited it, not the last time it was sent."
                  className={USAGE_COLUMN}
                >
                  Last used
                </HeadCell>
                <HeadCell />
              </tr>
            </thead>
            {/* A second `<tbody>` rather than a branch, which is why this is
                one line: a table may hold several, and the real one below is
                simply empty while the queries are in flight. */}
            {list.isLoading && <KnowledgeRowsSkeleton />}
            <tbody>
              {list.rows.map((row) => (
                <KnowledgeListRow
                  key={row.id}
                  row={row}
                  editable={canEditRow(row)}
                  canOpen={canOpenRow(row)}
                  // The set that decides whether a box renders is the same one
                  // that decides whether ticking it does anything.
                  selectable={BULK_KINDS.has(row.kind)}
                  selected={selected.has(row.id)}
                  onToggleSelect={() => toggleSelect(row)}
                  onShiftSelect={() => extendSelection(row)}
                  onOpen={() => showRow(row)}
                  // A real link for a how-to, so ⌘-click opens its page in a
                  // new tab. The other kinds open a drawer, not a page.
                  href={
                    row.entity.type === "howTo" ? howToPath(row.id) : undefined
                  }
                  actions={rowActions(row)}
                  isBusy={
                    extractSource.isPending &&
                    extractSource.variables === row.id
                  }
                  columns={<UsageCells usage={usageFor(row, list.usage)} />}
                  note={
                    <>
                      <DeadWeightNote
                        usage={usageFor(row, list.usage)}
                        windowLabel={WINDOW_LABELS[list.usageWindow]}
                        onRetire={
                          // A how-to is archived on its own page.
                          canEditRow(row) && row.entity.type !== "howTo"
                            ? () => setRetiring(row)
                            : undefined
                        }
                      />
                      <HeldEditNote row={row} />
                      {/* A half-stored document has to say
                                so where the user decides whether it is "in".
                                The two notes never collide: a source is
                                unmeasurable, so `DeadWeightNote` renders null
                                on exactly the rows this one renders on. */}
                      <TruncationNote row={row} />
                      {/* Why this rule was retired, or why the
                                product thinks it may be stale and declined to
                                act. `Restore` re-mints the atom through the
                                same path `Activate` uses. */}
                      <RetirementNote
                        receipt={retirementByRow.get(row.id)}
                        onRestore={
                          canEditRow(row) ? () => restoreRow(row) : undefined
                        }
                      />
                    </>
                  }
                />
              ))}
            </tbody>
          </table>

          <ScopeSentence scopeName={space?.name ?? null} rung={midLabel} />
        </section>
      )}

      {/* The pager reads `page.total`, so it is a block fed by the read and it
          gets a placeholder like every other one - otherwise a 28px band
          appears under the table the moment the rows land. */}
      {list.isLoading && <KnowledgePaginationSkeleton />}

      {!list.isLoading && (
        // The bulk bar is docked to the viewport at `fixed bottom-6`, so the
        // pager reserves room under it while rows are selected; otherwise the
        // bar would cover "Per page" and the page arrows.
        <div className={cn(selectedRows.length > 0 && "pb-16")}>
          <ListPagination
            page={list.page}
            pageSize={list.pageSize}
            pageSizeOptions={PAGE_SIZE_OPTIONS}
            onPageChange={list.setPage}
            onPageSizeChange={list.setPageSize}
            noun="items"
          />
        </div>
      )}

      {pastCap.size > 0 && (
        <p className="text-xs text-text-tertiary">
          <span className="tabular-nums">{pastCap.size}</span> pinned{" "}
          {pastCap.size === 1 ? "rule sits" : "rules sit"} past the cap and may
          never be sent.
        </p>
      )}

      {/* Every overlay below is lazily mounted - see `use-lazy-mount.ts`.
          Six absorbed dialogs rendering on every paint of the busiest route is
          the cost an IA collapse creates by accident, and one of them fetches
          just by existing. */}
      {mountRuleDrawer && (
        <RuleDetailDrawer
          open={drawer === "rule"}
          onOpenChange={(open) => (open ? setDrawer("rule") : closeDrawer())}
          convention={editingConvention}
          // The words carried from `/review`'s "Write it": what the agents
          // searched for, shown above the empty field as the question being
          // answered. Cleared with `new`, so it only reaches the drawer that
          // deep link opened.
          {...(newRuleAsked ? { askedAbout: newRuleAsked } : {})}
          {...(newRuleCommand ? { aboutCommand: newRuleCommand } : {})}
        />
      )}
      {mountMemoryDrawer && (
        <MemoryDetailDrawer
          open={drawer === "memory"}
          onOpenChange={(open) => (open ? setDrawer("memory") : closeDrawer())}
          memory={editingMemory}
        />
      )}

      {canCreateSpace && activeWorkspace && (
        <CreateSpaceDialog
          open={creatingSpace}
          onOpenChange={setCreatingSpace}
          workspaceId={activeWorkspace.id}
          existingNames={spaces.map((space) => space.name)}
        />
      )}
      {howToDraft && (
        <SaveHowToSheet
          draft={howToDraft}
          place={{ spaceId }}
          onClose={() => setHowToDraft(null)}
        />
      )}
      {mountAddKnowledge && (
        <AddKnowledgeDialog
          open={addKnowledgeOpen}
          onOpenChange={setAddKnowledgeOpen}
          target={dropTarget}
          targetLabel={dropTargetLabel}
        />
      )}
      {mountAddAlwaysOn && (
        <AddAlwaysOnRuleDialog
          open={addAlwaysOnOpen}
          onOpenChange={setAddAlwaysOnOpen}
        />
      )}

      <RetireDialog
        row={retiring}
        usage={retiring ? usageFor(retiring, list.usage) : null}
        windowLabel={WINDOW_LABELS[list.usageWindow]}
        isPending={archiveConvention.isPending || archiveMemory.isPending}
        onOpenChange={(open) => !open && setRetiring(null)}
        onConfirm={() => {
          if (!retiring) return;
          // Retire, never delete: the atom keeps its citation history,
          // which is what will later let us show "you retired this and cite
          // rate fell". Archive is that verb for both measurable kinds, and
          // `archiveRow` sends each to its own endpoint (a memory sent to the
          // rule route was a 404).
          archiveRow(retiring);
          setRetiring(null);
        }}
      />
      <BulkRescopeDialog
        open={rescopeOpen}
        onOpenChange={setRescopeOpen}
        count={selectedRows.length}
        entityLabel="item"
        // Memories carry one Space; the dialog blocks a multi-target pick while
        // any is selected rather than truncating the set on the way out.
        singleTargetCount={idsOf(selectedRows, ["MEMORY"]).length}
        singleTargetLabel={FACTS_NOUN}
        isPending={rescopeConventions.isPending || rescopeMemories.isPending}
        onApply={handleBulkRescope}
      />
      <FloatingBulkBar
        // Both read `selectedRows`, never `selected.size` - see its docstring.
        // The bar's number is the number the buttons will write.
        visible={selectedRows.length > 0}
        count={selectedRows.length}
        onClear={clearSelection}
        clearLabel="Clear selection"
        selectedLabel="selected"
      >
        {/* Only where a row can still become active - see `canActivate`. */}
        {canActivate && (
          <BulkBarButton
            icon={Check}
            label={t("conventions.bulkActivate")}
            onClick={() => void handleBulkStatus("ACTIVE")}
            disabled={sourceSelected || bulkPending}
            tooltip={sourceSelected ? SOURCE_ONLY_ARCHIVES : undefined}
          />
        )}
        <BulkBarButton
          icon={Move}
          label="Re-scope"
          onClick={() => setRescopeOpen(true)}
          disabled={sourceSelected || bulkPending}
          tooltip={sourceSelected ? SOURCE_ONLY_ARCHIVES : undefined}
        />
        <BulkBarButton
          icon={Archive}
          label={t("conventions.bulkArchive")}
          onClick={() => void handleBulkStatus("ARCHIVED")}
          disabled={bulkPending}
        />
      </FloatingBulkBar>
    </HarborPage>
  );
}

/**
 * A column heading that survives the scroll: past the first screenful the
 * three measurement columns are anonymous dashes without it.
 *
 * The bottom rule is an inset shadow, not a `border-b`: a collapsed border
 * stays behind with the rows while a sticky `<th>` travels. It sticks below
 * the pinned controls at `--chrome-h` (see `sticky-chrome.tsx`), and its
 * surface is opaque so row text cannot show through the labels.
 */
function HeadCell({
  children,
  align = "left",
  title,
  className,
}: {
  children?: React.ReactNode;
  align?: "left" | "right";
  title?: string;
  className?: string;
}) {
  return (
    <th
      title={title}
      scope={children ? "col" : undefined}
      className={cn(
        "sticky top-[calc(var(--app-header-h)+var(--chrome-h,0px))] z-10 bg-background h-8 py-0 pr-4",
        // Sentence-case 12px tertiary heads, never uppercase or mono
        // (KM_LOOK_SPEC.md), so the rows stay the loudest thing on the page.
        "text-xs font-medium text-text-tertiary",
        align === "right" ? "text-right" : "text-left",
        className,
      )}
    >
      {children}
    </th>
  );
}

/**
 * One Status menu option: its name, then the rows it would show, in the Kind
 * menu's shape. No count while the list loads, rather than a row of zeroes.
 */
function StatusOption({
  label,
  count,
}: {
  label: string;
  count: number | undefined;
}) {
  return (
    <span className="flex items-center gap-1.5">
      {label}
      {count !== undefined && (
        <span className="tabular-nums text-text-tertiary">{count}</span>
      )}
    </span>
  );
}

/**
 * The only place the product says what a drop MEANS - so it names the rung and
 * nothing below it. Carried from the Drive verbatim: the Space chip replaced
 * the canvas, but the sentence explaining reach is the reason the canvas was
 * worth having.
 */
function ScopeSentence({
  scopeName,
  rung,
}: {
  scopeName: string | null;
  rung: string;
}) {
  const { t } = useTranslation("context");

  return (
    <div className="px-3 py-3 text-xs text-text-tertiary">
      {scopeName ? (
        <span className="font-medium text-text-secondary">
          {t("knowledge.scopedToSpace", { space: scopeName })}
        </span>
      ) : (
        <>
          <span className="font-medium text-text-secondary">
            {t("knowledge.scopedToWorkspace")}
          </span>{" "}
          {t("knowledge.workspaceRootSeam", { rung: rung.toLowerCase() })}
        </>
      )}
    </div>
  );
}
