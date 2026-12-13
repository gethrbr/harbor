/**
 * The Blocked commands page's list: the search and the Category filter over
 * it, then every ready-made command and every one your own work asks for, as
 * rows in the app's one list look. A row opens the command in the pane beside
 * the list, and Add lives there: down forty rows an Add on each was forty
 * buttons (decided 2026-12-07).
 *
 * "Suggested for you" is the suggestions, nothing more: a row is for you when
 * your agents kept running it though a rule says not to, when a rule, a deny
 * list or a script asks for it, or when a project uses its tool.
 * The rest is every entry, so you can add `terraform apply` before a scan
 * has seen a `.tf` file. A row never moves when it is added: it says "On, in
 * Block" in place and keeps its group for the visit.
 *
 * The page puts what is on now above these groups (`lead`) and the tool
 * servers under them (`tail`), so the whole page is one list.
 */
import { useCallback, useMemo, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Plus, Search, X } from "lucide-react";
import { toast } from "sonner";

import { kmKeys, useApplyDecision } from "@/components/km/api";
import { SKELETON_BAR } from "@/components/km/list-skeleton";
import {
  type ListSort,
  type ListSortControl,
  SortHead,
  sortRows,
  useListSort,
} from "@/components/km/list-sort";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  ListGroupHead,
  ListHead,
  PAGE_GUTTER,
  SEARCH_FIELD,
  PageScroll,
  PageToolbar,
} from "@/components/km/page-frame";
import {
  PANE_ACTION,
  PaneBody,
  PaneFooter,
  PaneSection,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import { SidePane, SidePaneLayout } from "@/components/km/side-pane";
import { FilterPill } from "@/components/shared/filter-pill";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { toastApiError } from "@/lib/api/error-toast";
import {
  type Guardrail,
  type GuardrailMode,
  type GuardrailSuggestion,
  LIBRARY_SHELVES,
  type LibraryEntry,
  type LibraryShelf,
  isCommandMatcher,
  useAddGuardrail,
  useGuardrailLibrary,
} from "@/lib/api/guardrails";
import { KM_ONE, upperFirst } from "@/lib/constants/km-names";
import {
  ASKED_FOR_BY_OWN,
  GUARDRAIL_PICKUP,
  OWN_RULE,
  OWN_WORK_SHELF,
} from "@/lib/edition-copy";
import { cn } from "@/lib/utils";

import { coverOf as findCover, guardrailCommand } from "./covers";
import {
  COMMAND_COLS,
  REASON_CELL,
  RemedyCommand,
  ROW_OPENER,
  ROW_TALL,
  WHERE_CELL,
  WithCode,
} from "./detail-pane";
import { type RanAgainstRule, commandKey, ranLabel } from "./ran-against-rules";
import { StatusText } from "./status";
import { StoppedAgents, useStoppedAgents } from "./stopped-agents";
import {
  DismissDialog,
  DraftingNote,
  type SuggestionFeed,
} from "./suggested-guardrails";
import { catalogToolLabels, toolLabel, whyLines } from "./suggestion-sources";
import { ToolMark, type ToolMarkKey } from "./tool-marks";
import { useUrlFilter, useUrlQuery } from "../_kb/url-filter";

export const SHELF_LABEL: Record<LibraryShelf, string> = {
  git: "Git",
  github: "GitHub",
  databases: "Databases",
  docker: "Docker",
  cloud: "Cloud and releases",
  files: "Files",
  mcp: "Tool servers",
};

type Filter = "all" | "for-you" | LibraryShelf;

/** `?category=` → a category the menu can offer, or every category. */
export function parseLibraryFilter(raw: string | null | undefined): Filter {
  if (raw === "for-you") return raw;
  return LIBRARY_SHELVES.find((shelf) => shelf === raw) ?? "all";
}

const FOR_YOU_LABEL = "Suggested for you";

/**
 * Which commands the list shows: the ones on now, the ones suggested and
 * still off, or every one. `?show=`; with none it opens on what is on, or on
 * the suggestions while nothing is on yet.
 */
export type ShowFilter = "on" | "suggested" | "all";

/** `?show=` → a filter, or null for the page's default. */
export function parseShow(raw: string | null | undefined): ShowFilter | null {
  return raw === "on" || raw === "suggested" || raw === "all" ? raw : null;
}

/** One segment of the On / Suggested / All control. */
function ShowSegment({
  value,
  label,
  count,
  current,
  onPick,
}: {
  value: ShowFilter;
  label: string;
  count: number | null;
  current: ShowFilter;
  onPick: (next: ShowFilter) => void;
}): React.ReactElement {
  const on = value === current;
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onPick(value)}
      className={cn(
        "inline-flex h-6 items-center gap-1.5 rounded px-2 text-xs transition-colors duration-fast",
        on
          ? "bg-accent font-medium text-text-primary"
          : "text-text-tertiary hover:text-text-primary",
      )}
    >
      {label}
      {count !== null ? (
        <span className="tabular-nums text-text-tertiary">
          {count.toLocaleString("en-US")}
        </span>
      ) : null}
    </button>
  );
}

/** One command: a library entry, a suggestion, or both. */
export interface LibraryCard {
  readonly key: string;
  readonly command: string;
  /** What the agent is told when it is stopped. */
  readonly why: string;
  /** Null for a command only the workspace's own work names. */
  readonly shelf: LibraryShelf | null;
  readonly entry: LibraryEntry | null;
  readonly suggestion: GuardrailSuggestion | null;
  /** Set when your agents kept running it though a rule says not to. */
  readonly ran: RanAgainstRule | null;
}

/**
 * What your agents ran against a rule first, most-run first, then the
 * workspace's commands in the order the server ranks them, then every
 * library entry. A command that is in more than one is one card.
 */
export function buildCards(
  entries: readonly LibraryEntry[],
  suggestions: readonly GuardrailSuggestion[],
  ran: readonly RanAgainstRule[] = [],
): LibraryCard[] {
  const suggested = new Map(suggestions.map((s) => [s.key, s]));
  const own = suggestions
    .filter((s) => s.catalogId === null)
    .map((s) => ({
      key: s.key,
      command: s.command,
      why: s.title,
      shelf: null,
      entry: null,
      suggestion: s,
      ran: null,
    }));
  const library = entries.map((entry) => ({
    key: entry.id,
    command: entry.command,
    why: entry.why,
    shelf: entry.shelf,
    entry,
    suggestion: suggested.get(entry.id) ?? null,
    ran: null,
  }));
  const cards: LibraryCard[] = [...own, ...library];
  const byCommand = new Map(
    cards.map((card) => [commandKey(card.command), card]),
  );
  const ranOnly: LibraryCard[] = [];
  const ranFirst: LibraryCard[] = [];
  for (const run of ran) {
    const same = byCommand.get(commandKey(run.command));
    if (same) {
      // Already a command Harbor knows: it keeps its own Add and wording,
      // and says how often your agents ran it.
      const merged = { ...same, ran: run };
      cards[cards.indexOf(same)] = merged;
      ranFirst.push(merged);
      continue;
    }
    ranOnly.push({
      key: `ran:${run.finding.id}`,
      command: run.command,
      // The rule's Markdown ticks are for the agent; the row reads plain.
      why: run.message.replace(/`/g, ""),
      shelf: null,
      entry: null,
      suggestion: null,
      ran: run,
    });
  }
  const first = new Set(ranFirst);
  return [
    ...[...ranOnly, ...ranFirst].sort(
      (a, b) => (b.ran?.times ?? 0) - (a.ran?.times ?? 0),
    ),
    ...cards.filter((card) => !first.has(card)),
  ];
}

/**
 * Where a command applies, in the few words the Where column has room for.
 * The same facts the detail sheet's subtitle words as a sentence.
 */
function whereOf(card: LibraryCard): string {
  if (card.ran) return ranLabel(card.ran.times);
  if (card.shelf === null) return OWN_WORK_SHELF;
  const tools = card.entry?.tools ?? [];
  return tools.length > 0 ? tools.map(toolLabel).join(", ") : "Any git project";
}

/**
 * Why a row is suggested, on hover over its Where. Null for a row nobody
 * asked for, whose Where already says everything.
 */
function forYouReason(card: LibraryCard): string | null {
  if (card.ran) return `${ranLabel(card.ran.times)}, though a rule says not to`;
  const own = card.suggestion?.sources.find((s) => s.kind !== "catalog");
  if (own?.kind === "rule") return `${OWN_RULE} asks for it`;
  if (own?.kind === "deny") return "Your Claude settings deny it";
  if (own?.kind === "script") return "A project script runs it";
  if (!card.suggestion) return null;
  const tools = catalogToolLabels(card.suggestion);
  return tools.length > 0
    ? `Your projects use ${tools.join(", ")}`
    : "For any git project";
}

const TOOL_MARK: Readonly<Record<string, ToolMarkKey>> = {
  compose: "docker",
  docker: "docker",
  kubernetes: "kubernetes",
  terraform: "terraform",
  aws: "aws",
  postgres: "postgres",
  "npm-package": "npm",
  dotenv: "dotenv",
  github: "github",
  "github-workflows": "github",
  "git-hooks": "git",
};

/** For a command only the workspace's work names, by the program it runs. */
const PROGRAM_MARK: Readonly<Record<string, ToolMarkKey>> = {
  git: "git",
  xargs: "git",
  gh: "github",
  docker: "docker",
  kubectl: "kubernetes",
  terraform: "terraform",
  aws: "aws",
  npm: "npm",
  psql: "postgres",
  pg_restore: "postgres",
  pg_dump: "postgres",
};

const SHELF_MARK: Readonly<Record<LibraryShelf, ToolMarkKey>> = {
  git: "git",
  github: "github",
  databases: "postgres",
  docker: "docker",
  cloud: "shell",
  files: "shell",
  mcp: "shell",
};

/** Whose mark a card wears: the tool it is about, else its program, else its shelf. */
export function markOf(card: LibraryCard): ToolMarkKey {
  for (const tool of card.entry?.tools ?? []) {
    const mark = TOOL_MARK[tool];
    if (mark) return mark;
  }
  const matcher = card.suggestion?.matcher;
  if (matcher && isCommandMatcher(matcher)) {
    const mark = PROGRAM_MARK[matcher.program];
    if (mark) return mark;
  }
  return card.shelf ? SHELF_MARK[card.shelf] : "shell";
}

/** The mark on its own small tile, at the start of the pane's head row. */
function MarkTile({ tool }: { tool: ToolMarkKey }) {
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-background text-text-secondary">
      <ToolMark tool={tool} />
    </span>
  );
}

function matches(card: LibraryCard, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return (
    card.command.toLowerCase().includes(needle) ||
    card.why.toLowerCase().includes(needle)
  );
}

/** The rung's name, for the pane's status chip. */
const MODE_WORD: Record<GuardrailMode, string> = {
  OBSERVE: "Observe",
  HOLD: "Hold",
  BLOCK: "Block",
};

/**
 * "On, in Block"; or, when a guardrail made another way already refuses the
 * command, "On, as git push --force -f", so nobody adds the same rule twice.
 */
function statusWords(mode: GuardrailMode, as: string | null): string {
  return as
    ? `On, as ${as} in ${MODE_WORD[mode]}`
    : `On, in ${MODE_WORD[mode]}`;
}

/** A row that opens a pane: the frame's row on the page's columns. */
const ROW = cn(LIST_ROW, LIST_GRID, COMMAND_COLS, ROW_TALL, "cursor-pointer");

/** A row under a group that opens more rows: "6 more suggested". */
const MORE_ROW =
  "h-11 w-full justify-start gap-1.5 rounded-none border-b border-border/70 px-8 text-xs font-normal text-text-tertiary hover:bg-accent/40 hover:text-text-primary";

/**
 * One command on one line: its mark and name, what it tells the agent,
 * where it applies, and whether it is on.
 */
function LibraryRow({
  card,
  mode,
  as,
  open,
  pending,
  onOpen,
  onAdd,
}: {
  card: LibraryCard;
  mode: GuardrailMode | null;
  /** The command of another blocked command that already refuses this one. */
  as: string | null;
  /** This command is the one in the pane beside the list. */
  open: boolean;
  /** Its turn-on is on the way. */
  pending: boolean;
  onOpen: () => void;
  /** Turns it on from the row, the same as the pane's button. */
  onAdd: () => void;
}): React.ReactElement {
  const where = whereOf(card);
  return (
    // The whole row opens the pane, and the command is the row's one tab
    // stop, so the keyboard reaches the same pane.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <li
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button"))
          return;
        onOpen();
      }}
      className={cn(ROW, open && LIST_ROW_OPEN)}
    >
      <button
        type="button"
        data-list-row=""
        onClick={onOpen}
        aria-current={open ? "true" : undefined}
        aria-label={`Details for ${card.command}`}
        className={ROW_OPENER}
      >
        <ToolMark tool={markOf(card)} className="shrink-0 text-text-tertiary" />
        <code
          className="min-w-0 truncate font-mono text-xs font-medium text-text-primary"
          title={card.command}
        >
          {card.command}
        </code>
      </button>
      <p className={REASON_CELL} title={card.why}>
        <WithCode text={card.why} />
      </p>
      <p
        className={cn(
          WHERE_CELL,
          "truncate text-xs",
          // A count is information, not an error: grey, a step
          // brighter than the plain "Any git project".
          card.ran ? "text-text-secondary" : "text-text-tertiary",
        )}
        title={forYouReason(card) ?? where}
      >
        {where}
      </p>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <StatusText mode={mode} as={as} />
        {/* Managing starts on the row: turn it on here, no pane needed. */}
        {!mode && (
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={onAdd}
            aria-label={`Turn on ${card.command}`}
            className="h-6 flex-none px-2 text-xs"
          >
            Turn on
          </Button>
        )}
      </span>
    </li>
  );
}

/**
 * Rows a group shows before its "N more" row.
 *
 * A group collapses only when that hides two rows or more: "1 more" is a
 * row standing in for one row, which saves nothing and costs a click.
 */
const GROUP_PREVIEW = 6;

interface LibraryGroup {
  readonly key: "for-you" | LibraryShelf;
  readonly title: string;
  readonly rows: readonly LibraryCard[];
  /** "6 more suggested", "5 more in GitHub". */
  readonly more: (hidden: number) => string;
}

/**
 * The row between Suggested for you and the categories: "Show 26 more
 * commands". It stands outside both, so it never reads as a row of the group
 * above it.
 */
function ShelvesToggle({
  open,
  count,
  onToggle,
}: {
  open: boolean;
  count: number;
  onToggle: () => void;
}): React.ReactElement {
  return (
    <Button
      variant="ghost"
      onClick={onToggle}
      aria-expanded={open}
      className={cn(MORE_ROW, "text-sm text-text-secondary")}
    >
      <ChevronDown
        className={cn(
          "transition-transform duration-base ease-collapse",
          open && "rotate-180",
        )}
        aria-hidden="true"
      />
      {open
        ? "Hide the rest of the library"
        : `Show ${count} more ${count === 1 ? "command" : "commands"}`}
    </Button>
  );
}

/** One group: its head, its rows, and the row that opens the rest of them. */
function GroupBody({
  group,
  expanded,
  onToggle,
  renderRow,
  ownToggle = true,
}: {
  group: LibraryGroup;
  expanded: boolean;
  onToggle: () => void;
  renderRow: (card: LibraryCard) => React.ReactNode;
  /** False when a row outside the group opens it (`ShelvesToggle`). */
  ownToggle?: boolean;
}): React.ReactElement {
  const collapsible = group.rows.length > GROUP_PREVIEW + 1;
  const visible =
    collapsible && !expanded ? group.rows.slice(0, GROUP_PREVIEW) : group.rows;

  return (
    <section aria-label={group.title}>
      <ListGroupHead label={group.title} count={group.rows.length} />
      <ul>{visible.map(renderRow)}</ul>
      {collapsible && ownToggle ? (
        <Button
          variant="ghost"
          onClick={onToggle}
          aria-expanded={expanded}
          className={MORE_ROW}
        >
          <ChevronDown
            className={cn(
              "transition-transform duration-base ease-collapse",
              expanded && "rotate-180",
            )}
            aria-hidden="true"
          />
          {expanded
            ? "Show fewer"
            : group.more(group.rows.length - GROUP_PREVIEW)}
        </Button>
      ) : null}
    </section>
  );
}

/** The columns the commands sort by, within each group (On now too). */
export const COMMAND_SORTS = ["command", "tells", "where", "status"] as const;
export type CommandSort = (typeof COMMAND_SORTS)[number];

/** Status as an order: Block first when sorted strongest first, Off last. */
export function modeRank(mode: GuardrailMode | null): number {
  if (mode === "BLOCK") return 3;
  if (mode === "HOLD") return 2;
  if (mode === "OBSERVE") return 1;
  return 0;
}

/** The column names over the page's one list. */
function CommandListHead({
  sort,
  onSort,
}: ListSortControl<CommandSort>): React.ReactElement {
  return (
    <ListHead cols={COMMAND_COLS} sortable>
      <SortHead label="Command" col="command" sort={sort} onSort={onSort} />
      {/* What running it would do: the same words the agent is told when
          it is stopped. */}
      <SortHead
        label="Why it is stopped"
        col="tells"
        sort={sort}
        onSort={onSort}
      />
      <SortHead
        label="Where"
        col="where"
        sort={sort}
        onSort={onSort}
        className={WHERE_CELL}
      />
      <SortHead
        label="Status"
        col="status"
        sort={sort}
        onSort={onSort}
        first="desc"
      />
    </ListHead>
  );
}

/**
 * What a command says when it is opened, in a pane beside the table (the
 * landing mock's detail pane): what the agent is told and why it is here.
 * Add is in the bar at the pane's bottom, so it is on screen however long
 * the pane is.
 */
function CardPane({
  card,
  mode,
  as,
  hint,
  pending,
  onAdd,
  onClose,
}: {
  card: LibraryCard;
  mode: GuardrailMode | null;
  /** The command of another guardrail that already refuses this one. */
  as: string | null;
  /** What a matching rule that stops less than Add would does. */
  hint: string | null;
  pending: boolean;
  onAdd: () => void;
  onClose: () => void;
}) {
  const [dismissing, setDismissing] = useState(false);
  const remedy = card.entry?.remedy ?? card.suggestion?.remedy ?? null;
  const reasons = [
    ...(card.ran
      ? [
          `${ranLabel(card.ran.times)} in recent sessions.`,
          ...(card.ran.rule
            ? [`A rule says: ${card.ran.rule.replace(/`/g, "")}`]
            : []),
        ]
      : []),
    ...(card.suggestion ? whyLines(card.suggestion.sources) : []),
  ];
  const tools = card.entry?.tools ?? [];
  const agents = useStoppedAgents();

  return (
    <SidePane
      label={card.command}
      kind={upperFirst(KM_ONE.blocked)}
      status={mode ? statusWords(mode, as) : "Off"}
      mark={<MarkTile tool={markOf(card)} />}
      onClose={onClose}
      escape={!dismissing}
    >
      <PaneBody>
        {/* Kept in mono because the title is the command. */}
        <PaneTitle mono>{card.command}</PaneTitle>
        <PaneSummary>
          {card.ran && card.shelf === null
            ? "Your agents ran it though a rule says not to"
            : card.shelf === null
              ? ASKED_FOR_BY_OWN
              : tools.length > 0
                ? `For projects that use ${tools.map(toolLabel).join(" or ")}`
                : "For any git project"}
        </PaneSummary>
        {/* The reason leads: the rule that asks for this, and how often
            the agents ran it anyway. */}
        {reasons.length > 0 ? (
          <PaneSection title="Why it is for you">
            <ul className="flex flex-col gap-1.5">
              {reasons.map((line) => (
                <li
                  key={line}
                  className="text-sm leading-relaxed text-text-secondary"
                >
                  {line}
                </li>
              ))}
            </ul>
          </PaneSection>
        ) : null}
        <PaneSection title="What the agent is told">
          <p className="text-sm leading-relaxed text-text-secondary">
            {card.why}
          </p>
        </PaneSection>
        {remedy ? (
          // Raw shell reads as noise up front: the plain words lead, and the
          // command itself waits behind a click.
          <PaneSection title="What it offers instead">
            <div className="flex flex-col gap-2.5">
              {remedy.does ? (
                <p className="text-xs leading-relaxed text-text-secondary">
                  <WithCode text={remedy.does} />
                </p>
              ) : null}
              <details className="group text-xs">
                <summary className="cursor-pointer select-none text-text-tertiary hover:text-text-primary">
                  Show the command
                </summary>
                <RemedyCommand
                  run={remedy.run}
                  className="mt-2 block break-all rounded-lg bg-neutral-50 px-3 py-2 font-mono text-xs text-text-primary"
                />
              </details>
            </div>
          </PaneSection>
        ) : null}
        {agents ? (
          <PaneSection title="Stops">
            <StoppedAgents agents={agents} />
          </PaneSection>
        ) : null}
        <p className="mt-5 border-t border-border pt-4 text-xs leading-relaxed text-text-tertiary">
          {mode && as
            ? `Already on: your ${KM_ONE.blocked} on ${as} stops this command too, in ${MODE_WORD[mode]}. Change it under On now.`
            : mode
              ? mode === "BLOCK"
                ? "On, and blocking. Change it or switch it to Observe under On now."
                : mode === "HOLD"
                  ? "On, and holding: a person confirms each call. Change it under On now."
                  : "On, and observing: machines count it and refuse nothing. Switch it to Block under On now."
              : `${hint ? `${hint} ` : ""}Once on, your agents are refused it ${GUARDRAIL_PICKUP}.`}
        </p>
      </PaneBody>
      {/* The pane's one step, in the bar at its bottom: Add, or what it is
          now once it is on. Turning a suggestion down is the quiet one. */}
      <PaneFooter
        end={
          card.suggestion && !mode ? (
            <Button
              variant="ghost"
              className={PANE_ACTION}
              onClick={() => setDismissing(true)}
            >
              Not for us
            </Button>
          ) : null
        }
      >
        {mode ? (
          <StatusText mode={mode} as={as} />
        ) : (
          <Button
            variant="default"
            className={PANE_ACTION}
            disabled={pending}
            onClick={onAdd}
            aria-label={`Turn on ${card.command}`}
          >
            <Plus aria-hidden="true" />
            {pending ? "Turning on…" : "Turn on"}
          </Button>
        )}
      </PaneFooter>
      {dismissing && card.suggestion ? (
        <DismissDialog
          suggestion={card.suggestion}
          onOpenChange={(open) => {
            setDismissing(open);
            if (!open && card.shelf === null) onClose();
          }}
        />
      ) : null}
    </SidePane>
  );
}

/** The On view with nothing in it: none on yet, or none matching the search. */
function OnEmpty({
  none,
  query,
  onSuggested,
  onClear,
}: {
  none: boolean;
  query: string;
  onSuggested: () => void;
  onClear: () => void;
}): React.ReactElement {
  const searching = query.trim() !== "";
  return (
    <div
      className={cn(
        PAGE_GUTTER,
        "flex flex-col items-center gap-2 border-b border-border/70 py-10 text-center",
      )}
    >
      <p className="text-sm text-text-secondary">
        {searching && !none
          ? `Nothing on matches “${query.trim()}”.`
          : `None on yet. Turn one on, and your agents are refused it ${GUARDRAIL_PICKUP}.`}
      </p>
      <Button
        variant="ghost"
        size="sm"
        onClick={searching && !none ? onClear : onSuggested}
      >
        {searching && !none ? "Clear the search" : "See what is suggested"}
      </Button>
    </div>
  );
}

/**
 * The list's shape while the library loads: a group head and six rows at the
 * real geometry, so the page does not jump when the commands arrive.
 */
function LibrarySkeleton(): React.ReactElement {
  return (
    <div aria-hidden>
      <ListGroupHead
        label={<Skeleton className={cn(SKELETON_BAR, "w-28")} />}
      />
      {[0, 1, 2, 3, 4, 5].map((n) => (
        <div key={n} className={cn(LIST_ROW, LIST_GRID, COMMAND_COLS)}>
          <div className="flex items-center gap-2.5">
            <Skeleton className="size-4 shrink-0 rounded-md" />
            <Skeleton className={cn(SKELETON_BAR, "w-2/3")} />
          </div>
          <Skeleton className={cn(SKELETON_BAR, "w-4/5")} />
          <div className={WHERE_CELL}>
            <Skeleton className={cn(SKELETON_BAR, "w-20")} />
          </div>
          <Skeleton className={cn(SKELETON_BAR, "w-16")} />
        </div>
      ))}
    </div>
  );
}

/** What the page's own groups need to know about the search above them. */
export interface LibraryView {
  /** The words in the search box. */
  readonly query: string;
  /** A category is chosen, so the list is that category alone. */
  readonly narrowed: boolean;
  /** The order the heads set, for the lead group's rows too. */
  readonly sort: ListSort<CommandSort>;
}

export function GuardrailLibrary({
  guardrails,
  feed,
  ran = [],
  action,
  note,
  onCount,
  tools,
  lead,
  tail,
  pane,
}: {
  guardrails: readonly Guardrail[];
  feed: SuggestionFeed;
  /** Commands your agents ran though a rule says not to. */
  ran?: readonly RanAgainstRule[];
  /** The page's one primary action, at the right end of the search row. */
  action?: React.ReactNode;
  /** The page's one quiet line, between the search and the list. */
  note?: React.ReactNode;
  /**
   * How many are on now, for the On / Suggested / All control; null while
   * that read runs. Without it the list is every command, as before.
   */
  onCount?: number | null;
  /** A quiet tool in the search row, before the primary action. */
  tools?: React.ReactNode;
  /** The page's first group (On now), or null when the search leaves it empty. */
  lead?: (view: LibraryView) => React.ReactNode;
  /** What the page lists after the commands (tool servers). */
  tail?: React.ReactNode;
  /** A pane the page opens beside the list (Block by sentence): a `SidePane`. */
  pane?: React.ReactNode;
}): React.ReactElement {
  const listSort = useListSort(COMMAND_SORTS);
  const {
    data: entries,
    isError: libraryFailed,
    isFetching: libraryFetching,
    refetch: refetchLibrary,
  } = useGuardrailLibrary();
  const add = useAddGuardrail();
  const decide = useApplyDecision();
  const queryClient = useQueryClient();
  // Commands blocked from a broken rule this visit: the finding closes, so
  // the guardrail is all that is left to say it is on.
  const [blockedRan, setBlockedRan] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  /**
   * The search and the category are `?q=` and `?category=`, written with
   * `replace`, so Back to /guardrails lands on the same rows and a narrowed
   * library is a link.
   */
  const categoryParam = useUrlFilter("category");
  const filter = parseLibraryFilter(categoryParam.value);
  const setFilter = (next: Filter): void =>
    categoryParam.set(next === "all" ? null : next);
  const [query, setQuery] = useUrlQuery("q");
  const showParam = useUrlFilter("show");
  // Without a count to sort by, the page is the plain list of everything.
  const show: ShowFilter =
    parseShow(showParam.value) ??
    (onCount === undefined
      ? "all"
      : onCount === null || onCount > 0
        ? "on"
        : "suggested");
  const setShow = (next: ShowFilter): void => showParam.set(next);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  // Groups opened past their first rows this visit.
  const [expanded, setExpanded] = useState<ReadonlySet<LibraryGroup["key"]>>(
    () => new Set(),
  );
  // The shelves under Suggested for you, opened this visit.
  const [shelvesOpen, setShelvesOpen] = useState(false);
  // A workspace-only card added this visit → the guardrail it became.
  const [added, setAdded] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  /**
   * Cards Add was pressed on while suggested. A command stops being suggested
   * once a guardrail covers it, so the refetch would drop it into its tool's
   * group, possibly a collapsed one, under the press. Recorded at the press so
   * no render falls between the refetch and the promise.
   */
  const [stayForYou, setStayForYou] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Workspace-only cards seen this visit, so one stays in the table once added.
  const seen = useRef(new Map<string, LibraryCard>());

  const byId = useMemo(
    () => new Map(guardrails.map((g) => [g.id, g])),
    [guardrails],
  );
  const byMatcherId = useMemo(
    () => new Map(guardrails.map((g) => [g.matcher.id, g])),
    [guardrails],
  );

  const cards = useMemo(() => {
    const built = buildCards(entries ?? [], feed.data?.suggestions ?? [], ran);
    for (const card of built) {
      if (card.shelf === null) seen.current.set(card.key, card);
    }
    const keys = new Set(built.map((card) => card.key));
    const kept = [...seen.current.values()].filter(
      (card) => !keys.has(card.key) && stayForYou.has(card.key),
    );
    return [...kept, ...built];
  }, [entries, feed.data, ran, stayForYou]);

  const guardrailOf = (card: LibraryCard): Guardrail | null => {
    const id = added.get(card.key);
    return (
      (id ? byId.get(id) : undefined) ??
      (card.entry ? byMatcherId.get(card.entry.id) : undefined) ??
      null
    );
  };
  /**
   * A guardrail made another way (an older page, by hand) that already
   * refuses this command: the row is On through it, with no second Add.
   */
  const coverFor = (card: LibraryCard) =>
    guardrailOf(card) ? null : findCover(card.command, guardrails);
  const coverOf = (card: LibraryCard): Guardrail | null => {
    const cover = coverFor(card);
    return cover?.kind === "covers" ? cover.guardrail : null;
  };
  /** A rule that matches the command but stops less than Add would. */
  const hintOf = (card: LibraryCard): string | null => {
    const cover = coverFor(card);
    return cover?.kind === "partly" ? cover.hint : null;
  };
  const modeOf = (card: LibraryCard): GuardrailMode | null =>
    guardrailOf(card)?.mode ??
    coverOf(card)?.mode ??
    (blockedRan.has(card.key) ? "BLOCK" : null);
  const asOf = (card: LibraryCard): string | null => {
    const cover = coverOf(card);
    return cover ? guardrailCommand(cover) : null;
  };
  const isPending = (card: LibraryCard): boolean => pending.has(card.key);
  const forYou = (card: LibraryCard): boolean =>
    card.suggestion !== null || card.ran !== null || stayForYou.has(card.key);
  const settle = (card: LibraryCard): void =>
    setPending((prev) => {
      const next = new Set(prev);
      next.delete(card.key);
      return next;
    });

  const onAdd = (card: LibraryCard): void => {
    if (pending.has(card.key)) return;
    setPending((prev) => new Set(prev).add(card.key));
    if (forYou(card)) setStayForYou((prev) => new Set(prev).add(card.key));
    const run = card.ran;
    if (run && card.entry === null && card.suggestion === null) {
      // Only the broken rule names it, so the rule's own Block choice adds
      // it, the same decision Needs you makes, with its History entry.
      decide
        .mutateAsync({ finding: run.finding, option: run.option })
        .then(async () => {
          setBlockedRan((prev) => new Set(prev).add(card.key));
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ["guardrails"] }),
            queryClient.invalidateQueries({ queryKey: kmKeys.findings() }),
          ]);
          toast.success(
            `Blocking ${card.command}. Your agents are refused it ${GUARDRAIL_PICKUP}.`,
          );
        })
        .catch((error: unknown) =>
          toastApiError(
            `Couldn't block ${card.command}`,
            error,
            "block a command agents ran against a rule",
          ),
        )
        .finally(() => settle(card));
      return;
    }
    add
      .mutateAsync({ key: card.key, command: card.command })
      .then((result) => {
        const created = result.created[0];
        if (created && card.shelf === null) {
          setAdded((prev) => new Map(prev).set(card.key, created.id));
        }
      })
      // The hook already said what went wrong, in a toast.
      .catch(() => undefined)
      .finally(() => settle(card));
  };

  const order = (rows: readonly LibraryCard[]): LibraryCard[] =>
    sortRows(rows, listSort.sort, {
      command: (card) => card.command,
      tells: (card) => card.why,
      where: (card) => whereOf(card),
      status: (card) => modeRank(modeOf(card)),
    });
  const forYouCards = order(cards.filter(forYou));
  const options = [
    ...LIBRARY_SHELVES.map((shelf) => ({
      key: shelf,
      label: SHELF_LABEL[shelf],
      count: cards.filter((card) => card.shelf === shelf).length,
    })),
  ].filter((option) => option.count > 0);

  /** Suggested and still off, or turned on from here this visit. */
  const suggestedOff = (card: LibraryCard): boolean =>
    forYou(card) && (modeOf(card) === null || stayForYou.has(card.key));
  const suggestedCount = cards.filter(
    (card) => forYou(card) && modeOf(card) === null,
  ).length;
  const onCards = cards.filter((card) => modeOf(card) !== null).length;
  const allCount = cards.length + Math.max(0, (onCount ?? 0) - onCards);
  const inFilter = (card: LibraryCard): boolean =>
    filter === "all" ||
    (filter === "for-you" ? forYou(card) : card.shelf === filter);
  const shown = order(
    cards.filter(
      (card) =>
        inFilter(card) &&
        matches(card, query) &&
        (show !== "suggested" || suggestedOff(card)),
    ),
  );
  const opened = cards.find((card) => card.key === openKey) ?? null;
  const closePane = useCallback(() => setOpenKey(null), []);

  // Groups only while browsing everything. A category or a search is a
  // question with one answer, so it gets every matching row, uncollapsed.
  const browsing = show === "all" && filter === "all" && query.trim() === "";

  /**
   * Each row once. What is suggested sits in that group only, so a tool
   * group counts the rest of its shelf; the Category menu counts the whole
   * shelf, because choosing it shows the whole shelf.
   */
  const groups: LibraryGroup[] = [
    {
      key: "for-you" as const,
      title: FOR_YOU_LABEL,
      rows: forYouCards,
      more: (hidden: number) => `${hidden} more suggested`,
    },
    ...LIBRARY_SHELVES.map((shelf) => ({
      key: shelf,
      title: SHELF_LABEL[shelf],
      rows: order(
        cards.filter((card) => card.shelf === shelf && !forYou(card)),
      ),
      more: (hidden: number) => `${hidden} more in ${SHELF_LABEL[shelf]}`,
    })),
  ].filter((group) => group.rows.length > 0);

  /**
   * The shelves fold under Suggested for you: what is suggested answers "what
   * should I add", the rest opens on request, and a search or a Category still
   * reaches every row. With nothing suggested there is nothing to fold to.
   */
  const forYouGroup = groups.find((group) => group.key === "for-you");
  const shelfGroups = groups.filter((group) => group.key !== "for-you");
  const shelvesFolded = forYouGroup !== undefined && shelfGroups.length > 0;
  // Suggested for you shows every row it counts: a band saying 13 over six
  // rows read as a miscount. The one fold row opens the shelves.
  const foldedCount = shelfGroups.reduce(
    (sum, group) => sum + group.rows.length,
    0,
  );
  const renderGroup = (group: LibraryGroup) => (
    <GroupBody
      key={group.key}
      group={group}
      expanded={expanded.has(group.key)}
      onToggle={() =>
        setExpanded((prev) => {
          const next = new Set(prev);
          if (!next.delete(group.key)) next.add(group.key);
          return next;
        })
      }
      renderRow={renderRow}
    />
  );

  const renderRow = (card: LibraryCard) => (
    <LibraryRow
      key={card.key}
      card={card}
      mode={modeOf(card)}
      as={asOf(card)}
      open={card.key === openKey}
      pending={pending.has(card.key)}
      onOpen={() => setOpenKey(card.key)}
      onAdd={() => onAdd(card)}
    />
  );

  const leadGroup =
    show === "suggested"
      ? null
      : (lead?.({ query, narrowed: filter !== "all", sort: listSort.sort }) ??
        null);
  // A search or a category has no groups, so its rows get one head: the
  // category's name, or "All commands" for what a search found.
  const flatTitle =
    show === "suggested" || filter === "for-you"
      ? FOR_YOU_LABEL
      : filter === "all"
        ? "All commands"
        : SHELF_LABEL[filter];

  return (
    <>
      <PageToolbar>
        <div className={SEARCH_FIELD}>
          <Search
            aria-hidden
            className="pointer-events-none size-3.5 flex-none text-text-tertiary"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || query === "") return;
              event.stopPropagation();
              setQuery("");
            }}
            placeholder="Search commands"
            aria-label="Search commands"
            className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-0 text-xs text-text-primary shadow-none placeholder:text-text-tertiary focus-visible:ring-0 [&::-webkit-search-cancel-button]:hidden"
          />
          {query ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Clear the search"
              onClick={() => setQuery("")}
              className="size-5 flex-none rounded text-text-tertiary hover:text-text-primary [&_svg]:size-3"
            >
              <X />
            </Button>
          ) : null}
        </div>
        {/* Category menu, with how many each holds. */}
        <FilterPill
          value={filter}
          onValueChange={(next) => setFilter(next as Filter)}
          active={filter !== "all"}
          label="Category"
          ariaLabel="Filter by category"
          placeholder="Category"
        >
          <SelectItem value="all">All categories</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.key} value={option.key}>
              <span className="flex items-center gap-1.5">
                {option.label}
                <span className="tabular-nums text-text-tertiary">
                  {option.count}
                </span>
              </span>
            </SelectItem>
          ))}
        </FilterPill>
        {onCount !== undefined ? (
          <div
            role="group"
            aria-label="Show"
            className="flex h-7 flex-none items-center gap-0.5 rounded-md border border-border p-0.5"
          >
            <ShowSegment
              value="on"
              label="On"
              count={onCount}
              current={show}
              onPick={setShow}
            />
            <ShowSegment
              value="suggested"
              label="Suggested"
              count={entries === undefined ? null : suggestedCount}
              current={show}
              onPick={setShow}
            />
            <ShowSegment
              value="all"
              label="All"
              count={entries === undefined ? null : allCount}
              current={show}
              onPick={setShow}
            />
          </div>
        ) : null}
        <span className="flex-1" />
        {tools}
        {action}
      </PageToolbar>
      {note}
      <SidePaneLayout>
        <PageScroll>
          <CommandListHead {...listSort} />
          {show === "on" ? (
            (leadGroup ?? (
              <OnEmpty
                none={onCount === 0}
                query={query}
                onSuggested={() => setShow("suggested")}
                onClear={() => setQuery("")}
              />
            ))
          ) : (
            <>
              {leadGroup}
              {/* A failed read says so rather than leaving the skeleton spinning. */}
              {entries === undefined && libraryFailed ? (
                <div className={cn(PAGE_GUTTER, "py-6")}>
                  <LoadError
                    what={`the ${KM_ONE.blocked} library`}
                    onRetry={() => refetchLibrary()}
                    retrying={libraryFetching}
                  />
                </div>
              ) : entries === undefined ? (
                <LibrarySkeleton />
              ) : shown.length === 0 ? (
                // What is on now may still match the search: no "nothing" then.
                leadGroup ? null : (
                  <div
                    className={cn(
                      PAGE_GUTTER,
                      SEARCH_FIELD,
                      "flex flex-col items-center gap-2 border-b border-border/70 py-10 text-center",
                    )}
                  >
                    <p className="text-sm text-text-secondary">
                      {query.trim() === ""
                        ? show === "suggested" && filter === "all"
                          ? "Nothing suggested right now."
                          : "Nothing in this category."
                        : `Nothing here matches “${query.trim()}”.`}
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                        setShow("all");
                      }}
                    >
                      Show everything
                    </Button>
                  </div>
                )
              ) : browsing && shelvesFolded ? (
                <>
                  <GroupBody
                    group={forYouGroup}
                    expanded
                    onToggle={() => setShelvesOpen((prev) => !prev)}
                    renderRow={renderRow}
                    ownToggle={false}
                  />
                  <ShelvesToggle
                    open={shelvesOpen}
                    count={foldedCount}
                    onToggle={() => setShelvesOpen((prev) => !prev)}
                  />
                  {shelvesOpen ? shelfGroups.map(renderGroup) : null}
                </>
              ) : browsing ? (
                groups.map(renderGroup)
              ) : (
                <section aria-label={flatTitle}>
                  <ListGroupHead label={flatTitle} count={shown.length} />
                  <ul>{shown.map(renderRow)}</ul>
                </section>
              )}
            </>
          )}
          {tail}
          {/* The quiet last line: what an OpenAI key would add, or that your
              rules are being read for commands. Nothing here needs it. */}
          <div className={cn(PAGE_GUTTER, "py-3 empty:hidden")}>
            <DraftingNote feed={feed} />
          </div>
        </PageScroll>
        {opened ? (
          <CardPane
            key={opened.key}
            card={opened}
            mode={modeOf(opened)}
            as={asOf(opened)}
            hint={hintOf(opened)}
            pending={isPending(opened)}
            onAdd={() => onAdd(opened)}
            onClose={closePane}
          />
        ) : null}
        {pane}
      </SidePaneLayout>
    </>
  );
}
