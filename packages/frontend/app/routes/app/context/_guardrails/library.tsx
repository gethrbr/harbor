/**
 * The library: every ready-made guardrail, and every one the workspace's own work
 * asks for, as one table whose rows are added with one press.
 *
 * "Suggested for you" is the suggestions, nothing more: a row is for you when
 * a rule, a deny list or a script asks for it, or when a repo uses its tool.
 * The rest is every entry, so you can add `terraform apply` before a scan
 * has seen a `.tf` file. A row never moves when it is added: it says "On, in
 * Block" in place and keeps its group for the visit.
 */
import { useId, useMemo, useRef, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Check, ChevronDown, Plus } from "lucide-react";

import { FilterPill } from "@/components/shared/filter-pill";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { SelectItem } from "@/components/ui/select";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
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
import {
  ASKED_FOR_BY_OWN,
  OWN_RULE,
  OWN_RULES,
  OWN_WORK_SHELF,
} from "@/lib/edition-copy";
import { SPRING_FAST, springOrFade } from "@/lib/motion";
import { sectionTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";

import {
  DismissDialog,
  DraftingNote,
  type SuggestionFeed,
} from "./suggested-guardrails";
import { catalogToolLabels, toolLabel, whyLines } from "./suggestion-sources";
import { ToolMark, type ToolMarkKey } from "./tool-marks";
import {
  DrawerBody,
  DrawerFooter,
  DrawerSection,
  KNOWLEDGE_DRAWER_PANEL,
} from "../_kb/drawer-chrome";
import { LibraryToolbar } from "../_kb/library-toolbar";
import { useUrlFilter, useUrlQuery } from "../_kb/url-filter";

export const SHELF_LABEL: Record<LibraryShelf, string> = {
  git: "Git",
  github: "GitHub",
  databases: "Databases",
  docker: "Docker",
  cloud: "Cloud and releases",
  files: "Files",
  mcp: "MCP servers",
};

type Filter = "all" | "for-you" | LibraryShelf;

/** `?category=` → a category the menu can offer, or every category. */
export function parseLibraryFilter(raw: string | null | undefined): Filter {
  if (raw === "for-you") return raw;
  return LIBRARY_SHELVES.find((shelf) => shelf === raw) ?? "all";
}

const FOR_YOU_LABEL = "Suggested for you";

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
}

/**
 * The workspace's commands first, in the order the server ranks them, then every
 * library entry. A library entry that is also suggested is one card.
 */
export function buildCards(
  entries: readonly LibraryEntry[],
  suggestions: readonly GuardrailSuggestion[],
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
    }));
  const library = entries.map((entry) => ({
    key: entry.id,
    command: entry.command,
    why: entry.why,
    shelf: entry.shelf,
    entry,
    suggestion: suggested.get(entry.id) ?? null,
  }));
  return [...own, ...library];
}

/**
 * Where a command applies, in the few words the Where column has room for.
 * The same facts the detail sheet's subtitle words as a sentence.
 */
function whereOf(card: LibraryCard): string {
  if (card.shelf === null) return OWN_WORK_SHELF;
  const tools = card.entry?.tools ?? [];
  return tools.length > 0 ? tools.map(toolLabel).join(", ") : "Any git repo";
}

/**
 * Why a row is suggested, on hover over its Where. Null for a row nobody
 * asked for, whose Where already says everything.
 */
function forYouReason(card: LibraryCard): string | null {
  const own = card.suggestion?.sources.find((s) => s.kind !== "catalog");
  if (own?.kind === "rule") return `${OWN_RULE} asks for it`;
  if (own?.kind === "deny") return "Your Claude settings deny it";
  if (own?.kind === "script") return "A repo script runs it";
  if (!card.suggestion) return null;
  const tools = catalogToolLabels(card.suggestion);
  return tools.length > 0
    ? `Your repos use ${tools.join(", ")}`
    : "For any git repo";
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

/** The mark on its own small tile, at the head of the detail sheet. */
function MarkTile({ tool }: { tool: ToolMarkKey }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-text-secondary">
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

/** The rung's name as the Mode column's segments spell it. */
const MODE_WORD: Record<GuardrailMode, string> = {
  OBSERVE: "Observe",
  HOLD: "Hold",
  BLOCK: "Block",
};

/**
 * "On, in Block" where Add was, arriving rather than appearing. It names the
 * mode because that is what changes what an agent meets.
 */
function OnMark({ mode }: { mode: GuardrailMode }) {
  const reduced = useReducedMotion();
  return (
    <motion.span
      initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.8 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={springOrFade(SPRING_FAST, reduced)}
      className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap text-xs text-text-tertiary"
    >
      <Check className="size-3.5 shrink-0" aria-hidden="true" />
      {`On, in ${MODE_WORD[mode]}`}
    </motion.span>
  );
}

/**
 * A quiet Add, not a filled capsule: down a table of forty rows a primary fill
 * would be the loudest thing on the page. The page's one primary is New
 * guardrail.
 */
function AddControl({
  card,
  guardrail,
  pending,
  onAdd,
}: {
  card: LibraryCard;
  guardrail: Guardrail | null;
  pending: boolean;
  onAdd: () => void;
}) {
  return (
    <AnimatePresence initial={false} mode="popLayout">
      {guardrail ? (
        <OnMark key="on" mode={guardrail.mode} />
      ) : (
        <Button
          key="add"
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={onAdd}
          aria-label={`Add ${card.command}`}
        >
          <Plus aria-hidden="true" />
          {pending ? "Adding…" : "Add"}
        </Button>
      )}
    </AnimatePresence>
  );
}

/** Every row and band shares one hairline, the table's own. */
const ROW_RULE = "border-b border-border";

/**
 * The Where column, on the `<th>` and every `<td>` (the `<col>` carries the
 * `table-column` twin). Below `lg` the table gives up Where, which a row's
 * sheet repeats, and never the command or Add.
 */
const WHERE_CELL = "hidden lg:table-cell";

/**
 * One command on one line: its mark and name, what it costs, where it
 * applies, and Add.
 */
function LibraryRow({
  card,
  guardrail,
  pending,
  onAdd,
  onOpen,
}: {
  card: LibraryCard;
  guardrail: Guardrail | null;
  pending: boolean;
  onAdd: () => void;
  onOpen: () => void;
}) {
  const where = whereOf(card);
  return (
    <tr
      // The whole row opens the details, as the whole card did, and a press
      // on a control stays that control's. The command is the row's one tab
      // stop, so the keyboard reaches the same sheet.
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button"))
          return;
        onOpen();
      }}
      className={cn(
        "h-11 cursor-pointer transition-colors duration-fast ease-apple hover:bg-neutral-50",
        ROW_RULE,
      )}
    >
      <td className="pl-4 pr-4">
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Details for ${card.command}`}
          className="flex w-full min-w-0 items-center gap-2.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
        >
          <ToolMark
            tool={markOf(card)}
            className="shrink-0 text-text-tertiary"
          />
          <code
            className="min-w-0 truncate font-mono text-xs font-medium text-text-primary"
            title={card.command}
          >
            {card.command}
          </code>
        </button>
      </td>
      <td className="pr-6">
        <p className="truncate text-sm text-text-secondary" title={card.why}>
          {card.why}
        </p>
      </td>
      <td className={cn("pr-4", WHERE_CELL)}>
        <p
          className="truncate text-xs text-text-tertiary"
          title={forYouReason(card) ?? where}
        >
          {where}
        </p>
      </td>
      <td className="pr-4">
        <AddControl
          card={card}
          guardrail={guardrail}
          pending={pending}
          onAdd={onAdd}
        />
      </td>
    </tr>
  );
}

/** A group's header: its name and how many rows it holds, on a band. */
function GroupBand({
  id,
  title,
  count,
}: {
  id: string;
  title: string;
  count: number;
}) {
  return (
    <tr className={cn("h-9 bg-neutral-100", ROW_RULE)}>
      <th
        scope="rowgroup"
        colSpan={4}
        className="pl-4 text-left text-xs font-medium text-text-secondary"
      >
        <span id={id}>{title}</span>
        <span className="ml-1.5 font-normal tabular-nums text-text-tertiary">
          {count}
        </span>
      </th>
    </tr>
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
 * The row between Suggested for you and the shelves: "Show 26 more commands".
 * Its own `<tbody>`, so it never reads as a row of the group above it.
 */
function ShelvesToggle({
  open,
  count,
  onToggle,
}: {
  open: boolean;
  count: number;
  onToggle: () => void;
}) {
  return (
    <tbody>
      <tr className={ROW_RULE}>
        <td colSpan={4} className="p-0">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            className="flex h-11 w-full items-center gap-1.5 pl-4 text-left text-sm font-medium text-text-secondary transition-colors duration-fast ease-apple hover:bg-neutral-50 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDown
              className={cn(
                "size-4 transition-transform duration-base ease-collapse",
                open && "rotate-180",
              )}
              aria-hidden="true"
            />
            {open
              ? "Hide the rest of the library"
              : `Show ${count} more ${count === 1 ? "command" : "commands"}`}
          </button>
        </td>
      </tr>
    </tbody>
  );
}

/** One group as its own `<tbody>`, so it is a named rowgroup to assistive tech. */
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
}) {
  const bandId = useId();
  const collapsible = group.rows.length > GROUP_PREVIEW + 1;
  const visible =
    collapsible && !expanded ? group.rows.slice(0, GROUP_PREVIEW) : group.rows;

  return (
    <tbody aria-labelledby={bandId}>
      <GroupBand id={bandId} title={group.title} count={group.rows.length} />
      {visible.map(renderRow)}
      {collapsible && ownToggle ? (
        <tr className={ROW_RULE}>
          <td colSpan={4} className="p-0">
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={expanded}
              className="flex h-10 w-full items-center gap-1.5 pl-4 text-left text-xs text-text-secondary transition-colors duration-fast ease-apple hover:bg-neutral-50 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ChevronDown
                className={cn(
                  "size-3.5 transition-transform duration-base ease-collapse",
                  expanded && "rotate-180",
                )}
                aria-hidden="true"
              />
              {expanded
                ? "Show fewer"
                : group.more(group.rows.length - GROUP_PREVIEW)}
            </button>
          </td>
        </tr>
      ) : null}
    </tbody>
  );
}

/**
 * The table's box, columns and column heads, around whatever bodies it is
 * given: the groups, one flat body, a placeholder or the empty row. Shared so
 * the skeleton and the loaded table cannot disagree about a column's width.
 *
 * The same family as the On now table: the bordered `rounded-2xl` box, a
 * quiet sentence-case head over one hairline, `table-fixed` so a long sentence
 * truncates in its own column instead of widening the table.
 */
function LibraryTableFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="overflow-x-auto">
        <table className="w-full table-fixed border-collapse text-left lg:min-w-[768px] [&>tbody:last-child>tr:last-child]:border-b-0">
          {/* Below `lg` the command shares the width with what it tells the
              agent, rather than keeping 300px of a narrow screen. */}
          <colgroup>
            <col className="lg:w-[300px]" />
            <col />
            <col className="hidden w-[168px] lg:table-column" />
            <col className="w-[136px]" />
          </colgroup>
          <thead>
            <tr className="border-b border-border/60 [&>th]:whitespace-nowrap [&>th]:py-2.5 [&>th]:label-tech [&>th]:text-text-tertiary">
              <th scope="col" className="pl-4 pr-4">
                Command
              </th>
              {/* The On now table's name for the same text. A catalog
                  entry's line is what the agent is told when it is stopped,
                  and a knowledge rule's is the rule itself. */}
              <th scope="col" className="pr-6">
                Tells the agent
              </th>
              <th scope="col" className={cn("pr-4", WHERE_CELL)}>
                Where
              </th>
              <th />
            </tr>
          </thead>
          {children}
        </table>
      </div>
    </div>
  );
}

/** What a card says when it is opened: what the agent reads, and why it is here. */
function CardSheet({
  card,
  guardrail,
  pending,
  onAdd,
  onOpenChange,
}: {
  card: LibraryCard;
  guardrail: Guardrail | null;
  pending: boolean;
  onAdd: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const [dismissing, setDismissing] = useState(false);
  const remedy = card.entry?.remedy ?? card.suggestion?.remedy ?? null;
  const reasons = card.suggestion ? whyLines(card.suggestion.sources) : [];
  const tools = card.entry?.tools ?? [];

  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className={KNOWLEDGE_DRAWER_PANEL}
        aria-describedby={undefined}
      >
        <header className="flex shrink-0 items-center gap-3 px-5 pb-3 pr-14 pt-4">
          <MarkTile tool={markOf(card)} />
          <div className="flex min-w-0 flex-col gap-1">
            {/* 16px semibold, kept in mono because the title is the
                command. */}
            <SheetTitle className="font-mono text-lg font-semibold text-text-primary">
              {card.command}
            </SheetTitle>
            <p className="text-xs text-text-tertiary">
              {card.shelf === null
                ? ASKED_FOR_BY_OWN
                : tools.length > 0
                  ? `For repos that use ${tools.map(toolLabel).join(" or ")}`
                  : "For any git repo"}
            </p>
          </div>
        </header>
        <DrawerBody>
          <div className="flex flex-col gap-1.5">
            <h3 className="text-sm font-medium text-text-primary">
              What the agent is told
            </h3>
            <p className="text-sm leading-relaxed text-text-secondary">
              {card.why}
            </p>
          </div>
          {remedy ? (
            <DrawerSection title="What it offers instead">
              <code className="block break-all rounded-lg bg-neutral-50 px-3 py-2 font-mono text-xs text-text-primary">
                {remedy.run}
              </code>
              {remedy.does ? (
                <p className="text-xs leading-relaxed text-text-secondary">
                  {remedy.does}
                </p>
              ) : null}
            </DrawerSection>
          ) : null}
          {reasons.length > 0 ? (
            <DrawerSection title="Why it is for you">
              <ul className="flex flex-col gap-1.5">
                {reasons.map((line) => (
                  <li
                    key={line}
                    className="text-xs leading-relaxed text-text-secondary"
                  >
                    {line}
                  </li>
                ))}
              </ul>
            </DrawerSection>
          ) : null}
          <DrawerSection>
            <p className="text-xs leading-relaxed text-text-tertiary">
              {guardrail
                ? guardrail.mode === "BLOCK"
                  ? "On, and blocking. Change it or switch it to Observe under On now."
                  : guardrail.mode === "HOLD"
                    ? "On, and holding: a person confirms each call. Change it under On now."
                    : "On, and observing: machines count it and refuse nothing. Switch it to Block under On now."
                : "Added guardrails block right away. Each machine refuses the command from its next sync."}
            </p>
          </DrawerSection>
        </DrawerBody>
        <DrawerFooter>
          {card.suggestion && !guardrail ? (
            <Button variant="secondary" onClick={() => setDismissing(true)}>
              Not for us
            </Button>
          ) : (
            <span />
          )}
          {guardrail ? (
            <OnMark mode={guardrail.mode} />
          ) : (
            <Button variant="primary" disabled={pending} onClick={onAdd}>
              {pending ? "Adding…" : "Add"}
            </Button>
          )}
        </DrawerFooter>
        {dismissing && card.suggestion ? (
          <DismissDialog
            suggestion={card.suggestion}
            onOpenChange={(open) => {
              setDismissing(open);
              if (!open && card.shelf === null) onOpenChange(false);
            }}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/**
 * The table's shape while the library loads: a band and six rows at the real
 * geometry, so the page does not jump when the commands arrive.
 */
function LibrarySkeleton() {
  return (
    <LibraryTableFrame>
      <tbody>
        <tr className={cn("h-9 bg-neutral-100", ROW_RULE)}>
          <td colSpan={4} className="pl-4">
            <Skeleton className="h-3 w-28" />
          </td>
        </tr>
        {[0, 1, 2, 3, 4, 5].map((n) => (
          <tr key={n} className={cn("h-11", ROW_RULE)}>
            <td className="pl-4 pr-4">
              <div className="flex items-center gap-2.5">
                <Skeleton className="size-4 shrink-0 rounded-md" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            </td>
            <td className="pr-6">
              <Skeleton className="h-3.5 w-4/5" />
            </td>
            <td className={cn("pr-4", WHERE_CELL)}>
              <Skeleton className="h-3 w-20" />
            </td>
            <td className="pr-4">
              <Skeleton className="h-7 w-14 rounded-lg" />
            </td>
          </tr>
        ))}
      </tbody>
    </LibraryTableFrame>
  );
}

export function GuardrailLibrary({
  guardrails,
  feed,
}: {
  guardrails: readonly Guardrail[];
  feed: SuggestionFeed;
}) {
  const headingId = useId();
  const {
    data: entries,
    isError: libraryFailed,
    isFetching: libraryFetching,
    refetch: refetchLibrary,
  } = useGuardrailLibrary();
  const add = useAddGuardrail();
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
    const built = buildCards(entries ?? [], feed.data?.suggestions ?? []);
    for (const card of built) {
      if (card.shelf === null) seen.current.set(card.key, card);
    }
    const keys = new Set(built.map((card) => card.key));
    const kept = [...seen.current.values()].filter(
      (card) => !keys.has(card.key) && stayForYou.has(card.key),
    );
    return [...kept, ...built];
  }, [entries, feed.data, stayForYou]);

  const guardrailOf = (card: LibraryCard): Guardrail | null => {
    const id = added.get(card.key);
    return (
      (id ? byId.get(id) : undefined) ??
      (card.entry ? byMatcherId.get(card.entry.id) : undefined) ??
      null
    );
  };
  const isPending = (card: LibraryCard): boolean => pending.has(card.key);
  const forYou = (card: LibraryCard): boolean =>
    card.suggestion !== null || stayForYou.has(card.key);

  const onAdd = (card: LibraryCard): void => {
    if (pending.has(card.key)) return;
    setPending((prev) => new Set(prev).add(card.key));
    if (forYou(card)) setStayForYou((prev) => new Set(prev).add(card.key));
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
      .finally(() =>
        setPending((prev) => {
          const next = new Set(prev);
          next.delete(card.key);
          return next;
        }),
      );
  };

  const forYouCards = cards.filter(forYou);
  const options = [
    { key: "for-you", label: FOR_YOU_LABEL, count: forYouCards.length },
    ...LIBRARY_SHELVES.map((shelf) => ({
      key: shelf,
      label: SHELF_LABEL[shelf],
      count: cards.filter((card) => card.shelf === shelf).length,
    })),
  ].filter((option) => option.count > 0);

  const inFilter = (card: LibraryCard): boolean =>
    filter === "all" ||
    (filter === "for-you" ? forYou(card) : card.shelf === filter);
  const shown = cards.filter((card) => inFilter(card) && matches(card, query));
  const opened = cards.find((card) => card.key === openKey) ?? null;

  // Groups only while browsing everything. A category or a search is a
  // question with one answer, so it gets every matching row, uncollapsed.
  const browsing = filter === "all" && query.trim() === "";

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
      rows: cards.filter((card) => card.shelf === shelf && !forYou(card)),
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
  // One row opens what Suggested for you holds back and every shelf: two
  // "more" rows stacked one over the other read as the same control twice.
  const suggestedCount = forYouGroup?.rows.length ?? 0;
  const foldedCount =
    shelfGroups.reduce((sum, group) => sum + group.rows.length, 0) +
    // The same test `GroupBody` folds by: it never hides a single row.
    (suggestedCount > GROUP_PREVIEW + 1 ? suggestedCount - GROUP_PREVIEW : 0);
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
      guardrail={guardrailOf(card)}
      pending={isPending(card)}
      onAdd={() => onAdd(card)}
      onOpen={() => setOpenKey(card.key)}
    />
  );

  const noun = (n: number): string => (n === 1 ? "command" : "commands");
  const countLine = browsing
    ? `${cards.length} ${noun(cards.length)}`
    : `${shown.length} of ${cards.length} ${noun(cards.length)}`;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={headingId} className={sectionTitleClass}>
          Library
        </h2>
        <p className="text-xs text-text-tertiary">
          Ready-made guardrails, and the ones {OWN_RULES} and repos ask for. Add
          one and it blocks from each machine&apos;s next sync.
        </p>
      </div>
      <LibraryToolbar
        query={query}
        onQueryChange={setQuery}
        placeholder="Search commands"
        inputType="search"
        filters={
          <>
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
            {entries !== undefined ? (
              <span className="ml-auto pl-2 text-xs tabular-nums text-text-tertiary">
                {countLine}
              </span>
            ) : null}
          </>
        }
      />
      <div className="empty:hidden">
        <DraftingNote feed={feed} />
      </div>

      {/* A failed read says so rather than leaving the skeleton spinning. */}
      {entries === undefined && libraryFailed ? (
        <LoadError
          what="the guardrail library"
          onRetry={() => refetchLibrary()}
          retrying={libraryFetching}
        />
      ) : entries === undefined ? (
        <LibrarySkeleton />
      ) : (
        <LibraryTableFrame>
          {shown.length === 0 ? (
            <tbody>
              <tr>
                <td colSpan={4} className="px-6 py-10 text-center">
                  <div className="flex flex-col items-center gap-2">
                    <p className="text-sm text-text-secondary">
                      {query.trim() === ""
                        ? "Nothing on this shelf."
                        : `Nothing here matches “${query.trim()}”.`}
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                      }}
                    >
                      Show everything
                    </Button>
                  </div>
                </td>
              </tr>
            </tbody>
          ) : browsing && shelvesFolded ? (
            <>
              <GroupBody
                group={forYouGroup}
                expanded={shelvesOpen}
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
            <tbody>{shown.map(renderRow)}</tbody>
          )}
        </LibraryTableFrame>
      )}

      {opened ? (
        <CardSheet
          key={opened.key}
          card={opened}
          guardrail={guardrailOf(opened)}
          pending={isPending(opened)}
          onAdd={() => onAdd(opened)}
          onOpenChange={(open) => {
            if (!open) setOpenKey(null);
          }}
        />
      ) : null}
    </section>
  );
}
