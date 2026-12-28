/**
 * `/tools`: what an agent loads before you type a word, how big each part
 * is, and what Harbor itself adds (plan, section 4).
 *
 * Built from the shared frame (`page-frame.tsx`), top to bottom: the agent
 * and the project in the toolbar, one line that is the answer (with the cut,
 * when the server offers one), the meter, then one list of the parts.
 *
 * A part that was not measured (tool lists, for now) says so and stays out
 * of the total: "not measured" is never drawn as zero.
 */
import { useState } from "react";

import { motion, useReducedMotion } from "framer-motion";
import { Check, ChevronDown } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import {
  CancelledError,
  DecisionError,
  useApplyDecision,
  useCost,
  useFindings,
  useKnowledgeItems,
} from "@/components/km/api";
import {
  harborBridge,
  OPEN_IN_APP,
  OPEN_IN_APP_HINT,
} from "@/components/km/bridge";
import { CleanupList } from "@/components/km/cleanup-list";
import { ghostFilterClass, QUIET_BUTTON } from "@/components/km/filter-bar";
import { ListError } from "@/components/km/list-error";
import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import {
  AGENTS,
  busiestRepo,
  isSolo,
  optionWritesFiles,
  pageCount,
  pagesFor,
  partLabel,
  reposOf,
  shortPath,
  wordsFor,
} from "@/components/km/model";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_TITLE,
  ListGroupHead,
  ListHead,
  PAGE_EDGE,
  PAGE_GUTTER,
  PageNote,
  PageScroll,
  PageToolbar,
} from "@/components/km/page-frame";
import {
  LIST_ROW_FOCUS,
  usePageListKeys,
} from "@/components/km/page-list-keys";
import { Details, Loading, PageBar } from "@/components/km/parts";
import { KM_PATHS } from "@/components/km/paths";
import { KM_NAMES } from "@/components/km/paths";
import {
  PROJECT_PARAM,
  usePickedProject,
} from "@/components/km/picked-project";
import {
  DECISION_TOAST_SPOT,
  statusOf,
  undoLastDecision,
  useDecisions,
} from "@/components/km/session-store";
import { useFoundAgents } from "@/components/km/summary";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toastApiError, toastError } from "@/lib/api/error-toast";
import type {
  AgentId,
  CostPartView,
  CostResponse,
  Finding,
  FindingOption,
} from "@/lib/api/knowledge-contract";
import { shortcut, thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.cost} | Harbor` }];
}

/** A part's kind, as the Kind column names it. */
type PartKind = "Rules file" | "Agent memory" | "Tools" | "Skills";

/**
 * One calm colour per kind (app.css `--kind-*`), the same in the bar, its
 * legend and each row's square, so a stripe says what it is at a glance.
 */
const KIND_SHADE: Record<PartKind, string> = {
  "Rules file": "bg-kind-rules",
  "Agent memory": "bg-kind-memory",
  Tools: "bg-kind-tools",
  Skills: "bg-kind-skills",
};

/** The legend's words for each kind, in the bar's usual order. */
const KIND_LEGEND: readonly [PartKind, string][] = [
  ["Rules file", "Rules files"],
  ["Agent memory", "Memory"],
  ["Tools", "Tools"],
  ["Skills", "Skills"],
];

/** The list's columns: what it loads, its kind, its size. */
const PART_COLS = "grid-cols-[minmax(0,1fr)_110px_130px_72px]";
/** The columns the parts sort by. The bar above keeps the page's order: it is one picture. */
const PART_SORTS = ["part", "kind", "size"] as const;

export default function CostRoute(): React.ReactElement {
  usePageListKeys({ opens: false });
  const items = useKnowledgeItems();
  const { agents } = useFoundAgents();
  const solo = isSolo(agents);
  const [picked, setPicked] = useState<AgentId | null>(null);
  const agent = solo ? (agents[0] ?? null) : (picked ?? agents[0] ?? null);
  // The sidebar's picked project (`?project=`) first, so the page shows
  // what the picker says; then an old link's `?repo=`; with neither (All
  // projects), the project with the most rules, named in the menu below.
  const [params, setParams] = useSearchParams();
  const repos = items.data ? reposOf(items.data) : [];
  const repo =
    params.get(PROJECT_PARAM) ??
    params.get("repo") ??
    busiestRepo(items.data ?? []);
  const cost = useCost(agent, repo, Boolean(items.data));
  const findings = useFindings();

  const pickRepo = (id: string): void => {
    // The page's menu moves the picker too, so the two never disagree.
    usePickedProject.getState().pick(id);
    const next = new URLSearchParams(params);
    next.delete("repo");
    next.set(PROJECT_PARAM, id);
    setParams(next, { replace: true });
  };

  const agentTabs =
    !solo && agents.length > 1 ? (
      <AgentTabs
        label="Agent"
        options={agents.map((id) => ({
          key: id,
          label: AGENTS[id].name,
          agent: id,
        }))}
        active={agent ?? agents[0]}
        onSelect={(key) => setPicked(agents.find((id) => id === key) ?? null)}
      />
    ) : null;
  const projectMenu =
    repos.length > 1 && repo ? (
      <ProjectMenu repos={repos} active={repo} onSelect={pickRepo} />
    ) : null;
  // The page's toolbar: whose load, and in which project.
  const actions =
    agentTabs || projectMenu ? (
      <PageToolbar>
        {agentTabs}
        {projectMenu}
      </PageToolbar>
    ) : null;

  if (items.isError) {
    return (
      <>
        <PageBar title={KM_NAMES.cost} />
        <div className="pt-4">
          <ListError
            what="what your agents know"
            onRetry={() => void items.refetch()}
          />
        </div>
      </>
    );
  }
  if (cost.isError) {
    return (
      <>
        <PageBar title={KM_NAMES.cost} />
        {actions}
        <div className="pt-4">
          <ListError
            what="what your agents read before every message"
            hint="Harbor counts this for each project it has looked at. Open the Harbor app so it can look, then try again."
            onRetry={() => void cost.refetch()}
            retrying={cost.isFetching}
          />
        </div>
      </>
    );
  }
  if (!cost.data || !items.data) {
    return (
      <>
        <PageBar title={KM_NAMES.cost} />
        {actions}
        <Loading
          what="what your agents read before every message"
          cols={PART_COLS}
        />
      </>
    );
  }
  return (
    <>
      <PageBar title={KM_NAMES.cost} />
      {actions}
      <CostScreen
        key={`${cost.data.agent}:${cost.data.repoId}`}
        cost={cost.data}
        findings={findings.data ?? []}
        repoIds={reposOf(items.data)}
      />
    </>
  );
}

/**
 * The cost card's way to cut: its suggested option, when that option changes
 * something. Until the server offers one ("Keep it as it is" changes
 * nothing), the screen shows the before and after without a button.
 */
function cutOf(
  findings: readonly Finding[],
  cost: CostResponse,
): { finding: Finding; option: FindingOption } | null {
  // Only a cut to a file this agent reads: Codex is not offered CLAUDE.md.
  const reads = new Set(cost.parts.flatMap((p) => (p.path ? [p.path] : [])));
  for (const finding of findings) {
    if (finding.kind !== "cost" || finding.repoId !== cost.repoId) continue;
    const option = finding.options.find(
      (o) => o.suggested && o.changes.some((c) => c.type !== "none"),
    );
    const touchesMine = option?.changes.some(
      (c) => c.type === "file-edit" && reads.has(c.path),
    );
    if (option && touchesMine) return { finding, option };
  }
  return null;
}

/** "under 1 page", "1 page", "8 pages": a size as the answer line says it. */
function pagesWord(tokens: number): string {
  if (tokens < 600) return "under 1 page";
  const pages = pageCount(tokens);
  return pages === 1 ? "1 page" : `${pages} pages`;
}

/** "about 8 pages", but never "about under 1 page". */
function aboutPages(tokens: number): string {
  return tokens < 600 ? pagesWord(tokens) : `about ${pagesWord(tokens)}`;
}

/** A part's kind, in the words the sidebar uses: a rules file, notes, tools, skills. */
function partKind(part: Pick<CostPartView, "label">): PartKind {
  if (part.label === "Skills list") return "Skills";
  if (/ memory$/.test(part.label)) return "Agent memory";
  if (part.label === "MCP tool lists" || / tools$/.test(part.label))
    return "Tools";
  return "Rules file";
}

/** The list where a part is edited: its rules, its notes or its skills. */
function managePath(part: CostPartView, agent: AgentId): string | null {
  const kind = partKind(part);
  if (kind === "Skills") return `${KM_PATHS.knowledge}?type=skills`;
  if (kind === "Agent memory") return `${KM_PATHS.knowledge}?type=notes`;
  if (kind === "Rules file") return `${KM_PATHS.knowledge}?agent=${agent}`;
  return null;
}

function CostScreen({
  cost,
  findings,
  repoIds,
}: {
  cost: CostResponse;
  findings: Finding[];
  repoIds: string[];
}): React.ReactElement {
  const reduced = useReducedMotion();
  const { sort, onSort } = useListSort(PART_SORTS);
  const done = useDecisions((s) => s.done);
  const markDone = useDecisions((s) => s.markDone);
  const apply = useApplyDecision();
  const measured = cost.parts.filter(
    (p): p is typeof p & { tokens: number } => p.measured && p.tokens !== null,
  );
  const total = measured.reduce((sum, p) => sum + p.tokens, 0);
  const name = AGENTS[cost.agent].name;
  const { harbor } = cost;
  const cut = cutOf(findings, cost);
  // The bar shrinks only for a cut made here: a card decided another way in
  // Needs you ("Leave it as it is") leaves the pages as they are.
  const [cutDone, setCutDone] = useState(false);
  // The part under the pointer, in the bar or the list: both light it up.
  const [hovered, setHovered] = useState<string | null>(null);
  // The server's before and after. A cut made here keeps the numbers it was
  // made with, so the title does not jump when the server counts again.
  const [madeWith, setMadeWith] = useState<CostResponse["cut"] | null>(null);
  const { before, after } = madeWith ?? cost.cut;
  // Only a real saving earns an arrow; otherwise the title is the plain fact.
  const saves = after < before && pagesWord(after) !== pagesWord(before);
  const decidedElsewhere =
    cut !== null && !cutDone && statusOf(cut.finding, done) === "done";
  const needsApp = cut
    ? optionWritesFiles(cut.option) && !harborBridge()
    : false;
  // The bar shrinks to what is left once the cut is made.
  const share =
    cutDone && before > 0 ? Math.max(0.04, Math.min(1, after / before)) : 1;

  const runCut = (): void => {
    if (!cut || cutDone || apply.isPending) return;
    if (needsApp) {
      toastError(OPEN_IN_APP, OPEN_IN_APP_HINT);
      return;
    }
    apply.mutate(
      { finding: cut.finding, option: cut.option },
      {
        onSuccess: (outcome) => {
          setMadeWith(cost.cut);
          setCutDone(true);
          markDone({
            findingId: cut.finding.id,
            historyId: outcome.historyId,
            label: cut.option.label,
            wroteFiles: outcome.wroteFiles,
          });
          toast.success("Done", {
            ...DECISION_TOAST_SPOT,
            description: `You chose: ${cut.option.label}`,
            action: {
              label: `Undo ${shortcut("Z")}`,
              onClick: () => void undoLastDecision(),
            },
          });
        },
        onError: (error) => {
          // Cancel in the diff dialog is the person's choice: no error toast.
          if (error instanceof CancelledError) return;
          if (error instanceof DecisionError) {
            toastError("It was not cut", error.message);
            return;
          }
          toastApiError("It was not cut", error, "km cost cut");
        },
      },
    );
  };

  return (
    <>
      <PageNote data-testid="cost-note" className="flex items-center gap-3">
        {cutDone ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-text-primary">
            <Check
              aria-hidden
              className="size-4 flex-none text-status-success"
            />
            <span>
              Cut. {name} now reads {pagesWord(after)} before every message.
            </span>
          </span>
        ) : (
          <span className="min-w-0 flex-1">
            {before > 0
              ? `${name} reads ${aboutPages(before)} before every message in ${cost.repoId}`
              : `${name} reads nothing Harbor can count before every message in ${cost.repoId}`}
            {saves ? (
              <>
                . After the cut:{" "}
                <span className="font-medium tabular-nums text-text-primary">
                  {pagesWord(after)}
                </span>
                .
              </>
            ) : before > 0 ? (
              ", even the parts that have nothing to do with what you asked."
            ) : (
              "."
            )}
          </span>
        )}
        {cut && !decidedElsewhere && !cutDone && (
          <Button
            variant="outline"
            size="sm"
            className={cn(QUIET_BUTTON, "flex-none")}
            onClick={runCut}
            aria-busy={apply.isPending || undefined}
            // What the cut leaves and where, before the app shows the change.
            title={needsApp ? OPEN_IN_APP_HINT : cut.option.detail}
          >
            {needsApp ? OPEN_IN_APP : cut.option.label}
          </Button>
        )}
      </PageNote>

      {/* The page's one picture: each part's share of what is read, coloured
          by kind, each stripe named on hover. */}
      <TooltipProvider delayDuration={0}>
        <div className={cn(PAGE_EDGE, "flex-none pt-3")}>
          <div
            className="h-2 overflow-hidden rounded-full bg-muted"
            role="img"
            aria-label={
              cutDone
                ? `Now ${pagesWord(after)}, down from ${pagesWord(before)}`
                : measured
                    .map((p) => `${partLabel(p.label)}, ${pagesFor(p.tokens)}`)
                    .join("; ")
            }
          >
            <motion.div
              initial={false}
              animate={{ scaleX: share }}
              transition={
                reduced
                  ? { duration: 0 }
                  : { duration: 0.7, ease: [0.2, 0.8, 0.2, 1] }
              }
              className="flex h-full origin-left gap-0.5"
            >
              {measured.map((part) => (
                <Tooltip key={part.label}>
                  <TooltipTrigger asChild>
                    <span
                      data-part={part.label}
                      onPointerEnter={() => setHovered(part.label)}
                      onPointerLeave={() => setHovered(null)}
                      className={cn(
                        "block h-full transition-[background-color,opacity] duration-300",
                        cutDone
                          ? "bg-status-success"
                          : KIND_SHADE[partKind(part)],
                        hovered !== null &&
                          hovered !== part.label &&
                          "opacity-40",
                      )}
                      style={{
                        width: `${total ? (part.tokens / total) * 100 : 0}%`,
                      }}
                    />
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {partLabel(part.label)} · {partKind(part)} ·{" "}
                    {pagesFor(part.tokens)}
                  </TooltipContent>
                </Tooltip>
              ))}
            </motion.div>
          </div>
          {!cutDone && <KindLegend parts={measured} />}
        </div>
      </TooltipProvider>

      <PageScroll>
        <ListHead cols={PART_COLS} sortable>
          <SortHead
            label="What it loads"
            col="part"
            sort={sort}
            onSort={onSort}
          />
          <SortHead label="Kind" col="kind" sort={sort} onSort={onSort} />
          <SortHead
            label="Size"
            col="size"
            sort={sort}
            onSort={onSort}
            first="desc"
            align="end"
          />
          <span />
        </ListHead>

        {/* Plugins are Claude Code's: their skills are in its list only. */}
        {cost.agent === "claude" && <CleanupList findings={findings} />}

        <section aria-label={`What ${name} reads today`}>
          <ListGroupHead
            label={`What ${name} reads today`}
            count={cost.parts.length}
          />
          <ul>
            {sortRows(cost.parts, sort, {
              part: (p) => partLabel(p.label),
              kind: (p) => partKind(p),
              size: (p) => (p.measured ? p.tokens : null),
            }).map((part) => {
              const inBar = measured.some((p) => p.label === part.label);
              return (
                <PartRow
                  key={part.label}
                  shade={inBar ? KIND_SHADE[partKind(part)] : "bg-muted"}
                  lit={hovered === part.label}
                  onHover={(on) => setHovered(on ? part.label : null)}
                  label={partLabel(part.label)}
                  hint={part.path ? shortPath(part.path, repoIds) : undefined}
                  kind={partKind(part)}
                  manage={managePath(part, cost.agent)}
                  size={
                    part.measured && part.tokens !== null
                      ? pagesFor(part.tokens)
                      : "Not counted yet"
                  }
                />
              );
            })}
          </ul>
        </section>

        {/* Harbor's own part: not read every time, so it is not in the count. */}
        {harbor.prompts > 0 && (
          <section aria-label="What Harbor adds">
            <ListGroupHead label="What Harbor adds" />
            <ul>
              <PartRow
                shade="bg-muted"
                label="Your learnings"
                detail={`Only the ones that fit go along. On ${harbor.promptsWithNone} of your last ${harbor.prompts} messages, none did.`}
                kind="Learnings"
                manage={`${KM_PATHS.knowledge}?type=learnings`}
                size="Varies by message"
              />
            </ul>
          </section>
        )}

        <Details
          label="How Harbor counts this"
          className={cn(PAGE_GUTTER, "pt-4")}
        >
          <div className="grid max-w-[880px] gap-3 text-xs leading-relaxed text-text-secondary">
            <p>
              A page is about 750 words. Counted on {thisComputer()} by{" "}
              <span className="font-mono">harbor context</span>. A part Harbor
              cannot count yet stays out of the total.
            </p>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-1">
              {cost.parts.map((part) => (
                <div key={part.label} className="contents">
                  <dt className="truncate font-mono text-2xs">
                    {part.path
                      ? shortPath(part.path, repoIds)
                      : partLabel(part.label)}
                  </dt>
                  <dd className="text-right tabular-nums text-text-tertiary">
                    {part.tokens === null
                      ? "not counted yet"
                      : `about ${wordsFor(part.tokens)} words`}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </Details>
      </PageScroll>
    </>
  );
}

/** The bar's key: each kind present, in its colour, with its share in pages. */
function KindLegend({
  parts,
}: {
  parts: readonly (Pick<CostPartView, "label"> & { tokens: number })[];
}): React.ReactElement | null {
  const kinds = KIND_LEGEND.map(([kind, words]) => ({
    kind,
    words,
    tokens: parts
      .filter((p) => partKind(p) === kind)
      .reduce((sum, p) => sum + p.tokens, 0),
  })).filter((k) => k.tokens > 0);
  if (kinds.length === 0) return null;
  return (
    <ul
      aria-label="What the colours mean"
      className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-tertiary"
    >
      {kinds.map((k) => (
        <li key={k.kind} className="flex items-center gap-1.5">
          <i
            aria-hidden
            className={cn("block size-2 rounded-[2px]", KIND_SHADE[k.kind])}
          />
          {k.words}
          <span className="tabular-nums">{pagesFor(k.tokens)}</span>
        </li>
      ))}
    </ul>
  );
}

/** One part of what is loaded: its shade in the meter, its name, kind and size. */
function PartRow({
  shade,
  lit = false,
  onHover,
  label,
  hint,
  detail,
  kind,
  manage,
  size,
}: {
  /** Where this part is managed: its own list, filtered. Null when nowhere. */
  manage: string | null;
  /** The part's colour in the meter; the quiet grey when it is not in it. */
  shade: string;
  /** Its stripe in the bar is under the pointer. */
  lit?: boolean;
  /** The pointer came onto the row (true) or left it (false). */
  onHover?: (on: boolean) => void;
  label: string;
  /** Where the part lives, shown on hover. */
  hint?: string;
  /** A quiet sentence after the name. */
  detail?: string;
  kind: string;
  size: string;
}): React.ReactElement {
  return (
    // No pane to open: J and K move focus row to row, and Tab reaches Manage.
    <li
      data-list-row=""
      tabIndex={-1}
      className={cn(
        LIST_GRID,
        PART_COLS,
        LIST_ROW,
        LIST_ROW_FOCUS,
        lit && "bg-accent/60",
      )}
      onPointerEnter={onHover ? () => onHover(true) : undefined}
      onPointerLeave={onHover ? () => onHover(false) : undefined}
    >
      <span className="flex min-w-0 items-center gap-3">
        <i
          aria-hidden
          className={cn("block size-2.5 flex-none rounded-sm", shade)}
        />
        <span className={cn(LIST_ROW_TITLE, "shrink")} title={hint}>
          {label}
        </span>
        {detail && (
          <span
            className="min-w-0 flex-1 truncate text-text-tertiary"
            title={detail}
          >
            {detail}
          </span>
        )}
      </span>
      <span className="truncate text-text-tertiary">{kind}</span>
      <span className="truncate text-right tabular-nums text-text-tertiary">
        {size}
      </span>
      {/* From what is loaded, straight to where it is edited or removed. */}
      <span className="flex justify-end">
        {manage && (
          <Button
            asChild
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
          >
            <Link to={manage} aria-label={`Manage ${label}`}>
              Manage
            </Link>
          </Button>
        )}
      </span>
    </li>
  );
}

/**
 * The project picker: a quiet secondary button with the project's name, and
 * a menu of every project, named as the sidebar names them.
 */
function ProjectMenu({
  repos,
  active,
  onSelect,
}: {
  repos: readonly string[];
  active: string;
  onSelect: (id: string) => void;
}): React.ReactElement {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Project: ${active}`}
          className={cn(ghostFilterClass(false), "max-w-[220px]")}
        >
          <span className="truncate">{active}</span>
          <ChevronDown aria-hidden className="!size-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-[360px] min-w-[200px]"
      >
        <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
          Project
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={active} onValueChange={onSelect}>
          {repos.map((id) => (
            <DropdownMenuRadioItem key={id} value={id}>
              <span className="truncate">{id}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface PillOption {
  key: string;
  label: string;
  /** Puts that agent's logo before the label. */
  agent?: AgentId;
}

/**
 * The agent chips, with the look of the Rules page's (`rule-reach-cards`):
 * 32px, the agent's logo and name, the chosen one lit with a hairline edge.
 * shadcn Tabs underneath, so the arrow keys move between agents.
 */
function AgentTabs({
  label,
  options,
  active,
  onSelect,
}: {
  label: string;
  options: PillOption[];
  active: string | undefined;
  onSelect: (key: string) => void;
}): React.ReactElement {
  return (
    <Tabs value={active} onValueChange={onSelect} className="min-w-0">
      <TabsList
        aria-label={label}
        className="h-auto gap-1 rounded-none bg-transparent p-0"
      >
        {options.map((option) => (
          <TabsTrigger
            key={option.key}
            value={option.key}
            // The Threads list's filter look: 28px, 13px, raised grey when on.
            className="h-7 gap-1.5 rounded-lg px-2 py-0 text-xs font-medium text-text-tertiary shadow-none transition-colors duration-fast hover:bg-accent hover:text-text-secondary data-[state=active]:bg-neutral-200 data-[state=active]:text-text-primary data-[state=active]:shadow-none"
          >
            {option.agent && <AgentLogo id={option.agent} size={14} />}
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
