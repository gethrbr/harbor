/**
 * `/knowledge`: What your agents know. The one place to see, find, add,
 * change, move and remove everything every agent knows (plan, section 2).
 *
 * The toolbar's place tabs pick the type (All, Instructions, Notes, Skills,
 * Harbor rules) and its List | Graph switch how it shows. The list groups by
 * where things apply: All projects first, then each project by name, each head naming the
 * agents that read it. Each row says what it is, who reads it and its file.
 *
 * Two panes: the list, with its filters, one quiet search field and New
 * rule, and the rule's panel, open only once a row is clicked. The same words in several files of a
 * project are one rule, read by everyone who reads any of its places. The
 * filters are chips: All, Has a problem, "Missing for <agent>" for each agent
 * that misses something, then an agent or a project from their menus.
 * One at a time, kept in the URL, so the app sidebar's agent and project links
 * land on the same view. Pick many with the box on a row (shift-click for a
 * range) and the bar under the list acts on all of them. Every write goes
 * through the Harbor app's diff when it touches a file, and lands in History
 * with Undo; the rows it changed flash once, and a new rule is opened.
 *
 * The Graph (`/graph`, `rule-graph-view.tsx`) draws the same rows under the
 * same filters as Obsidian draws a vault: a dot per rule or skill, each
 * project its own colour and cluster, a line only where it means something
 * (`rule-graph.ts`). A dot opens its rule in the same pane, with its small
 * graph on top; a line between two places opens what they share
 * (`copies.ts`, `shared-rules-pane.tsx`). `?project=` shows one project alone
 * and `?pair=` opens two places' shared rules, as the old Graph's links did.
 *
 * The URL keeps the tab, the view and the rule: `?type=`, `?view=graph`,
 * `?agent=`, `?missing=`, `?repo=`, `?show=`, `?item=`. Keys: /
 * search, J K move, X pick, E edit, N new rule, Esc clears.
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useQueryClient } from "@tanstack/react-query";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  ArrowRightLeft,
  ArrowUpRight,
  ChevronDown,
  GripVertical,
  ListFilter,
  Search,
  MoreHorizontal,
  Pencil,
  Share2,
  Trash2,
  UserPlus,
  X,
  FileText,
  SearchX,
  ScanSearch,
} from "lucide-react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import { AgentReachShort, reachPhrase } from "@/components/km/agent-logos";
import {
  CancelledError,
  DecisionError,
  kmKeys,
  useFindings,
  useHistory,
  useKnowledgeItems,
  useSummary,
} from "@/components/km/api";
import { harborBridge } from "@/components/km/bridge";
import {
  copiesScene,
  type CopiesScene,
  EVERYWHERE_PLACE,
} from "@/components/km/copies";
import { EmptyState } from "@/components/km/empty-state";
import { chipClass, ghostFilterClass } from "@/components/km/filter-bar";
import { useDraggableBar } from "@/components/km/floating-bar";
import {
  EXPIRED,
  type ItemWrite,
  type ItemWriteOutcome,
  PartialWriteError,
  useWriteItems,
  WidenError,
  writeNeedsApp,
} from "@/components/km/item-writes";
import {
  type KnowledgeLinks,
  knowledgeLinks,
} from "@/components/km/knowledge-links";
import { ListError } from "@/components/km/list-error";
import { ListSkeleton } from "@/components/km/list-skeleton";
import {
  type ListSort,
  listSortFrom,
  nextListSort,
  type SortDir,
  SortHead,
  sortRows as sortListRows,
  withListSort,
} from "@/components/km/list-sort";
import { LockedHint } from "@/components/km/locked-hint";
import {
  EVERYWHERE,
  groupByScope,
  inType,
  tabKind,
  inView,
  kindOf,
  knownByAll,
  matchesSearch,
  mergeRules,
  pickRange,
  readersOf,
  RULE_KIND_ONE,
  ruleCounts,
  ruleFileChoices,
  type ScopeGroup,
  sameView,
  typeAt,
  typeFrom,
  typeLabel,
  type View,
  viewFrom,
  viewName,
  withView,
} from "@/components/km/manager";
import {
  inMemoryKind,
  MemoryKindFilter,
  memoryKindFrom,
  MemoryKindTabs,
  memoryKindWord,
  withMemoryKind,
} from "@/components/km/memory-kinds";
import { MemoryMeterLine } from "@/components/km/memory-meter";
import {
  AGENTS,
  flagsByItem,
  isSolo,
  type ItemFlag,
  reposOf,
  ruleWords,
} from "@/components/km/model";
import { NewRulePane } from "@/components/km/new-rule-sheet";
import {
  ageLine,
  dateLabel,
  isStale,
  shortAge,
  type Sort,
  SORT_LABEL,
  SORTS,
  sortFrom,
  sortRows,
  STALE_DAYS,
  staleFrom,
  withSort,
  withStale,
} from "@/components/km/note-age";
import {
  harborCopies,
  inHarbor,
  sameGroups,
  sameOrder,
} from "@/components/km/note-dupes";
import {
  PAGE_TAB_COUNT,
  PageTabRow,
  SEARCH_FIELD,
  pageTabClass,
} from "@/components/km/page-frame";
import { PaneHead, PaneShell } from "@/components/km/pane-frame";
import { KM_FOCUS, PageBar } from "@/components/km/parts";
import {
  graphPath,
  KM_PATHS,
  type KnowledgeType,
  KM_NAMES,
  KM_ONE,
  kmCount,
  kmMany,
  KNOWLEDGE_TITLE,
} from "@/components/km/paths";
import {
  DEFAULT_GRAPH_SETTINGS,
  type GraphSettings,
  ruleGraph,
  type RuleGraph,
} from "@/components/km/rule-graph";
import { LocalRuleGraph, RuleGraphView } from "@/components/km/rule-graph-view";
import {
  managerApiError,
  type LinkedRule,
  managerError,
  MANAGER_TOAST,
  PickedPanel,
  placeName,
  removeLabel,
  RulePanel,
  type RuleActions,
} from "@/components/km/rule-panel";
import {
  costWords,
  wordCount,
  type RuleProblem,
  ruleProblem,
} from "@/components/km/rule-problems";
import { undoHistory } from "@/components/km/session-store";
import { SidePaneLayout, SidePaneSlot } from "@/components/km/side-pane";
import { useFoundAgents } from "@/components/km/summary";
import { MemoryVault } from "@/components/km/vault/memory-vault";
import type { VaultDocKind } from "@/components/km/vault/vault-model";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ERROR_TOAST_MS } from "@/lib/api/error-toast";
import type {
  AgentId,
  Finding,
  ItemTarget,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { LIBRARY_PATH } from "@/lib/constants/routes";
import {
  isOverlayOpen,
  isPlainKeyContext,
  isTypingTarget,
} from "@/lib/keyboard";
import { thisComputer, yourComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { SkillsTab } from "./skills";

/** The tab says the module: Instructions or Memory, from the address. */
export function meta(args?: {
  location?: { pathname: string };
}): { title: string }[] {
  const path = args?.location?.pathname.replace(/\/+$/, "");
  const name =
    path === KM_PATHS.knowledge ? KM_NAMES.knowledge : KNOWLEDGE_TITLE;
  return [{ title: `${name} | Harbor` }];
}

/** How long a changed row glows, once. */
const FLASH_MS = 1600;

/** A pick box: a row's, a group head's, or the search row's for all shown. */
const PICK_BOX = cn(
  "size-4 rounded-sm border-input bg-background",
  "data-[state=checked]:border-text-primary data-[state=checked]:bg-text-primary data-[state=checked]:text-background",
  "data-[state=indeterminate]:border-text-tertiary data-[state=indeterminate]:bg-neutral-200 data-[state=indeterminate]:text-text-secondary [&_svg]:size-3",
);

/** A head's or the search row's box: all of them picked, some, or none. */
function pickAllState(
  list: readonly KnowledgeItemView[],
  picked: ReadonlySet<string>,
): boolean | "indeterminate" {
  const n = list.filter((i) => picked.has(i.id)).length;
  if (n === 0) return false;
  return n === list.length ? true : "indeterminate";
}

/**
 * The rules table inside another page: one project's or one agent's. The
 * page names itself, puts its own header and strip over the table, and holds
 * the table to its view (the project, the agent, or what one misses there).
 */
export interface KnowledgeFrame {
  /** The bar's name: the project's or the agent's. */
  title: string;
  /** What sits over the table: the page's line, its one action, its strip. */
  head: React.ReactNode;
  /** The bar's buttons on the right. */
  actions?: React.ReactNode;
  view: View;
}

export default function KnowledgeRoute(): React.ReactElement {
  return <KnowledgeLoader />;
}

/**
 * `/graph`: everything agents know, rules and notes, drawn as one map with
 * the same filters, search and rule pane (`routes/app/km/graph.tsx`).
 */
export function KnowledgeGraph(): React.ReactElement {
  return <KnowledgeLoader graph />;
}

/** The rules table for one project or one agent (`projects.tsx`, `agents.tsx`). */
export function FramedRules({
  frame,
}: {
  frame: KnowledgeFrame;
}): React.ReactElement {
  return <KnowledgeLoader frame={frame} />;
}

function KnowledgeLoader({
  frame,
  graph: graphPage = false,
}: {
  frame?: KnowledgeFrame;
  /** Drawn as the graph whatever the address says. */
  graph?: boolean;
}): React.ReactElement {
  const items = useKnowledgeItems();
  const findings = useFindings();
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();

  // Knowledge's Graph view (`?view=graph`) draws the same rows.
  const atKnowledge = pathname.replace(/\/+$/, "") === KM_PATHS.knowledge;
  const graph =
    graphPage ||
    (!frame && atKnowledge && searchParams.get("view") === "graph");
  const title = frame?.title ?? KM_NAMES.knowledge;
  // Anywhere else, an old Graph view opens Knowledge's, filters kept.
  if (!frame && !graph && searchParams.get("view") === "graph") {
    return (
      <Navigate
        replace
        to={graphPath(searchParams, typeAt(pathname, searchParams))}
      />
    );
  }

  // The Graph scopes by `?project=`; an old `/graph?repo=` link lands on it.
  if (
    graph &&
    !frame &&
    searchParams.has("repo") &&
    !searchParams.has("missing")
  ) {
    const next = new URLSearchParams(searchParams);
    const repo = next.get("repo") ?? "";
    next.delete("repo");
    next.set("project", repo === EVERYWHERE ? EVERYWHERE_PLACE : repo);
    return <Navigate replace to={`${pathname}?${next.toString()}`} />;
  }

  // Skills are one place: the tab is the skills list itself, with each
  // skill's switch and a plugin as one row (it had a second page before).
  if (!frame && !graph && atKnowledge && typeFrom(searchParams) === "skills") {
    return <SkillsTab />;
  }

  if (items.isError || findings.isError) {
    const retrying = items.isFetching || findings.isFetching;
    return (
      <>
        <PageBar title={title} />
        <ListError
          className="pt-4"
          message={`Harbor couldn’t read your rules: Harbor on ${thisComputer()} didn’t answer, so nothing is shown rather than an empty list. Check that Harbor is running, then retry.`}
          retrying={retrying}
          onRetry={() => {
            void items.refetch();
            void findings.refetch();
          }}
        />
      </>
    );
  }
  if (!items.data || !findings.data) {
    return (
      <>
        <PageBar title={title} />
        <Skeleton
          tabs={
            !frame &&
            !graph &&
            atKnowledge &&
            (typeFrom(searchParams) === "notes" ||
              typeFrom(searchParams) === null)
          }
        />
      </>
    );
  }
  return (
    <KnowledgeScreen
      items={items.data}
      findings={findings.data}
      frame={frame}
      graph={graph}
    />
  );
}

/** What a done write's toast says. */
interface Done {
  title: string;
  description: string;
}

/** A widening the person confirms first: a folder's rule for the whole project. */
interface Confirm {
  message: string;
  go: () => void;
}

function KnowledgeScreen({
  items,
  findings,
  frame,
  graph,
}: {
  items: KnowledgeItemView[];
  findings: Finding[];
  frame?: KnowledgeFrame;
  graph: boolean;
}): React.ReactElement {
  const [searchParams, setSearchParams] = useSearchParams();
  const { agents } = useFoundAgents();
  const summary = useSummary();
  const history = useHistory();
  const solo = isSolo(agents);
  const write = useWriteItems();
  const client = useQueryClient();

  const repoIds = useMemo(() => reposOf(items), [items]);
  const repoNames = useMemo(
    () =>
      new Map(
        (summary.data?.repos ?? repoIds.map((id) => ({ id, name: id }))).map(
          (r) => [r.id, r.name],
        ),
      ),
    [summary.data, repoIds],
  );
  // One row per rule: the same words in several files of a project merge.
  const merged = useMemo(() => mergeRules(items), [items]);
  const { rules, ruleOf } = merged;
  const placesOf = (rule: KnowledgeItemView): readonly KnowledgeItemView[] =>
    merged.places.get(rule.id) ?? [rule];
  const flags = useMemo(() => {
    const byPlace = flagsByItem(items, findings, solo);
    const byRule = new Map<string, ItemFlag>();
    for (const [id, flag] of byPlace) {
      const rule = ruleOf.get(id) ?? id;
      if (!byRule.has(rule)) byRule.set(rule, flag);
    }
    return byRule;
  }, [items, findings, solo, ruleOf]);
  const facts = useMemo(
    () => ({ agents, flagged: new Set(flags.keys()) }),
    [agents, flags],
  );
  // Each rule's problem badge, in To fix's counts, made once per list.
  const problems = useMemo(
    () =>
      new Map(
        rules.map((rule) => [
          rule.id,
          ruleProblem(
            rule,
            merged.places.get(rule.id) ?? [rule],
            findings,
            agents,
          ),
        ]),
      ),
    [rules, merged, findings, agents],
  );
  // Each rule's readers, made once per list so a row's memo holds.
  const readersById = useMemo(
    () => new Map(rules.map((rule) => [rule.id, readersOf(rule, agents)])),
    [rules, agents],
  );
  // A memory Harbor keeps a copy of reaches every agent through that copy.
  const copies = useMemo(() => harborCopies(items), [items]);
  const allKnow = (item: KnowledgeItemView): boolean =>
    solo || knownByAll(item, agents) || inHarbor(item, copies);

  const files = useMemo(
    () => ruleFileChoices(items, repoNames),
    [items, repoNames],
  );
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [editRequest, setEditRequest] = useState(0);
  const [adding, setAdding] = useState(false);
  const [addOpenCount, setAddOpenCount] = useState(0);
  const [addSeed, setAddSeed] = useState<{
    repoId: string | null;
    where: "harbor" | "file";
    initialText: string;
  } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  // Rules waiting for the red confirm before they are removed.
  const [removing, setRemoving] = useState<readonly KnowledgeItemView[]>([]);
  const searchBox = useRef<HTMLInputElement>(null);

  // A framed table keeps its page's view; the address keeps the module's.
  // The sidebar's project picker (`?project=`) narrows the list to that
  // project when no other filter is on; the Graph reads it itself.
  const project = searchParams.get("project");
  const addressView = viewFrom(searchParams);
  const view: View =
    frame?.view ??
    (project && !graph && addressView.by === "all"
      ? { by: "repo", id: project }
      : addressView);
  // The module's address says the type: /memory is notes (`typeAt`). A
  // project's or an agent's page lists its instructions.
  const { pathname } = useLocation();
  // The Graph page draws every type unless an old link carried one.
  const type = frame
    ? "instructions"
    : graph
      ? typeFrom(searchParams)
      : typeAt(pathname, searchParams);
  // Notes are what agents save on their own: Memory has no "New rule".
  const canAdd = type !== "notes";
  const memoryKind = memoryKindFrom(searchParams);
  const sort = sortFrom(searchParams);
  // The other heads (What it says, Where, Who gets it, Cost) share `?sort=`:
  // one order at a time, the date's or a column's.
  const columnSort = listSortFrom(searchParams, RULE_SORTS);
  const staleOnly = staleFrom(searchParams);
  const sameOnly = searchParams.get("same") === "1";
  // One clock per render, so every row's age agrees.
  const now = new Date();
  // In a plain browser only the desktop app writes files: the buttons stay
  // where they are, turned off with the reason (one banner says it once).
  const desktop = harborBridge() !== null;
  const canWrite = (list: readonly KnowledgeItemView[]): boolean =>
    desktop ||
    !writeNeedsApp({ type: "remove", items: list.flatMap(placesOf) });
  const noun: "note" | "rule" = type === "notes" ? "note" : "rule";
  const graphView = graph;
  const atKnowledge = pathname.replace(/\/+$/, "") === KM_PATHS.knowledge;
  const hasTableFilter = addressView.by !== "all" || staleOnly || sameOnly;
  const vaultView =
    !frame &&
    !graphView &&
    atKnowledge &&
    searchParams.get("view") !== "table" &&
    !hasTableFilter;
  const urlType = typeFrom(searchParams);
  const vaultPreferredKind: VaultDocKind | null =
    urlType === "learnings"
      ? "learnings"
      : urlType === "notes"
        ? "notes"
        : urlType === "instructions"
          ? "rules"
          : null;
  const setView = (next: View): void => {
    const params = withView(searchParams, next);
    params.delete("item");
    setSearchParams(params, { replace: true });
    setPicked(new Set());
  };
  /** A filter or order change: the address keeps it, and the picks go. */
  const setParams = (next: URLSearchParams): void => {
    setSearchParams(next, { replace: true });
    setPicked(new Set());
  };
  const select = (id: string): void => {
    // Opening a rule takes the pane column from New rule.
    setAdding(false);
    const next = new URLSearchParams(searchParams);
    next.set("item", ruleOf.get(id) ?? id);
    setSearchParams(next, { replace: true });
  };
  const closeRule = (): void => {
    const next = new URLSearchParams(searchParams);
    next.delete("item");
    setSearchParams(next, { replace: true });
  };
  // Edit asks the Sheet to open the words for editing. A Sheet that is not
  // showing that rule yet is asked once it does, or a freshly opened panel
  // would take the request as already answered.
  const editWhenOpen = useRef<string | null>(null);
  const editRule = (id: string): void => {
    const row = ruleOf.get(id) ?? id;
    if (searchParams.get("item") === row) {
      setEditRequest((n) => n + 1);
      return;
    }
    editWhenOpen.current = row;
    select(row);
  };

  // Rows a write changed glow once: by id when they stay, by words when they
  // come back new (an added or moved rule gets a new id). A new rule opens.
  const [flashing, setFlashing] = useState<ReadonlySet<string>>(new Set());
  const flashWanted = useRef<{
    ids: Set<string>;
    texts: Set<string>;
    open: string | null;
  } | null>(null);
  useEffect(() => {
    const wanted = flashWanted.current;
    if (!wanted) return;
    const hit = rules.filter(
      (r) =>
        wanted.texts.has(r.text) ||
        placesOf(r).some((p) => wanted.ids.has(p.id)),
    );
    if (hit.length === 0) return;
    flashWanted.current = null;
    setFlashing(new Set(hit.map((r) => r.id)));
    const opened = wanted.open
      ? hit.find((r) => r.text === wanted.open)
      : undefined;
    if (opened) select(opened.id);
    const timer = setTimeout(() => setFlashing(new Set()), FLASH_MS);
    return () => clearTimeout(timer);
    // `select` and `placesOf` read the latest params and rules each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per new list of rules
  }, [rules]);

  // The lines between rows, for the map and the Sheet's "Linked" list.
  // Worked out only once the map, the Sheet or Memory's copies need them, then kept until the data changes.
  const linksCache = useRef<{
    rules: readonly KnowledgeItemView[];
    findings: readonly Finding[];
    value: KnowledgeLinks;
  } | null>(null);
  const linksNow = (): KnowledgeLinks => {
    const cached = linksCache.current;
    if (cached && cached.rules === rules && cached.findings === findings) {
      return cached.value;
    }
    const value = knowledgeLinks({ rules, items, ruleOf, findings });
    linksCache.current = { rules, findings, value };
    return value;
  };

  const ofType = rules.filter((i) => inType(i, type, merged.places));
  const onType = ofType.filter((i) => inMemoryKind(i, memoryKind));
  const inLens = onType.filter((i) => inView(i, view, facts));
  // The cleanup filters: not changed in 90 days, and notes saying the same.
  const staleCount = inLens.filter((i) => isStale(i, now)).length;
  const aged = staleOnly ? inLens.filter((i) => isStale(i, now)) : inLens;
  // Only Memory looks for copies; the lines are the map's, worked out once.
  const same =
    type === "notes"
      ? sameGroups(
          linksNow().links,
          aged.map((i) => i.id),
        )
      : null;
  const byColumn = (rows: readonly KnowledgeItemView[]): KnowledgeItemView[] =>
    sortListRows(rows, columnSort, {
      says: (item) => ruleWords(item),
      where: (item) => {
        const n = placesOf(item).length;
        return n > 1 ? `${n} places` : placeName(item);
      },
      who: (item) =>
        allKnow(item) ? agents.length : (readersById.get(item.id) ?? []).length,
      cost: (item) => wordCount(item.text),
    });
  const inThisView =
    sameOnly && same
      ? sameOrder(byColumn(sortRows(aged, sort)), same)
      : byColumn(sortRows(aged, sort));
  const visible = inThisView.filter((i) => matchesSearch(i, query));
  // A column that says the same on every row shown is noise: it is said once
  // in the count line instead, and its column takes no room (2026-12-12).
  const whereOf = (item: KnowledgeItemView): string => {
    const n = placesOf(item).length;
    return n > 1 ? `${n} places` : placeName(item);
  };
  const readingOf = (item: KnowledgeItemView): readonly AgentId[] =>
    allKnow(item) ? agents : (readersById.get(item.id) ?? []);
  const [firstShown] = visible;
  const oneWhere =
    firstShown &&
    visible.length > 1 &&
    visible.every((i) => whereOf(i) === whereOf(firstShown))
      ? whereOf(firstShown)
      : null;
  const whoKey = (item: KnowledgeItemView): string =>
    [...readingOf(item)].sort().join(",");
  const oneWho =
    firstShown &&
    visible.length > 1 &&
    visible.every((i) => whoKey(i) === whoKey(firstShown))
      ? readingOf(firstShown)
      : null;
  const sharedWords = [
    oneWhere &&
      (oneWhere.endsWith(" places")
        ? `each in ${oneWhere}`
        : `all in ${oneWhere}`),
    oneWho && reachPhrase(oneWho, agents),
  ].filter(Boolean);
  const byScope = groupByScope(visible, repoNames, agents);
  // Ordered by date, the project holding the newest (or oldest) row comes
  // first, so the first row of the list is the newest of all of them.
  const rank = new Map(visible.map((item, index) => [item.id, index]));
  const firstRank = (group: ScopeGroup): number =>
    Math.min(...group.items.map((i) => rank.get(i.id) ?? Infinity));
  const groups =
    sort === "file" && columnSort.col === null
      ? byScope
      : [...byScope].sort((a, b) => firstRank(a) - firstRank(b));
  const ordered = groups.flatMap((g) => g.items);
  const order = ordered.map((i) => i.id);

  const wantedId = searchParams.get("item");
  const wanted = wantedId ? (ruleOf.get(wantedId) ?? wantedId) : null;
  // Nothing is open until a row is clicked.
  const selected = wanted
    ? (ordered.find((i) => i.id === wanted) ??
      rules.find((i) => i.id === wanted) ??
      null)
    : null;
  // The graph draws every row in view and only lights the search's matches,
  // so a dot picked there counts whatever the search says.
  const pickedRules = (graphView ? inThisView : ordered).filter((i) =>
    picked.has(i.id),
  );
  const openId = selected?.id ?? null;
  useEffect(() => {
    if (!openId || editWhenOpen.current !== openId) return;
    editWhenOpen.current = null;
    setEditRequest((n) => n + 1);
  }, [openId]);

  // ----- Writes -----
  const refresh = (): void => {
    void client.invalidateQueries({ queryKey: kmKeys.all });
  };
  // The page's own noun in every toast (F7): notes on Notes, rules on Rules.
  const rulesWord = (n: number): string => kmCount(n, pageNoun(type));
  const run = (
    request: ItemWrite,
    done: Done | ((outcome: ItemWriteOutcome) => Done),
    glow: { ids?: readonly string[]; texts?: readonly string[]; open?: string },
    after?: () => void,
  ): void => {
    write.mutate(request, {
      onSuccess: (outcome) => {
        const { historyIds, wroteFiles } = outcome;
        const said = typeof done === "function" ? done(outcome) : done;
        after?.();
        flashWanted.current = {
          ids: new Set(glow.ids ?? []),
          texts: new Set(glow.texts ?? []),
          open: glow.open ?? null,
        };
        toast.success(said.title, {
          ...MANAGER_TOAST,
          description: said.description,
          action:
            historyIds.length > 0
              ? {
                  label: "Undo",
                  onClick: () =>
                    void undoAll(historyIds, wroteFiles).finally(refresh),
                }
              : undefined,
        });
      },
      onError: (error) => {
        // Cancel in the diff dialog is the person's choice: no error toast.
        if (error instanceof CancelledError) return;
        // The server asks first when a folder's rule would reach the whole
        // project; nothing was written, so Yes sends the same write again.
        if (error instanceof WidenError && request.type === "relocate") {
          setConfirm({
            message: error.message,
            go: () => run({ ...request, widen: true }, done, glow, after),
          });
          return;
        }
        if (error instanceof PartialWriteError) {
          // The first part landed and is in History: say so, and keep its Undo.
          const { historyIds, wroteFiles } = error.outcome;
          after?.();
          toast.error(`Changed ${error.done} of ${rulesWord(error.total)}`, {
            ...MANAGER_TOAST,
            duration: ERROR_TOAST_MS,
            description: `The rest were not changed. ${error.message}`,
            action:
              historyIds.length > 0
                ? {
                    label: "Undo",
                    onClick: () =>
                      void undoAll(historyIds, wroteFiles).finally(refresh),
                  }
                : undefined,
          });
          return;
        }
        if (error instanceof DecisionError) {
          managerError(
            error.message === EXPIRED
              ? `Not kept in ${KM_NAMES.history}`
              : "Nothing was changed",
            error.message,
          );
          return;
        }
        managerApiError("Nothing was changed", error, "km item write");
      },
    });
  };
  const nextAfter = (gone: ReadonlySet<string>): string | undefined => {
    const at = selected ? order.indexOf(selected.id) : -1;
    return (
      order.slice(at + 1).find((id) => !gone.has(id)) ??
      order
        .slice(0, Math.max(0, at))
        .reverse()
        .find((id) => !gone.has(id))
    );
  };
  // Give to every agent keeps each rule where it is written and adds it to
  // a rules file each other agent reads, made when it is missing (decided
  // 2026-12-08: Give creates AGENTS.md when it is missing).
  const shareNow = (list: readonly KnowledgeItemView[]): void => {
    const [only] = list;
    run(
      { type: "relocate", items: list, to: { kind: "every-agent" } },
      ({ placed, summary: said }) => ({
        title: `Added to ${fileNames(placed)}`,
        description: [
          allNotes(list)
            ? list.length === 1
              ? "Every agent reads it now. The memory stays."
              : "Every agent reads them now. The memories stay."
            : list.length === 1 && only
              ? `Every agent reads it now. ${placeName(only)} keeps it too.`
              : "Every agent reads them now. They stay where they are written too.",
          // "Cursor and Copilot keep no rules file for every project".
          (said ?? "").split(". ").slice(1).join(". "),
        ]
          .filter((part) => part !== "")
          .join(" "),
      }),
      { texts: list.map((i) => i.text) },
      () => setPicked(new Set()),
    );
  };

  const removeNow = (list: readonly KnowledgeItemView[]): void => {
    const places = list
      .flatMap(placesOf)
      .filter((p) => p.source.kind !== "skill");
    const [only] = list;
    const gone = new Set(list.map((i) => ruleOf.get(i.id) ?? i.id));
    const deletingSelected = selected !== null && gone.has(selected.id);
    // The next rule takes the panel when removing the open rule in table view.
    const next = deletingSelected ? nextAfter(gone) : undefined;
    run(
      { type: "remove", items: places },
      {
        title: allNotes(list)
          ? list.length === 1
            ? "Deleted the memory"
            : `Deleted ${list.length} memories`
          : list.length === 1 && only
            ? removeLabel(placesOf(only)).replace("Remove", "Removed")
            : `Removed ${rulesWord(list.length)}`,
        description: allNotes(list)
          ? `Undo brings the files back. ${KM_NAMES.history} keeps it too.`
          : list.length === 1 && only
            ? `"${only.text}" is gone. Your agents no longer get it.`
            : "Your agents no longer get them.",
      },
      {},
      () => {
        setPicked(new Set());
        if (deletingSelected) {
          if (!vaultView && next) select(next);
          else closeRule();
        }
      },
    );
  };

  /** The confirm's words: "Remove from CLAUDE.md" or "Remove 3 rules". */
  const removingLabel = (list: readonly KnowledgeItemView[]): string => {
    const [only] = list;
    if (allNotes(list)) {
      return list.length === 1
        ? "Delete this memory"
        : `Delete ${list.length} memories`;
    }
    return list.length === 1 && only
      ? removeLabel(placesOf(only))
      : `Remove ${rulesWord(list.length)}`;
  };
  /** What the confirm says happens: a note is a whole file, deleted. */
  const removingWhat = (list: readonly KnowledgeItemView[]): string => {
    if (allNotes(list)) {
      return list.length === 1
        ? `Deletes the memory's file. You can undo this in ${KM_NAMES.history}.`
        : `Deletes the ${list.length} memory files. You can undo this in ${KM_NAMES.history}.`;
    }
    return `${list.length === 1 ? "Your agents will no longer get it." : "Your agents will no longer get them."} You can undo it in ${KM_NAMES.history}.`;
  };

  const actions: RuleActions = {
    share: shareNow,
    // Removing asks first: the trigger is red text, the confirm the red fill.
    remove: (list) => {
      if (list.length > 0) setRemoving(list);
    },
    move: (rule, to) =>
      run(
        { type: "relocate", items: [rule], to },
        { title: "Moved", description: `It now lives in ${targetName(to)}.` },
        { texts: [rule.text] },
      ),
    // The server picks the file that agent reads, and makes it when it is
    // missing. The two places are one rule, so the list does not grow.
    give: (rule, agent) => {
      const name = AGENTS[agent].name;
      run(
        { type: "relocate", items: [rule], to: { kind: "agent", agent } },
        ({ placed }) => ({
          title: `Added to ${fileNames(placed)}`,
          description: `${name} reads it now. ${placeName(rule)} keeps it too.`,
        }),
        { ids: [rule.id], texts: [rule.text] },
      );
    },
  };

  const giveMany = (
    list: readonly KnowledgeItemView[],
    agent: AgentId,
  ): void => {
    const missing = list.filter(
      (r) =>
        givable(r) &&
        !readersOf(r, agents).includes(agent) &&
        !inHarbor(r, copies),
    );
    if (missing.length === 0) return;
    run(
      { type: "relocate", items: missing, to: { kind: "agent", agent } },
      {
        title: `${AGENTS[agent].name} reads ${rulesWord(missing.length)} now`,
        description:
          "Each one is added to a rules file it reads, made when it is missing.",
      },
      { texts: missing.map((r) => r.text) },
      () => setPicked(new Set()),
    );
  };
  const moveMany = (
    list: readonly KnowledgeItemView[],
    to: ItemTarget | "own-project",
  ): void =>
    run(
      {
        type: "relocate",
        items: list,
        to: to === "own-project" ? { kind: "own-project" } : to,
      },
      {
        title: `Moved ${rulesWord(list.length)}`,
        description:
          to === "own-project" || to.kind === "harbor"
            ? `Now in ${KM_NAMES.learnings}: Harbor keeps them and gives them to every agent when it's useful.`
            : `They now live in ${targetName(to)}.`,
      },
      { texts: list.map((r) => r.text) },
      () => setPicked(new Set()),
    );

  const addRule = (text: string, target: ItemTarget): void =>
    run(
      { type: "add", text, target },
      {
        title: "Rule added",
        description:
          target.kind === "harbor"
            ? `Kept in ${KM_NAMES.learnings}. Every agent gets it when it's useful.`
            : `Written in ${targetName(target)}.`,
      },
      { texts: [text], open: text },
      () => {
        setAdding(false);
        setAddSeed(null);
        setQuery("");
        if (vaultView) return;
        // It opens on its own tab: kept in Harbor on Learnings, written in a
        // file on Rules files, whichever tab New rule was opened from.
        const home: KnowledgeType =
          target.kind === "harbor" ? "learnings" : "instructions";
        if (type === null || type === home) return;
        const next = new URLSearchParams(searchParams);
        next.delete("item");
        if (home === "instructions") next.delete("type");
        else next.set("type", home);
        setSearchParams(next, { replace: true });
      },
    );
  const targetName = (to: ItemTarget): string =>
    to.kind === "harbor"
      ? "Harbor"
      : (files.find((f) => f.path === to.path)?.label ?? "the file");
  /** "AGENTS.md", "AGENTS.md and GEMINI.md": the files a give wrote, by name. */
  const fileNames = (placed: readonly ItemTarget[]): string => {
    const names = [
      ...new Set(
        placed.map((to) =>
          to.kind === "harbor"
            ? "Harbor"
            : to.path.slice(
                Math.max(to.path.lastIndexOf("/"), to.path.lastIndexOf("\\")) +
                  1,
              ),
        ),
      ),
    ];
    return names.length <= 1
      ? (names[0] ?? "the rules files")
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  };

  // ----- Picking -----
  const togglePick = (id: string, range: boolean): void => {
    setPicked((now) => {
      if (range) return pickRange(order, anchor, id, now);
      const next = new Set(now);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setAnchor(id);
  };

  /** The box on a head or the search row: all of them, or none when all are picked. */
  const pickAll = (list: readonly KnowledgeItemView[]): void => {
    setPicked((now) => {
      const next = new Set(now);
      const all = list.every((i) => now.has(i.id));
      for (const item of list) {
        if (all) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  };

  // ----- Keys -----
  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !isOverlayOpen()) {
        if (adding && !isTypingTarget(event)) {
          closeAdding();
          return;
        }
        if (picked.size > 0) {
          setPicked(new Set());
          return;
        }
        if (selected && !isTypingTarget(event)) {
          closeRule();
          return;
        }
      }
      if (
        event.defaultPrevented ||
        !isPlainKeyContext(event) ||
        isOverlayOpen()
      )
        return;
      const at = selected ? order.indexOf(selected.id) : -1;
      const key = event.key.toLowerCase();
      // The Vault owns `/` and `N` (with the active doc's context); keep `E` for editing the open rule.
      if (vaultView && key !== "e") return;
      // The graph has no rows to move through or pick; N still adds a rule.
      if (graphView && key !== "n") return;
      if (key === "j" || key === "arrowdown") {
        const id = order[Math.min(order.length - 1, at + 1)];
        if (id) {
          event.preventDefault();
          select(id);
        }
      } else if (key === "k" || key === "arrowup") {
        const id = order[Math.max(0, at - 1)];
        if (id) {
          event.preventDefault();
          select(id);
        }
      } else if (key === "x" && selected) {
        event.preventDefault();
        togglePick(selected.id, event.shiftKey);
      } else if (key === "e" && selected) {
        event.preventDefault();
        setEditRequest((n) => n + 1);
      } else if (key === "n" && canAdd) {
        event.preventDefault();
        setAdding(true);
      } else if (key === "/") {
        event.preventDefault();
        searchBox.current?.focus();
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  });

  // Rows get one handler object that never changes, so a row re-renders only
  // when its own rule, selection or pick does, not on every key press.
  const latest = useRef<RowHandlers | null>(null);
  latest.current = {
    select: (item, event) => {
      if (event.shiftKey) togglePick(item.id, true);
      else if (event.metaKey || event.ctrlKey) togglePick(item.id, false);
      else select(item.id);
    },
    pick: (item, range) => togglePick(item.id, range),
    edit: (item) => editRule(item.id),
    share: (item) => actions.share([item]),
    remove: (item) => actions.remove([item]),
  };
  const [rowHandlers] = useState<RowHandlers>(() => ({
    select: (item, event) => latest.current?.select(item, event),
    pick: (item, range) => latest.current?.pick(item, range),
    edit: (item) => latest.current?.edit(item),
    share: (item) => latest.current?.share(item),
    remove: (item) => latest.current?.remove(item),
  }));

  const busy = write.isPending;
  const noRules = items.length === 0;
  const pickedRepos = new Set(pickedRules.map((r) => r.repoId));
  const [pickedRepo] = pickedRepos;

  const links = graphView || selected ? linksNow() : null;
  const rulesById = useMemo(
    () => new Map(rules.map((rule) => [rule.id, rule])),
    [rules],
  );
  const linkedTo = (rule: KnowledgeItemView): LinkedRule[] =>
    (links?.byRule.get(rule.id) ?? []).flatMap((end) => {
      const other = rulesById.get(end.id);
      return other
        ? [{ id: other.id, label: end.label, words: ruleWords(other) }]
        : [];
    });
  // The Graph: where the same rule is written in two places (`copies.ts`).
  // Old links name a project (`?project=`): that project's card opens.
  // The same rows keep the same array, so a click does not work it out again.
  const graphRowsRef = useRef<KnowledgeItemView[]>([]);
  if (!sameRows(graphRowsRef.current, inThisView)) {
    graphRowsRef.current = inThisView;
  }
  const graphRows = graphRowsRef.current;
  const graphLinks = links?.links;
  const copiesMap = useMemo(
    () =>
      graphView
        ? copiesScene({
            rows: graphRows,
            links: graphLinks ?? [],
            names: repoNames,
          })
        : null,
    [graphView, graphRows, graphLinks, repoNames],
  );
  const [graphSettings, setGraphSettings] = useState<GraphSettings>(
    DEFAULT_GRAPH_SETTINGS,
  );
  const [linkStrength, setLinkStrength] = useState(0.5);
  const drawn = useMemo(
    () =>
      graphView
        ? ruleGraph({
            rows: graphRows,
            links: graphLinks ?? [],
            names: repoNames,
            settings: graphSettings,
          })
        : null,
    [graphView, graphRows, graphLinks, repoNames, graphSettings],
  );
  const graphPick = graphPickFrom(searchParams, copiesMap, drawn);
  const setGraphParam = (
    key: "pair" | "project",
    value: string | null,
  ): void => {
    const params = new URLSearchParams(searchParams);
    if (value === null) params.delete(key);
    else params.set(key, value);
    if (key === "pair" && value !== null) params.delete("item");
    setParams(params);
  };

  // Picked rules keep their column beside the list, so more can be picked;
  // one rule opens in the detail pane beside the list, from the list or the graph.
  // New rule opens in the same column, in place of whichever pane was open.
  const panelOpen =
    !adding && !graphView && !vaultView && pickedRules.length > 0;
  const ruleOpen = !adding && pickedRules.length === 0 && selected !== null;
  const closeAdding = useCallback((): void => {
    setAdding(false);
    setAddSeed(null);
  }, []);
  const clearPicked = useCallback((): void => setPicked(new Set()), []);

  // Rules files opens on which agents get the rules in files
  // (KNOWLEDGE_UX_REDESIGN_PLAN, R3): the files in this project, or all.
  // Learnings are not counted here: every agent gets them, on their own tab.
  const showReach =
    !frame &&
    !graphView &&
    !vaultView &&
    atKnowledge &&
    type === "instructions";
  const reachView: View = project ? { by: "repo", id: project } : { by: "all" };
  const reachRules = showReach
    ? rules.filter(
        (r) =>
          tabKind(r, merged.places) === "files" && inView(r, reachView, facts),
      )
    : [];
  const reach = agents.map((agent) => ({
    agent,
    gets: reachRules.filter(
      (r) => readersOf(r, agents).includes(agent) || inHarbor(r, copies),
    ).length,
  }));

  return (
    <>
      <PageBar
        title={frame?.title ?? KM_NAMES.knowledge}
        actions={frame?.actions}
      />
      {/* The list and the one pane beside it, opened and closed the way
          every page's pane is (`side-pane.tsx`). The tab row is inside, so
          the pane stands full height under the page bar with its head on the
          tab row's line. The page's own keys close it, so the slots leave Esc
          alone. */}
      <SidePaneLayout>
        {vaultView ? (
          <MemoryVault
            items={items}
            findings={findings}
            repoNames={repoNames}
            solo={solo}
            pickedRepo={project}
            preferredKind={vaultPreferredKind}
            selectedId={selected?.id ?? null}
            busy={busy}
            canDelete={(item) =>
              item.source.kind !== "skill" && canWrite([item])
            }
            onSelectItem={(item) => select(item.id)}
            onEditItem={(item) => editRule(item.id)}
            onAddRule={(seed) => {
              setAddSeed(seed);
              setAddOpenCount((n) => n + 1);
              setAdding(true);
            }}
            onDeleteItem={(item) => actions.remove([item])}
            onOpenGraph={(repoId) => {
              const next = new URLSearchParams(searchParams);
              next.set("view", "graph");
              next.delete("item");
              if (repoId) next.set("project", repoId);
              else next.delete("project");
              setSearchParams(next);
            }}
          />
        ) : (
          <>
            {/* The list's segments, as tabs: every rule or what one agent gets;
          on Notes, the kinds of note. The view switch sits on their right. */}
            {atKnowledge &&
              !frame &&
              (showReach || (type === "notes" && !noRules && !graphView)) && (
                <PageTabRow
                  label={type === "notes" ? "Kinds of note" : "Rules by agent"}
                >
                  {showReach && (
                    <>
                      <button
                        type="button"
                        aria-pressed={view.by !== "agent"}
                        onClick={() =>
                          setParams(withView(searchParams, { by: "all" }))
                        }
                        className={pageTabClass(view.by !== "agent")}
                      >
                        All{" "}
                        <span className={PAGE_TAB_COUNT}>
                          {reachRules.length.toLocaleString("en-US")}
                        </span>
                      </button>
                      {reach.map((r) => {
                        const on = view.by === "agent" && view.id === r.agent;
                        return (
                          <button
                            key={r.agent}
                            type="button"
                            aria-pressed={on}
                            title={`The rules ${AGENTS[r.agent].name} gets`}
                            onClick={() =>
                              setParams(
                                withView(searchParams, {
                                  by: "agent",
                                  id: r.agent,
                                }),
                              )
                            }
                            className={pageTabClass(on)}
                          >
                            <AgentLogo id={r.agent} size={14} />
                            {AGENTS[r.agent].name}{" "}
                            <span className={PAGE_TAB_COUNT}>
                              {r.gets.toLocaleString("en-US")}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}
                  {type === "notes" && !noRules && !graphView && (
                    <MemoryKindTabs
                      // The same rows the list counts, before the kind is picked.
                      items={ofType.filter(
                        (i) =>
                          inView(i, view, facts) &&
                          (!staleOnly || isStale(i, now)),
                      )}
                      value={memoryKind}
                      onChange={(kind) =>
                        setParams(withMemoryKind(searchParams, kind))
                      }
                    />
                  )}
                </PageTabRow>
              )}
            <div className="relative flex min-h-0 flex-col [container-name:km-list] [container-type:inline-size]">
              {/* The bar above names the page; this one quiet line says what
              is in it, as the mock's rows do, without a second title. */}
              {frame?.head}
              {/* One quiet row: the search, the filters in use, one Filter menu
              and New rule. The pick-all box has its own narrow column, the
              rows' left gutter, always shown (F5). */}
              {/* With a pane open the list column can be 400px: the search gives
              way first, the count and the library link's words step aside,
              and a row still too long wraps rather than run under the pane. */}
              <div className="group/bar relative flex min-w-0 flex-none flex-wrap items-center gap-x-2 gap-y-2 px-6 pt-4">
                <label
                  className={cn(SEARCH_FIELD, "min-w-[140px] flex-initial")}
                >
                  <Search
                    aria-hidden
                    className="pointer-events-none size-3.5 flex-none text-text-tertiary"
                  />
                  <input
                    ref={searchBox}
                    type="search"
                    aria-label={searchWords(
                      type,
                      solo ? AGENTS[agents[0] ?? "claude"].name : null,
                      graphView,
                    )}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.stopPropagation();
                        if (query) setQuery("");
                        else event.currentTarget.blur();
                      }
                      if (event.key === "Enter") {
                        const [first] = order;
                        if (first) select(first);
                        event.currentTarget.blur();
                      }
                    }}
                    placeholder={searchWords(
                      type,
                      solo ? AGENTS[agents[0] ?? "claude"].name : null,
                      graphView,
                    )}
                    className="h-full min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary [&::-webkit-search-cancel-button]:hidden"
                  />
                  {query ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Clear the search"
                      onClick={() => {
                        setQuery("");
                        searchBox.current?.focus();
                      }}
                      className="size-5 flex-none rounded text-text-tertiary hover:text-text-primary [&_svg]:size-3"
                    >
                      <X />
                    </Button>
                  ) : null}
                </label>
                {!noRules && (
                  <Filters
                    rules={onType}
                    view={view}
                    facts={facts}
                    agents={agents}
                    solo={solo}
                    repoIds={repoIds}
                    repoNames={repoNames}
                    onView={setView}
                    lenses={!frame}
                    unread={type === "notes" && !graphView}
                    notes={
                      // All lists notes among the rest: a menu. Memory has tabs.
                      // The Graph leaves notes out, so it has no notes menu.
                      type === null &&
                      !graphView && (
                        <MemoryKindFilter
                          items={rules}
                          value={memoryKind}
                          onChange={(kind) =>
                            setSearchParams(
                              withMemoryKind(searchParams, kind),
                              {
                                replace: true,
                              },
                            )
                          }
                        />
                      )
                    }
                    cleanup={[
                      ...(staleCount > 0 || staleOnly
                        ? [
                            {
                              label: `Not changed in ${STALE_DAYS} days`,
                              count: staleCount,
                              on: staleOnly,
                              toggle: () =>
                                setParams(withStale(searchParams, !staleOnly)),
                            },
                          ]
                        : []),
                      ...(same && (same.groups.length > 0 || sameOnly)
                        ? [
                            {
                              label: "Same as another",
                              count: same.byRow.size,
                              on: sameOnly,
                              toggle: () => {
                                const next = new URLSearchParams(searchParams);
                                if (sameOnly) next.delete("same");
                                else next.set("same", "1");
                                setParams(next);
                              },
                            },
                          ]
                        : []),
                    ]}
                    sort={graphView ? null : sort}
                    onSort={(next) => setParams(withSort(searchParams, next))}
                  />
                )}
                <span className="flex-1" />
                {/* The Graph says what it shows in its own count line, for the
                project in view; a count of every row here would contradict it. */}
                {graphView ? null : (
                  <>
                    <span className="flex-none text-xs tabular-nums text-text-tertiary group-data-[pane]/pane:hidden">
                      {query
                        ? `${visible.length.toLocaleString()} of ${inThisView.length.toLocaleString()}`
                        : countWord(inThisView.length, type)}
                    </span>
                    {/* What every row shares, said once instead of a column. */}
                    {sharedWords.length > 0 && (
                      <span className="min-w-0 truncate text-xs text-text-tertiary group-data-[pane]/pane:hidden">
                        {sharedWords.map((words) => `· ${words}`).join(" ")}
                      </span>
                    )}
                  </>
                )}
                {/* The gap's own fix where the gap is seen (fresh-eyes F5):
                in "Missing for Cursor", give Cursor every rule listed. */}
                {view.by === "missing" &&
                  !graphView &&
                  inThisView.length > 0 && (
                    <LockedHint locked={!canWrite(inThisView)}>
                      <Button
                        size="sm"
                        className="h-7 flex-none px-2.5 text-xs"
                        disabled={busy || !canWrite(inThisView)}
                        onClick={() => giveMany(inThisView, view.id)}
                      >
                        Give {AGENTS[view.id].name} all {inThisView.length}
                      </Button>
                    </LockedHint>
                  )}
                {/* Harbor's own page keeps facts, how-tos and file uploads,
                which this list does not show: never cut a Harbor feature. */}
                {type === "learnings" && (
                  <Button
                    asChild
                    variant="ghost"
                    size="sm"
                    className="h-7 flex-none px-2.5 text-xs text-text-secondary"
                  >
                    {/* It leaves this list for Harbor's library page, which
                    takes a moment to open: the arrow and the hover line say
                    so, so the click does not read as dead (F10). */}
                    <Link
                      to={LIBRARY_PATH}
                      title="Open Harbor's facts, how-tos and files on their own page"
                    >
                      <span className="group-data-[pane]/pane:sr-only">
                        Facts, how-tos and files
                      </span>
                      <ArrowUpRight />
                    </Link>
                  </Button>
                )}
                {/* A framed table (a project's or an agent's page) has no bar
                action of its own, so its New rule stays in this row. */}
                {/* The page's one primary action, at the right end of the
                search row. Notes have none: agents write those themselves. */}
                {canAdd && (
                  <Button
                    size="sm"
                    className="h-7 flex-none px-2.5 text-xs"
                    onClick={() => setAdding(true)}
                  >
                    New {KM_ONE.instructions}
                  </Button>
                )}
              </div>
              {/* Learnings says what memory saved you as one quiet line of
              numbers under its toolbar; a framed list does not. */}
              {!frame && type === "learnings" && !graphView && (
                <MemoryMeterLine place="learnings" className="px-6 pt-3" />
              )}

              {graphView ? (
                <section
                  aria-label="Graph"
                  className="relative mt-3 flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border"
                >
                  {noRules ? (
                    <NothingRead onAdd={() => setAdding(true)} />
                  ) : graphRows.length === 0 ? (
                    <EmptyState
                      icon={FileText}
                      title="Nothing to show"
                      description={emptyLine(view, type, repoNames)}
                      action={
                        view.by !== "all" ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setView({ by: "all" })}
                          >
                            Show all {kmMany("instructions")}
                          </Button>
                        ) : undefined
                      }
                    />
                  ) : copiesMap && drawn ? (
                    <RuleGraphView
                      graph={drawn}
                      scene={copiesMap}
                      items={items}
                      settings={graphSettings}
                      onSettings={setGraphSettings}
                      linkStrength={linkStrength}
                      onLinkStrength={setLinkStrength}
                      query={query}
                      selected={selected?.id ?? null}
                      isolated={graphPick.isolated}
                      onIsolate={(id) => setGraphParam("project", id)}
                      band={graphPick.band}
                      onBand={(id) => setGraphParam("pair", id)}
                      onOpenRule={select}
                      onWrite={(request, done) => run(request, done, {})}
                      busy={busy}
                      canWrite={(request) => desktop || !writeNeedsApp(request)}
                      ruleOpen={ruleOpen}
                    />
                  ) : null}
                </section>
              ) : (
                <section
                  aria-label={type ? typeLabel(type) : KM_NAMES.knowledge}
                  data-knowledge-list=""
                  data-one-where={oneWhere ? "" : undefined}
                  data-one-who={oneWho ? "" : undefined}
                  style={
                    {
                      ...(oneWhere ? { "--km-where": "0px" } : {}),
                      ...(oneWho ? { "--km-who": "0px" } : {}),
                    } as React.CSSProperties
                  }
                  className="mx-2 mt-2 flex min-h-0 flex-1 flex-col overflow-hidden [&[data-one-where]_.km-col-where]:invisible [&[data-one-who]_.km-col-who]:invisible"
                >
                  {!noRules && visible.length > 0 && (
                    <ColumnHead
                      sort={sort}
                      onSort={(next) => setParams(withSort(searchParams, next))}
                      columnSort={columnSort}
                      onColumnSort={(col, first) =>
                        setParams(
                          withListSort(
                            searchParams,
                            nextListSort(columnSort, col, first ?? "asc"),
                          ),
                        )
                      }
                      pick={
                        <Checkbox
                          checked={pickAllState(visible, picked)}
                          aria-label={`Pick all ${visible.length} shown`}
                          title={
                            pickAllState(visible, picked) === true
                              ? "Clear the picks"
                              : `Pick all ${visible.length} shown`
                          }
                          onCheckedChange={() => pickAll(visible)}
                          className={cn(PICK_BOX)}
                        />
                      }
                      notes={type === "notes"}
                      compact={ruleOpen || panelOpen}
                      kind={type === "notes" && memoryKind === null}
                    />
                  )}
                  <ScrollArea className="min-h-0 flex-1 [&_[data-radix-scroll-area-viewport]>div]:!block">
                    {noRules ? (
                      <NothingRead onAdd={() => setAdding(true)} />
                    ) : visible.length === 0 ? (
                      query ? (
                        <EmptyState
                          icon={SearchX}
                          title={`No rule mentions \u201c${query}\u201d${view.by !== "all" ? ` in ${viewName(view, repoNames)}` : ""}.`}
                          description="Try other words, or add it as a rule."
                          action={
                            <div className="flex gap-2">
                              {canAdd && (
                                <Button
                                  variant="default"
                                  size="sm"
                                  onClick={() => setAdding(true)}
                                >
                                  Add it as a {KM_ONE.instructions}
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setQuery("")}
                              >
                                Clear the search
                              </Button>
                            </div>
                          }
                        />
                      ) : (
                        <EmptyState
                          icon={FileText}
                          title={emptyTitle(view, type)}
                          description={emptyLine(view, type, repoNames)}
                          action={
                            <div className="flex gap-2">
                              {canAdd && (
                                <Button
                                  variant="default"
                                  size="sm"
                                  onClick={() => setAdding(true)}
                                >
                                  New {KM_ONE.instructions}
                                </Button>
                              )}
                              {view.by !== "all" && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setView({ by: "all" })}
                                >
                                  Show all {kmMany("instructions")}
                                </Button>
                              )}
                            </div>
                          }
                        />
                      )
                    ) : (
                      <TooltipProvider delayDuration={300}>
                        <VirtualRules
                          groups={groups}
                          selectedId={selected?.id ?? null}
                          picked={picked}
                          onPickGroup={(group) => pickAll(group.items)}
                          renderRule={(item, top, scope) => (
                            <RuleRow
                              key={item.id}
                              item={item}
                              places={placesOf(item).length}
                              flag={flags.get(item.id) ?? null}
                              problem={problems.get(item.id) ?? null}
                              selected={selected?.id === item.id}
                              picked={picked.has(item.id)}
                              // Every row shows every agent's logo: who reads it
                              // full, who does not faded.
                              readers={readersById.get(item.id) ?? null}
                              everyone={allKnow(item)}
                              // On a type tab the tab says what it is; Memory
                              // says a note's kind in its own column on All.
                              badge={type === null}
                              kindColumn={
                                type === "notes" && memoryKind === null
                              }
                              notes={type === "notes"}
                              compact={ruleOpen || panelOpen}
                              agents={agents}
                              flash={flashing.has(item.id)}
                              now={now}
                              on={rowHandlers}
                              top={top}
                              scope={scope}
                            />
                          )}
                        />
                      </TooltipProvider>
                    )}
                  </ScrollArea>
                </section>
              )}

              <PickBar
                picked={pickedRules}
                agents={agents}
                solo={solo}
                busy={busy}
                locked={!canWrite(pickedRules)}
                moveFiles={
                  pickedRepos.size === 1
                    ? files.filter((f) => f.repoId === (pickedRepo ?? null))
                    : []
                }
                onShare={() =>
                  actions.share(
                    pickedRules.filter((r) => givable(r) && !allKnow(r)),
                  )
                }
                onGive={(agent) => giveMany(pickedRules, agent)}
                onMove={(to) => moveMany(pickedRules, to)}
                onRemove={() =>
                  actions.remove(
                    pickedRules.filter((r) => r.source.kind !== "skill"),
                  )
                }
                onClear={() => setPicked(new Set())}
              />
            </div>
          </>
        )}

        {/* The landing mock's third pane (AppShot `as__detail`): the open
            rule beside the list, never over it, so another row, a filter or
            J and K change the rule it shows. Esc and its ✕ close it. */}
        {ruleOpen && (
          <SidePaneSlot onClose={closeRule} escape={false}>
            <PaneShell
              label={selected ? ruleWords(selected) : "Rule"}
              data-peek=""
            >
              {/* A row that is gone (a filter, a removal): the pane keeps its
                head and its close button. */}
              {!selected && <PaneHead onClose={closeRule} />}
              {selected && (
                <RulePanel
                  // A new rule is a new pane body: its words ease in again.
                  key={selected.id}
                  onClose={closeRule}
                  item={selected}
                  places={placesOf(selected)}
                  items={items}
                  findings={findings}
                  history={history.data ?? (history.isError ? [] : null)}
                  flag={flags.get(selected.id) ?? null}
                  solo={solo}
                  agents={agents}
                  repoNames={repoNames}
                  giveFiles={summary.data?.giveFiles}
                  editRequest={editRequest}
                  busy={busy}
                  actions={actions}
                  onSelect={select}
                  linked={linkedTo(selected)}
                  same={(same?.byRow.get(selected.id) ?? [])
                    .filter((id) => id !== selected.id)
                    .flatMap((id) => rulesById.get(id) ?? [])}
                  copied={inHarbor(selected, copies)}
                  locked={!canWrite([selected])}
                  now={now}
                  above={
                    drawn ? (
                      <LocalRuleGraph
                        graph={drawn}
                        nodeId={selected.id}
                        onOpenRule={select}
                      />
                    ) : null
                  }
                />
              )}
            </PaneShell>
          </SidePaneSlot>
        )}
        {panelOpen && (
          <SidePaneSlot onClose={clearPicked} escape={false}>
            <PaneShell label={`Picked ${kmMany(pageNoun(type))}`}>
              <PickedPanel
                picked={pickedRules}
                noun={noun}
                onClear={clearPicked}
              />
            </PaneShell>
          </SidePaneSlot>
        )}
        {adding && (
          <SidePaneSlot onClose={closeAdding} escape={false}>
            <PaneShell label={`New ${KM_ONE.instructions}`}>
              <NewRulePane
                key={addOpenCount}
                onClose={closeAdding}
                initialText={
                  addSeed?.initialText ?? (visible.length === 0 ? query : "")
                }
                initialRepo={addSeed ? addSeed.repoId : project}
                initialWhere={
                  addSeed
                    ? addSeed.where
                    : type === "instructions"
                      ? "file"
                      : "harbor"
                }
                repos={
                  summary.data?.repos ?? repoIds.map((id) => ({ id, name: id }))
                }
                files={files}
                agents={agents}
                busy={busy}
                onAdd={({ text, target }) => addRule(text, target)}
              />
            </PaneShell>
          </SidePaneSlot>
        )}
      </SidePaneLayout>

      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Give it to the whole project?</AlertDialogTitle>
            <AlertDialogDescription>{confirm?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it to the folder</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const go = confirm?.go;
                setConfirm(null);
                go?.();
              }}
            >
              Give to every agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={removing.length > 0}
        onOpenChange={(open) => {
          if (!open) setRemoving([]);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{removingLabel(removing)}?</AlertDialogTitle>
            <AlertDialogDescription>
              {removingWhat(removing)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="secondary"
              onClick={() => {
                const list = removing;
                setRemoving([]);
                removeNow(list);
              }}
            >
              <Trash2 />
              {removingLabel(removing)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** A rule in a file, or a note: what can be given to more agents (a note as a copy). */
function givable(item: KnowledgeItemView): boolean {
  const kind = kindOf(item.source.kind);
  return kind === "files" || kind === "notes";
}

/** Every one is a note an agent wrote itself: removing deletes its file. */
function allNotes(list: readonly KnowledgeItemView[]): boolean {
  return (
    list.length > 0 && list.every((i) => kindOf(i.source.kind) === "notes")
  );
}

/**
 * The search box's words, in the page's own noun (F7): "Search instructions",
 * "Search memory", or one agent's when the list shows only that agent.
 */
function searchWords(
  type: KnowledgeType | null,
  agent: string | null,
  graph = false,
): string {
  // The Graph holds both: "Search everything".
  const what = graph
    ? "everything"
    : type === "notes"
      ? kmMany("memory")
      : type === "skills"
        ? "skills"
        : kmMany(pageNoun(type));
  return agent ? `Search ${agent}'s ${what}` : `Search ${what}`;
}

/** A tab's own noun: memories on Agent memory, learnings on Learnings, else rules. */
function pageNoun(
  type: KnowledgeType | null,
): "memory" | "learnings" | "instructions" {
  if (type === "notes") return "memory";
  if (type === "learnings") return "learnings";
  return "instructions";
}

/** The list's count, in the tab's own noun: "12 notes", "1 skill". */
function countWord(n: number, type: KnowledgeType | null): string {
  if (type === "skills") {
    return `${n.toLocaleString()} ${n === 1 ? "skill" : "skills"}`;
  }
  return kmCount(n, pageNoun(type));
}

/** One line of the virtual list: a group's head or a rule, 36px each. */
type ListLine =
  | { kind: "head"; key: string; group: ScopeGroup }
  | { kind: "rule"; key: string; item: KnowledgeItemView; scope: string };

/**
 * Every line's height, a rule's and a group's head alike: the virtualizer
 * places each line LINE_PX below the last, so a head drawn any taller (a gap
 * above it) would overlap the row under it.
 */
const LINE_PX = 44;

/**
 * The mock's table (AppShot `as__head`, `as__rows li`): the rule, From, Given
 * to, then its date; Memory adds Changed. 16px between columns, 24px in.
 * The date column fits its name and the sort arrow: at 56px "Added" read
 * "Add..." (2026-12-09).
 */
const COLS =
  "grid-cols-[minmax(0,1fr)_var(--km-where,148px)_var(--km-who,150px)_72px_76px]";
const COLS_NOTES =
  "grid-cols-[minmax(0,1fr)_var(--km-where,148px)_var(--km-who,150px)_88px]";
/**
 * With the pane open the list is about 600px at a 1280px window, and the
 * full columns left a rule three letters ("The ..."). The pane already says
 * where it is written and when, so the list keeps the words, who has it, and
 * one date: Added for rules, Changed for notes.
 */
const COLS_COMPACT = "grid-cols-[minmax(0,1fr)_var(--km-who,150px)_88px]";
/** Rules with the pane open: the words, who gets them and what they cost. */
const COLS_COMPACT_RULES = "grid-cols-[minmax(0,1fr)_var(--km-who,150px)_72px]";

/**
 * Memory on All: the note's kind as quiet words in its own narrow column, not
 * a bordered pill on every row ("Project note" fifteen times was noise).
 */
const COLS_NOTES_KIND =
  "grid-cols-[minmax(0,1fr)_96px_var(--km-where,148px)_var(--km-who,150px)_88px]";
const COLS_COMPACT_KIND =
  "grid-cols-[minmax(0,1fr)_96px_var(--km-who,150px)_88px]";
/*
 * In a list narrower than 520px (a pane open in a narrower window) the compact
 * rows give "Who gets it" no width (`--km-who`, app.css `km-list`): the pane
 * says who gets the open rule, and the list keeps the rule's words.
 */

function columns(notes: boolean, compact: boolean, kind: boolean): string {
  if (compact) {
    if (kind) return COLS_COMPACT_KIND;
    return notes ? COLS_COMPACT : COLS_COMPACT_RULES;
  }
  if (kind) return COLS_NOTES_KIND;
  return notes ? COLS_NOTES : COLS;
}
const ROW_GRID = "grid items-center gap-4 pl-11 pr-12";

/** The heads that sort besides the date (which is `?sort=newest|oldest`). */
const RULE_SORTS = ["says", "where", "who", "cost"] as const;
type RuleSort = (typeof RULE_SORTS)[number];

/** The column heads over the rows. */
function ColumnHead({
  pick,
  notes,
  compact,
  kind,
  sort,
  onSort,
  columnSort,
  onColumnSort,
}: {
  /** The date column's order; a press steps newest, oldest, as written. */
  sort: Sort;
  onSort: (sort: Sort) => void;
  /** The other columns' order: one of them, or none. */
  columnSort: ListSort<RuleSort>;
  onColumnSort: (col: RuleSort, first?: SortDir) => void;
  /** The pick-all box, in the rows' own checkbox column. */
  pick: React.ReactNode;
  notes: boolean;
  /** The pane is open beside the list: From and one date step aside. */
  compact: boolean;
  /** Memory on All: a Kind column after the note. */
  kind: boolean;
}): React.ReactElement {
  return (
    <div
      role="row"
      className={cn(
        ROW_GRID,
        columns(notes, compact, kind),
        "relative h-8 flex-none border-b border-border text-2xs text-text-tertiary",
      )}
    >
      <div className="absolute left-4 top-1/2 grid -translate-y-1/2 place-items-center">
        {pick}
      </div>
      <SortHead
        label="What it says"
        col="says"
        sort={columnSort}
        onSort={onColumnSort}
      />
      {kind && <span>Kind</span>}
      {!compact && (
        <span className="km-col-where min-w-0 overflow-hidden">
          <SortHead
            label="Where"
            col="where"
            sort={columnSort}
            onSort={onColumnSort}
          />
        </span>
      )}
      <span className="km-col-who min-w-0 overflow-hidden">
        <SortHead
          label="Who gets it"
          col="who"
          sort={columnSort}
          onSort={onColumnSort}
          first="desc"
        />
      </span>
      {/* What a rule costs: its words ride along with every message. */}
      {!notes && (
        <SortHead
          label="Cost"
          col="cost"
          sort={columnSort}
          onSort={onColumnSort}
          first="desc"
          align="end"
        />
      )}
      {!compact && !notes && (
        <DateHead label="Added" sort={sort} onSort={onSort} />
      )}
      {notes && <DateHead label="Changed" sort={sort} onSort={onSort} />}
    </div>
  );
}

/**
 * The date column's name, as the button that orders the list by it: newest,
 * oldest, as written. Its order is `?sort=newest|oldest` (`note-age.ts`, the
 * filter menu says it too), drawn as the shared head.
 */
function DateHead({
  label,
  sort,
  onSort,
}: {
  label: string;
  sort: Sort;
  onSort: (sort: Sort) => void;
}): React.ReactElement {
  return (
    <SortHead
      label={label}
      col="date"
      sort={
        sort === "file"
          ? { col: null, dir: "desc" }
          : { col: "date", dir: sort === "newest" ? "desc" : "asc" }
      }
      onSort={() => onSort(NEXT_SORT[sort])}
      first="desc"
      align="end"
    />
  );
}

/** What a press on the date column does next: newest, oldest, as written. */
const NEXT_SORT: Record<Sort, Sort> = {
  file: "newest",
  newest: "oldest",
  oldest: "file",
};

/** The groups as one run of lines: each head, then its rules. */
function listLines(groups: readonly ScopeGroup[]): ListLine[] {
  return groups.flatMap((group): ListLine[] => [
    { kind: "head", key: `head:${group.id}`, group },
    ...group.items.map(
      (item): ListLine => ({
        kind: "rule",
        key: item.id,
        item,
        scope: group.id,
      }),
    ),
  ]);
}

/**
 * The list, drawn only where it can be seen (a real Mac had 1,940 rules; all
 * of them at once made the app lag). Heads and rules are one run of 36px
 * lines. The head of the group being read stays pinned at the top, and the
 * open rule is always drawn and scrolled into view (J, K, a ?item= link).
 */
function VirtualRules({
  groups,
  selectedId,
  picked,
  onPickGroup,
  renderRule,
}: {
  groups: readonly ScopeGroup[];
  selectedId: string | null;
  picked: ReadonlySet<string>;
  /** The head's box: every row of the group, or none. */
  onPickGroup: (group: ScopeGroup) => void;
  renderRule: (
    item: KnowledgeItemView,
    top: number,
    scope: string,
  ) => React.ReactElement;
}): React.ReactElement {
  const lines = useMemo(() => listLines(groups), [groups]);
  const heads = useMemo(
    () => lines.flatMap((line, index) => (line.kind === "head" ? [index] : [])),
    [lines],
  );
  const selectedIndex = selectedId
    ? lines.findIndex(
        (line) => line.kind === "rule" && line.item.id === selectedId,
      )
    : -1;
  // The head of the first group in view, worked out with the range.
  const pinned = useRef(0);
  // The ScrollArea's viewport scrolls. Found from the list itself: the list's
  // own node is in place before its effects run, the ScrollArea's ref is not.
  const listRef = useRef<HTMLUListElement>(null);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () =>
      listRef.current?.closest<HTMLElement>(
        "[data-radix-scroll-area-viewport]",
      ) ?? null,
    estimateSize: () => LINE_PX,
    getItemKey: (index) => lines[index]?.key ?? index,
    overscan: 10,
    paddingStart: 0,
    paddingEnd: 24,
    // A row scrolled to stops under the pinned head, not behind it.
    scrollPaddingStart: LINE_PX,
    rangeExtractor: (range) => {
      pinned.current =
        heads.filter((index) => index <= range.startIndex).at(-1) ?? 0;
      const shown = new Set(defaultRangeExtractor(range));
      shown.add(pinned.current);
      // The open rule stays drawn, so its focus and panel never lose it.
      if (selectedIndex >= 0) shown.add(selectedIndex);
      return [...shown].sort((a, b) => a - b);
    },
  });

  // J, K and a ?item= link bring the open rule into view.
  useEffect(() => {
    if (selectedIndex >= 0) {
      virtualizer.scrollToIndex(selectedIndex, { align: "auto" });
    }
  }, [selectedIndex, virtualizer]);

  const offset = virtualizer.scrollOffset ?? 0;
  return (
    <ul
      ref={listRef}
      className="relative"
      // Room under the last row for the floating picked bar, so it never
      // hides a row you can't scroll past.
      style={{
        height:
          virtualizer.getTotalSize() + (picked.size > 0 ? BAR_ROOM_PX : 0),
      }}
    >
      {virtualizer.getVirtualItems().map((row) => {
        const line = lines[row.index];
        if (!line) return null;
        if (line.kind === "rule") {
          return renderRule(line.item, row.start, line.scope);
        }
        // The group being read keeps its head at the top while its rows
        // scroll under it; every other head scrolls with its rows.
        const stuck = row.index === pinned.current && row.start < offset;
        return (
          <li
            key={line.key}
            data-group={line.group.name}
            style={
              stuck ? undefined : { transform: `translateY(${row.start}px)` }
            }
            className={cn(
              "bg-background",
              stuck
                ? "sticky top-0 z-[3]"
                : // Above the pinned head, so the next one slides over it.
                  "absolute left-0 right-0 top-0 z-[4]",
            )}
          >
            <GroupHead
              group={line.group}
              pick={pickAllState(line.group.items, picked)}
              onPick={() => onPickGroup(line.group)}
            />
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A group's head: where it applies and how many. Who reads each rule is on
 * its row, under Given to. A solid backdrop under it, so rows scrolling under the
 * pinned head never show through its corners.
 */
function GroupHead({
  group,
  pick,
  onPick,
}: {
  group: ScopeGroup;
  pick: boolean | "indeterminate";
  onPick: () => void;
}): React.ReactElement {
  return (
    <div className="bg-background">
      <h3 className="group/head relative flex h-11 items-end gap-2 pb-2 pl-11 pr-4 text-xs font-medium text-text-tertiary">
        {/* In the rows' gutter, like theirs, always shown. */}
        <Checkbox
          checked={pick}
          aria-label={`Pick all ${group.items.length} in ${group.name}`}
          onCheckedChange={onPick}
          className={cn(PICK_BOX, "absolute bottom-2.5 left-4")}
        />
        {group.name}
        <span className="font-normal tabular-nums text-text-tertiary">
          {group.items.length}
        </span>
      </h3>
    </div>
  );
}

/** Take back every request of one write, newest first. */
async function undoAll(
  historyIds: readonly string[],
  wroteFiles: boolean,
): Promise<void> {
  for (const id of [...historyIds].reverse()) {
    if (!(await undoHistory(id, wroteFiles))) return;
  }
  toast.success("Undone", MANAGER_TOAST);
}

// ===== The bar for picked rules =====

/**
 * While rules are picked, one bar under the list (in the list's own column,
 * never over a row) says how many and does everything to all of them.
 */
function PickBar({
  picked,
  agents,
  solo,
  busy,
  locked,
  moveFiles,
  onShare,
  onGive,
  onMove,
  onRemove,
  onClear,
}: {
  picked: readonly KnowledgeItemView[];
  agents: readonly AgentId[];
  solo: boolean;
  busy: boolean;
  /** In a plain browser: these writes need the desktop app, so they are off. */
  locked: boolean;
  /** Rules files they can move to: only when they are all in one project. */
  moveFiles: ReturnType<typeof ruleFileChoices>;
  onShare: () => void;
  onGive: (agent: AgentId) => void;
  onMove: (to: ItemTarget | "own-project") => void;
  onRemove: () => void;
  onClear: () => void;
}): React.ReactElement {
  const reduced = useReducedMotion();
  const count = picked.length;
  const shared = picked.filter(givable);
  const movable = picked.filter(
    (r) => kindOf(r.source.kind) === "files" || r.source.kind === "harbor",
  );
  const removable = picked.filter((r) => r.source.kind !== "skill");
  // Labels drop to icons (with tooltips) when the list column is narrow.
  const wide = useWideEnough(BAR_LABELS_MIN_PX);
  // Below this even the short labels run past a 400px list (a pane open in a
  // narrower window): the bar drops the word "picked" and wraps onto two
  // lines rather than run under the pane.
  const tight = wide.width < BAR_ONE_LINE_MIN_PX;
  // Moved by its grip anywhere in the list, remembered for this page.
  const drag = useDraggableBar(useLocation().pathname);
  return (
    // Floats 16px above the list's bottom, centred, never full width: the
    // mock's and Linear's picked bar. The holder covers the list so the bar
    // can be dragged anywhere in it, and lets clicks through to the rows.
    <div
      ref={wide.ref}
      className="pointer-events-none absolute inset-0 z-10 flex items-end justify-center pb-4"
    >
      <div
        ref={drag.barRef}
        className="max-w-full"
        style={{
          transform: `translate(${drag.offset.x}px, ${drag.offset.y}px)`,
        }}
      >
        <TooltipProvider delayDuration={300}>
          <AnimatePresence initial={false}>
            {count > 0 && (
              <motion.div
                role="toolbar"
                aria-label={`${count} picked`}
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
                animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0 }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
                transition={{ type: "spring", bounce: 0, duration: 0.25 }}
                // Lifted clear of the rows: a lighter fill, a stronger edge, a
                // real drop and a top highlight (it was too easy to miss).
                className={cn(
                  "pointer-events-auto flex max-w-full flex-none items-center gap-1 whitespace-nowrap border border-toolbar-edge bg-toolbar p-1.5 text-sm shadow-lifted",
                  tight
                    ? "flex-wrap justify-center rounded-2xl"
                    : "rounded-3xl",
                )}
              >
                <button
                  type="button"
                  aria-label="Move the bar (double-click to put it back)"
                  title="Drag to move. Double-click to put it back."
                  className={cn(
                    "-mr-0.5 grid h-8 w-4 flex-none touch-none place-items-center rounded-md text-text-tertiary outline-none hover:text-text-secondary focus-visible:ring-2 focus-visible:ring-ring",
                    drag.dragging ? "cursor-grabbing" : "cursor-grab",
                  )}
                  {...drag.grip}
                >
                  <GripVertical className="size-3.5" aria-hidden />
                </button>
                <span className="flex flex-none items-center gap-1.5 pl-0.5 pr-1 text-text-secondary">
                  <span className="grid h-5 min-w-5 place-items-center rounded-md bg-accent px-1 text-xs font-medium tabular-nums text-text-primary">
                    {count}
                  </span>
                  <span className={tight ? "sr-only" : undefined}>picked</span>
                </span>
                <BarDivider />
                {!solo && (
                  <>
                    <LockedHint locked={locked}>
                      <BarButton
                        icon={<Share2 />}
                        label="Give to every agent"
                        short="Give to all"
                        wide={wide.ok}
                        // The one step the bar suggests: ink, not a white slab.
                        strong
                        disabled={busy || locked || shared.length === 0}
                        onClick={onShare}
                      />
                    </LockedHint>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <BarButton
                          icon={<UserPlus />}
                          label="Give to"
                          menu
                          wide={wide.ok}
                          disabled={busy || locked || shared.length === 0}
                        />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" side="top">
                        {agents.map((id) => {
                          const missing = shared.filter(
                            (r) => !r.loadedBy.includes(id),
                          ).length;
                          return (
                            <DropdownMenuItem
                              key={id}
                              disabled={missing === 0}
                              onSelect={() => onGive(id)}
                              className="flex justify-between gap-4"
                            >
                              <span className="flex items-center gap-2">
                                <AgentLogo id={id} size={16} />
                                {AGENTS[id].name}
                              </span>
                              <span className="text-xs text-text-tertiary">
                                {missing === 0
                                  ? "reads them all"
                                  : `${missing} to give`}
                              </span>
                            </DropdownMenuItem>
                          );
                        })}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <BarButton
                      icon={<ArrowRightLeft />}
                      label="Move"
                      menu
                      wide={wide.ok}
                      disabled={busy || locked || movable.length === 0}
                    />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    side="top"
                    className="max-w-[320px]"
                  >
                    <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
                      Move them to
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => onMove("own-project")}>
                      Harbor, for every agent
                    </DropdownMenuItem>
                    {moveFiles.map((file) => (
                      <DropdownMenuItem
                        key={file.path}
                        onSelect={() =>
                          onMove({ kind: "file", path: file.path })
                        }
                      >
                        {file.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <LockedHint locked={locked}>
                  <BarButton
                    icon={<Trash2 />}
                    label="Remove"
                    wide={wide.ok}
                    disabled={busy || locked || removable.length === 0}
                    onClick={onRemove}
                  />
                </LockedHint>
                <BarDivider />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className={cn(
                        "size-8 flex-none text-text-tertiary",
                        BAR_HOVER,
                      )}
                      aria-label="Clear"
                      onClick={onClear}
                    >
                      <X />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Clear</TooltipContent>
                </Tooltip>
              </motion.div>
            )}
          </AnimatePresence>
        </TooltipProvider>
      </div>
    </div>
  );
}

/**
 * Below this list width the bar drops its icons and shortens its labels.
 * With icons it is about 650px; with 24px of air each side that needs a 700px
 * list, and with a pane open at a 1280px window the list is about 580px.
 */
const BAR_LABELS_MIN_PX = 700;

/** The narrowest list the bar fits on one line with its short labels. */
const BAR_ONE_LINE_MIN_PX = 500;

/**
 * Room under the last row so it scrolls clear of the picked bar: the bar is
 * 46px (32px buttons, 6px padding, the edge), plus 32px of air.
 */
const BAR_ROOM_PX = 78;

/** The bar's buttons feel like buttons: an 8px corner and a faint fill. */
const BAR_HOVER = "rounded-lg hover:bg-black/[0.05] dark:hover:bg-white/[0.06]";

/** Whether the element is at least `min` wide, kept up to date as it resizes. */
function useWideEnough(min: number): {
  ref: React.RefCallback<HTMLElement>;
  ok: boolean;
  /** The holder's width, Infinity until it is measured. */
  width: number;
} {
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!node || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    watch.observe(node);
    observer.current = watch;
  }, []);
  return { ref, ok: width >= min, width };
}

function BarDivider(): React.ReactElement {
  return <span aria-hidden className="mx-0.5 h-5 w-px flex-none bg-border" />;
}

/**
 * One action in the picked bar: icon and label, all the same size and
 * weight. A menu shows a chevron, never an ellipsis. When the bar is narrow
 * the words stay and the icon goes, with the short label if there is one:
 * icons alone left every action a guess with a pane open at the app's own
 * 1280px window, which is the usual way the bar is seen (2026-12-09).
 */
const BarButton = forwardRef<
  HTMLButtonElement,
  {
    icon: React.ReactElement;
    label: string;
    /** The label on a narrow bar, when the full one is long. */
    short?: string;
    wide: boolean;
    menu?: boolean;
    /** The bar's one suggested step: ink text, the rest secondary. */
    strong?: boolean;
  } & React.ComponentPropsWithoutRef<typeof Button>
>(function BarButton(
  { icon, label, short, wide, menu, strong, className, ...rest },
  ref,
) {
  const shown = wide ? label : (short ?? label);
  const button = (
    <Button
      ref={ref}
      variant="ghost"
      size="sm"
      aria-label={label}
      className={cn(
        "h-8 flex-none gap-1.5 font-medium",
        wide ? "px-3" : "px-2.5",
        BAR_HOVER,
        strong ? "text-text-primary" : "text-text-secondary",
        className,
      )}
      {...rest}
    >
      {wide && icon}
      {shown}
      {menu && <ChevronDown className="size-3.5 opacity-60" aria-hidden />}
    </Button>
  );
  if (shown === label) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
});

// ===== The filters =====

/** One filter in use, as the chip that shows it and clears it. */
interface ActiveFilter {
  key: string;
  label: string;
  count: number | null;
  agent?: AgentId;
  clear: () => void;
}

/** A cleanup filter's chip and menu item: "Not changed in 90 days", "Same as another". */
interface CleanupFilter {
  label: string;
  count: number;
  on: boolean;
  toggle: () => void;
}

/**
 * The filters, quiet: the ones in use as small chips that clear on a click,
 * then one Filter menu holding every lens (read by, missing for, project,
 * has a problem), the cleanup filters and the order. One lens at a time,
 * kept in the URL.
 */
function Filters({
  rules,
  view,
  facts,
  agents,
  solo,
  repoIds,
  repoNames,
  onView,
  notes,
  cleanup,
  sort,
  onSort,
  lenses = true,
  unread = false,
}: {
  rules: readonly KnowledgeItemView[];
  view: View;
  facts: { agents: readonly AgentId[]; flagged: ReadonlySet<string> };
  agents: readonly AgentId[];
  solo: boolean;
  repoIds: readonly string[];
  repoNames: ReadonlyMap<string, string>;
  onView: (view: View) => void;
  /** The Notes kind chip (`memory-kinds.tsx`), before the Filter menu. */
  notes?: React.ReactNode;
  /** "Not changed in 90 days", "Same as another": in the menu when they apply. */
  cleanup: readonly CleanupFilter[];
  /** The order; null hides it (the graph has none). */
  sort: Sort | null;
  onSort: (sort: Sort) => void;
  /** The read by, missing for and project lenses; a framed page's strip stands in for them. */
  lenses?: boolean;
  /** Notes: "No agent reads" as a chip of its own, not only in the menu. */
  unread?: boolean;
}): React.ReactElement {
  const count = (v: View): number =>
    rules.filter((i) => inView(i, v, facts)).length;
  // Agent and project counts come from the sidebar's own function.
  const counts = ruleCounts(rules, agents);
  const attention = count({ by: "attention" });
  // The same filter the rows use (`inView`), so the chip's number is the
  // number of rows it shows.
  const unreadCount = unread ? count({ by: "unread" }) : 0;
  // One lens per agent that misses something: "Missing for Codex 9".
  const missing = solo
    ? []
    : agents
        .map((id) => ({ id, n: count({ by: "missing", id }) }))
        .filter(
          ({ id, n }) => n > 0 || (view.by === "missing" && view.id === id),
        );
  // The filter in use is always in the menu, even when it has no rules
  // (a project from an old link), so the empty view shows what is filtered.
  const projects =
    view.by === "repo" && !repoIds.includes(view.id)
      ? [...repoIds, view.id]
      : repoIds;
  const all = (): void => onView({ by: "all" });

  const active: ActiveFilter[] = [];
  if (lenses) {
    const lens = lensChip(view, {
      attention,
      count,
      byAgent: counts.byAgent,
      byPlace: counts.byPlace,
      repoNames,
    });
    if (lens) active.push({ ...lens, key: "lens", clear: all });
  }
  for (const filter of cleanup) {
    if (!filter.on) continue;
    active.push({
      key: filter.label,
      label: filter.label,
      count: filter.count,
      clear: filter.toggle,
    });
  }
  if (sort && sort !== "file") {
    active.push({
      key: "sort",
      label: `${SORT_LABEL[sort]} first`,
      count: null,
      clear: () => onSort("file"),
    });
  }
  const shownCleanup = cleanup.filter((f) => f.count > 0 || f.on);

  return (
    <nav
      aria-label="Filters"
      className="flex min-w-0 flex-none items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {active.map((filter) => (
        <Button
          key={filter.key}
          variant="ghost"
          size="sm"
          aria-pressed
          title="Clear this filter"
          onClick={filter.clear}
          className={cn(chipClass(true), "pr-1.5")}
        >
          {filter.agent && <AgentLogo id={filter.agent} size={14} />}
          {filter.label}
          {filter.count !== null && " "}
          {filter.count !== null && (
            <span className="font-normal tabular-nums text-text-secondary">
              {filter.count}
            </span>
          )}
          <X aria-hidden className="size-3 opacity-60" />
        </Button>
      ))}
      {notes}
      {lenses && unread && view.by !== "unread" && unreadCount > 0 && (
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={false}
          onClick={() => onView({ by: "unread" })}
          className={cn(ghostFilterClass(false), KM_FOCUS)}
        >
          No agent reads{" "}
          <span className="font-normal tabular-nums">{unreadCount}</span>
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className={cn(ghostFilterClass(false), KM_FOCUS)}
          >
            <ListFilter aria-hidden className="!size-3.5 flex-none" />
            Filter
            <ChevronDown aria-hidden className="!size-3 flex-none opacity-70" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-h-[min(70vh,560px)] min-w-[240px] overflow-y-auto"
        >
          {lenses && (attention > 0 || view.by === "attention") && (
            <DropdownMenuCheckboxItem
              checked={view.by === "attention"}
              onSelect={() =>
                onView(
                  view.by === "attention" ? { by: "all" } : { by: "attention" },
                )
              }
              className="flex justify-between gap-4"
            >
              Has a problem
              <MenuCount n={attention} />
            </DropdownMenuCheckboxItem>
          )}
          {lenses && !solo && (
            <LensGroup
              label="Read by"
              view={view}
              onView={onView}
              options={agents.map((id) => ({
                view: { by: "agent", id },
                label: AGENTS[id].name,
                agent: id,
                count: counts.byAgent.get(id) ?? 0,
              }))}
            />
          )}
          {lenses && missing.length > 0 && (
            <LensGroup
              label="Missing for"
              view={view}
              onView={onView}
              options={missing.map(({ id, n }) => ({
                view: { by: "missing", id },
                // The item says the whole lens, as its chip does.
                label: `Missing for ${AGENTS[id].name}`,
                agent: id,
                count: n,
              }))}
            />
          )}
          {lenses && projects.length > 1 && (
            <LensGroup
              label="Project"
              view={view}
              onView={onView}
              options={projects.map((id) => ({
                view: { by: "repo", id },
                label: repoNames.get(id) ?? id,
                count: counts.byPlace.get(id) ?? 0,
              }))}
            />
          )}
          {shownCleanup.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className={MENU_LABEL}>
                Clean up
              </DropdownMenuLabel>
              {shownCleanup.map((filter) => (
                <DropdownMenuCheckboxItem
                  key={filter.label}
                  checked={filter.on}
                  onSelect={filter.toggle}
                  className="flex justify-between gap-4"
                >
                  {filter.label}
                  <MenuCount n={filter.count} />
                </DropdownMenuCheckboxItem>
              ))}
            </>
          )}
          {sort && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className={MENU_LABEL}>
                Order by when it last changed
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={sort}
                onValueChange={(next) =>
                  onSort(SORTS.find((s) => s === next) ?? "file")
                }
              >
                {SORTS.map((option) => (
                  <DropdownMenuRadioItem key={option} value={option}>
                    {option === "file"
                      ? "As written in the files"
                      : `${SORT_LABEL[option]} first`}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </>
          )}
          {active.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  for (const filter of active) filter.clear();
                }}
                className="text-text-tertiary"
              >
                Clear filters
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}

/** The lens in use, as its chip says it: "Missing for Codex 9". */
function lensChip(
  view: View,
  facts: {
    attention: number;
    count: (view: View) => number;
    byAgent: ReadonlyMap<AgentId, number>;
    byPlace: ReadonlyMap<string, number>;
    repoNames: ReadonlyMap<string, string>;
  },
): Omit<ActiveFilter, "key" | "clear"> | null {
  switch (view.by) {
    case "all":
      return null;
    case "attention":
      return { label: "Has a problem", count: facts.attention };
    case "unread":
      return { label: "No agent reads", count: facts.count(view) };
    case "agent":
      return {
        label: `Read by ${AGENTS[view.id].name}`,
        count: facts.byAgent.get(view.id) ?? 0,
        agent: view.id,
      };
    case "missing":
      return {
        label: `Missing for ${AGENTS[view.id].name}`,
        count: facts.count(view),
        agent: view.id,
      };
    case "repo":
      return {
        label: facts.repoNames.get(view.id) ?? view.id,
        count: facts.byPlace.get(view.id) ?? 0,
      };
  }
}

const MENU_LABEL = "text-xs font-normal text-text-tertiary";

function MenuCount({ n }: { n: number }): React.ReactElement {
  // The space keeps the item's name "Has a problem 3" for screen readers.
  return (
    <>
      {" "}
      <span className="tabular-nums text-text-tertiary">{n}</span>
    </>
  );
}

/** One lens's options in the Filter menu, under its label. */
function LensGroup({
  label,
  view,
  options,
  onView,
}: {
  label: string;
  view: View;
  /** `agent` puts that agent's logo before its name. */
  options: { view: View; label: string; count: number; agent?: AgentId }[];
  onView: (view: View) => void;
}): React.ReactElement {
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className={MENU_LABEL}>{label}</DropdownMenuLabel>
      {options.map((option) => {
        const on = sameView(option.view, view);
        return (
          <DropdownMenuCheckboxItem
            key={option.label}
            checked={on}
            onSelect={() => onView(on ? { by: "all" } : option.view)}
            className="flex justify-between gap-4"
          >
            <span className="flex min-w-0 items-center gap-2">
              {option.agent && <AgentLogo id={option.agent} size={16} />}
              <span className="truncate">{option.label}</span>
            </span>
            <MenuCount n={option.count} />
          </DropdownMenuCheckboxItem>
        );
      })}
    </>
  );
}

// ===== A row =====

interface RowHandlers {
  select: (item: KnowledgeItemView, event: React.MouseEvent) => void;
  pick: (item: KnowledgeItemView, range: boolean) => void;
  edit: (item: KnowledgeItemView) => void;
  share: (item: KnowledgeItemView) => void;
  remove: (item: KnowledgeItemView) => void;
}

const RuleRow = memo(function RuleRow({
  item,
  places,
  flag,
  problem,
  selected,
  picked,
  readers,
  everyone = false,
  badge = false,
  kindColumn = false,
  notes = false,
  compact = false,
  agents,
  flash,
  now,
  on,
  top,
  scope,
}: {
  item: KnowledgeItemView;
  /** How many places it is written. */
  places: number;
  flag: ItemFlag | null;
  /** What is wrong with it, in To fix's counts (`rule-problems.ts`). */
  problem: RuleProblem | null;
  selected: boolean;
  picked: boolean;
  /** Who reads it. */
  readers: AgentId[] | null;
  /** Every agent already has it (a Harbor copy counts). */
  everyone?: boolean;
  /** Say what it is (Instructions, Note, Skill, Harbor rule) as a badge. */
  badge?: boolean;
  /** Memory on All: the note's kind in quiet words, in its own column. */
  kindColumn?: boolean;
  /** Memory's table: Added and Changed are two columns. */
  notes?: boolean;
  /** The pane is open: no From column, one date. */
  compact?: boolean;
  agents: readonly AgentId[];
  /** A write just changed it: glow once. */
  flash: boolean;
  now: Date;
  on: RowHandlers;
  /** Where the virtual list draws it, in px from the list's top. */
  top: number;
  /** The id of the group it is in: `everywhere` or the project's. */
  scope: string;
}): React.ReactElement {
  // The row's actions live in the detail pane (the landing mock). Its one
  // badge is the worst problem, in To fix's order: ignored, disagrees,
  // written twice, out of date. "Only some agents get it" is not a badge:
  // the Who gets it column says it, in amber, once.
  const partial = problem?.kind === "share";
  const trouble =
    problem?.kind === "broken"
      ? problem.label
      : flag?.kind === "conflict"
        ? flag.label
        : partial
          ? null
          : (problem?.label ?? flag?.label ?? null);
  const where = places > 1 ? `${places} places` : placeName(item);
  const reading = everyone ? agents : (readers ?? []);
  const added = item.addedAt ?? item.writtenAt;
  return (
    <li
      data-rule={item.id}
      data-scope={scope}
      style={{ transform: `translateY(${top}px)` }}
      className={cn(
        // Placed by the virtual list; only the rows in view are drawn.
        ROW_GRID,
        columns(notes, compact, kindColumn),
        // The Threads row: 44px, 8px corners, no hairline; hover and the
        // open row light the same two steps.
        "group absolute left-0 right-0 top-0 h-11 rounded-lg text-2xs text-text-tertiary transition-colors duration-fast",
        selected
          ? "bg-accent text-text-primary"
          : picked
            ? "bg-accent/60"
            : "hover:bg-accent/60 active:bg-accent",
      )}
    >
      <AnimatePresence>
        {flash && (
          <motion.span
            aria-hidden
            initial={{ opacity: 0.55 }}
            animate={{ opacity: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: FLASH_MS / 1000, ease: "easeOut" }}
            className="pointer-events-none absolute inset-0 rounded-lg bg-accent"
          />
        )}
      </AnimatePresence>
      {/* The pick box has its own narrow column, the row's left gutter, so
          the row never shifts; always shown, so picking is found (F5). */}
      <Checkbox
        checked={picked}
        aria-label={`Pick "${item.text}"`}
        tabIndex={-1}
        // The pick is the row's own state; shift picks a range.
        onClick={(event) => {
          event.preventDefault();
          on.pick(item, event.shiftKey);
        }}
        className={cn(
          // Above the row's click area, so a click on the box picks.
          PICK_BOX,
          "absolute left-4 top-1/2 z-[1] -translate-y-1/2",
        )}
      />
      <span className="flex min-w-0 items-center gap-2">
        {/* No id on the row: it read as noise to a new person (blank-user
            test F10). The rule pane's head shows it, for the CLI. */}
        <button
          type="button"
          aria-current={selected ? "true" : undefined}
          title={ruleWords(item)}
          onClick={(event) => on.select(item, event)}
          className={cn(
            KM_FOCUS,
            // The rule is the row's ink, a step up from its file and date.
            // A Hebrew or Arabic rule keeps its own direction (its full stop
            // at its end), on the list's left edge.
            "min-w-0 truncate rounded-sm text-left text-xs leading-5 text-text-primary [unicode-bidi:plaintext] after:absolute after:inset-0 after:content-['']",
          )}
        >
          {ruleWords(item)}
        </button>
        {/* After the words, so every rule starts on the same left edge. */}
        {trouble && (
          // A problem needs the person's attention: an amber badge, as every
          // other status is a badge (decided 2026-12-09).
          <span
            data-problem-badge
            className="relative z-[1] flex-none whitespace-nowrap rounded-md bg-status-warning/15 px-1.5 text-xs font-medium leading-[18px] text-status-warning"
          >
            {trouble}
          </span>
        )}
        {/* A skill's From already says "Skill". */}
        {badge && kindOf(item.source.kind) !== "skills" && (
          <Badge
            variant="outline"
            className="relative z-[1] h-[18px] flex-none rounded-full border-[hsl(var(--edge))] px-2 py-0 text-xs font-normal leading-none text-text-tertiary"
          >
            {memoryKindWord(item) ?? RULE_KIND_ONE[kindOf(item.source.kind)]}
          </Badge>
        )}
      </span>
      {kindColumn && (
        <span className="truncate text-text-tertiary">
          {memoryKindWord(item) ?? RULE_KIND_ONE[kindOf(item.source.kind)]}
        </span>
      )}
      {!compact && (
        <span
          className="km-col-where truncate text-text-tertiary"
          title={where}
        >
          {where}
        </span>
      )}
      {/* Who gets it, as the agents' own marks: lit for the ones that get
          it, faint for the ones that don't. No colour: the tabs above answer
          "what does Codex get". */}
      <span className="km-col-who min-w-0 overflow-hidden">
        <AgentReachShort readers={reading} agents={agents} />
      </span>
      {!notes && (
        <span className="truncate text-right tabular-nums text-text-tertiary">
          {costWords(item.text)}
        </span>
      )}
      {!compact && !notes && (
        <span
          className="truncate text-right tabular-nums text-text-tertiary"
          title={ageLine(item, now) ?? undefined}
        >
          {added ? dateLabel(added, now) : ""}
        </span>
      )}
      {notes && (
        <span className="truncate text-right tabular-nums text-text-tertiary">
          {item.writtenAt ? shortAge(item.writtenAt, now) : ""}
        </span>
      )}
      {/* Managing a rule starts on its own row: edit it, give it to every
          agent, or delete it, without opening anything first. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Manage: ${ruleWords(item)}`}
            className="absolute right-2 top-1/2 z-[1] size-7 -translate-y-1/2 text-text-tertiary hover:text-text-primary data-[state=open]:bg-accent data-[state=open]:text-text-primary [&_svg]:size-4"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onSelect={() => on.edit(item)}>
            <Pencil />
            Edit
          </DropdownMenuItem>
          {!everyone && item.source.kind !== "skill" && (
            <DropdownMenuItem onSelect={() => on.share(item)}>
              <Share2 />
              Give to every agent
            </DropdownMenuItem>
          )}
          {item.source.kind !== "skill" && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => on.remove(item)}>
                <Trash2 />
                Delete
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
});

// ===== Words and states =====

const EMPTY_TYPE: Record<KnowledgeType, string> = {
  instructions: `No rules files on ${thisComputer()} yet: CLAUDE.md, AGENTS.md, GEMINI.md, Cursor rules or Copilot instructions.`,
  notes: "Your agents haven't saved any memories yet.",
  skills: `No skills on ${thisComputer()} yet.`,
  // What fills Learnings, and how, since nothing else here says it.
  learnings:
    // Not "in Review": Review has no row in the sidebar; new learnings
    // wait on To fix ("Harbor learned 2 things ... Review them").
    "Harbor saves what your agents learn in your sessions. New ones wait on To fix for you to keep. Or write one here, and every agent gets it with no file to edit.",
};

/** The empty list's title: what is missing, when it is a whole kind. */
function emptyTitle(view: View, type: KnowledgeType | null): string {
  return type === "learnings" && view.by === "all"
    ? "No learnings yet"
    : "Nothing to show";
}

function emptyLine(
  view: View,
  type: KnowledgeType | null,
  repoNames: ReadonlyMap<string, string>,
): string {
  if (type && view.by === "all") return EMPTY_TYPE[type];
  const where = type ? ` in ${typeLabel(type)}` : "";
  switch (view.by) {
    case "attention":
      return `Nothing${where} needs a look. Every rule is clear.`;
    case "unread":
      return `Every one${where} is read by an agent.`;
    case "missing":
      return `${AGENTS[view.id].name} reads every shared rule${where}.`;
    case "agent":
      return type
        ? `${viewName(view, repoNames)} doesn't read anything${where} yet.`
        : `${viewName(view, repoNames)} doesn't read any rules yet.`;
    case "repo":
      return type
        ? `Nothing${where} is written for ${viewName(view, repoNames)} yet.`
        : `No rules are written for ${viewName(view, repoNames)} yet.`;
    case "all":
      return "No rules yet.";
  }
}

/** The same rows, in the same order, as the same objects. */
function sameRows(
  a: readonly KnowledgeItemView[],
  b: readonly KnowledgeItemView[],
): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

function NothingRead({ onAdd }: { onAdd: () => void }): React.ReactElement {
  const bridge = harborBridge();
  const [reading, setReading] = useState(false);
  const read = async (): Promise<void> => {
    if (!bridge) return;
    setReading(true);
    try {
      await bridge.scanNow();
    } catch (error) {
      managerError(
        `Harbor couldn't read ${thisComputer()}`,
        `${error instanceof Error ? error.message : "The Harbor app did not answer"}. Try again in a moment.`,
      );
    } finally {
      setReading(false);
    }
  };
  return (
    <EmptyState
      icon={ScanSearch}
      title="Harbor hasn’t read your agents’ rules yet"
      description={`It reads the rules files, memories and skills on ${thisComputer()}. Nothing leaves ${yourComputer()}.`}
      action={
        <div className="flex items-center gap-2">
          {bridge ? (
            <Button
              variant="default"
              size="sm"
              aria-busy={reading || undefined}
              onClick={() => void read()}
            >
              Read {thisComputer()}
            </Button>
          ) : (
            <p className="self-center text-xs text-text-tertiary">
              Open the Harbor app to read {thisComputer()}.
            </p>
          )}
          <Button variant="ghost" size="sm" onClick={onAdd}>
            New {KM_ONE.instructions}
          </Button>
        </div>
      }
    />
  );
}

/** The screen's own shape while the first read is on the way. */
function Skeleton({ tabs }: { tabs: boolean }): React.ReactElement {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The tab row's height where the page has one (Rules files, Agent
          memory), so the list below lands where it will sit. */}
      {tabs && (
        <div aria-hidden className="h-11 flex-none border-b border-border" />
      )}
      <ListSkeleton what="what your agents know" cols={COLS} />
    </div>
  );
}

/** What the Graph opens from the address. */
export interface GraphPick {
  /** `?pair=`: two places' shared rules, when the scene still has them. */
  band: string | null;
  /** `?project=`: one project shown alone (an old Graph link's project). */
  isolated: string | null;
}

/** The Graph's pane and project from the address; what no longer exists opens nothing. */
export function graphPickFrom(
  params: URLSearchParams,
  scene: CopiesScene | null,
  graph: RuleGraph | null,
): GraphPick {
  const pair = params.get("pair");
  const project = params.get("project");
  return {
    band:
      pair &&
      scene &&
      [...scene.bands, ...scene.quiet].some((b) => b.id === pair)
        ? pair
        : null,
    isolated:
      project && graph?.groups.some((g) => g.id === project) ? project : null,
  };
}
