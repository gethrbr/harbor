/**
 * Claude memory notes by kind. Each note's frontmatter says what it is: a
 * correction the person gave (`feedback`), project status that goes stale
 * (`project`), a pointer (`reference`), or who they are (`user`). Knowledge
 * filters by it, and the row and the rule panel say it.
 *
 * The filter is a stock shadcn DropdownMenu on a Button, in the list's chip
 * style; the row and the panel header put the kind's word in their Badge.
 */
import { ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type KnowledgeItem,
  MEMORY_TYPES,
  type MemoryType,
} from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { PAGE_TAB_COUNT, pageTabClass } from "./page-frame";

/** A kind's name for a group of notes: the filter's options and the topic the server gives them. */
export const MEMORY_KIND_LABEL: Record<MemoryType, string> = {
  feedback: "Corrections",
  project: "Project memories",
  reference: "References",
  user: "About you",
};

/** One note's kind, on its row and in its panel. */
export const MEMORY_KIND_ONE: Record<MemoryType, string> = {
  feedback: "Correction",
  project: "Project memory",
  reference: "Reference",
  user: "About you",
};

/**
 * What each kind is, in the rule panel. Who reads it is the panel's "Who can
 * see it": a correction only one agent reads is not yet one every agent uses.
 */
const MEMORY_KIND_MEANS: Record<MemoryType, string> = {
  feedback: "Something you corrected. It stays true, so it is worth a rule.",
  project: "Where some work stood. It goes out of date in weeks.",
  reference: "Where to find something.",
  user: "Who you are and how you work.",
};

/** The filter's order: what is worth keeping first. */
const ORDER: readonly MemoryType[] = [
  "feedback",
  "project",
  "reference",
  "user",
];

const PARAM = "note";

/**
 * A tab of Memory: one of Claude's four kinds, or `other` ("No kind") for every note
 * without one (Codex's notes, a Claude note with no `type:`, a MEMORY.md
 * index line), so the tabs add up to the whole list.
 */
export type MemoryKindKey = MemoryType | "other";

export const OTHER_KIND = "other";

/**
 * The tabs' names, "No kind" last. Not "Other": a new user read that as
 * nothing (fresh-eyes test, 12-07, F15).
 */
export const MEMORY_TAB_LABEL: Record<MemoryKindKey, string> = {
  ...MEMORY_KIND_LABEL,
  other: "No kind",
};

/**
 * One plain line per tab: what that kind of note is. The tab's hover says it,
 * and the page head says it for the tab picked, so a name like "References"
 * never stands alone (F15).
 */
export const MEMORY_TAB_HINT: Record<MemoryKindKey | "all", string> = {
  all: "Every memory your agents saved on their own.",
  feedback:
    "Things you told an agent to do differently. They stay true, so each is worth a rule.",
  project: "Where some work stood. They go out of date in weeks.",
  reference: "Where to find something: a link, a file, a dashboard.",
  user: "Who you are and how you like to work.",
  other:
    "Memories saved without a kind, such as Codex's memories and the lines of a MEMORY.md index.",
};

/** The URL keeps the kind: `?note=feedback`, `?note=other`. Null when no kind is picked. */
export function memoryKindFrom(params: URLSearchParams): MemoryKindKey | null {
  const said = params.get(PARAM);
  if (said === OTHER_KIND) return OTHER_KIND;
  return MEMORY_TYPES.find((type) => type === said) ?? null;
}

/** The params with `kind` picked, or with none. */
export function withMemoryKind(
  params: URLSearchParams,
  kind: MemoryKindKey | null,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (kind === null) next.delete(PARAM);
  else next.set(PARAM, kind);
  return next;
}

/** Whether the item passes the kind filter: every item with none picked. */
export function inMemoryKind(
  item: Pick<KnowledgeItem, "memoryType">,
  kind: MemoryKindKey | null,
): boolean {
  if (kind === OTHER_KIND) return item.memoryType === undefined;
  return kind === null || item.memoryType === kind;
}

/** How many notes of each kind, for the filter. */
export function memoryKindCounts(
  items: readonly Pick<KnowledgeItem, "memoryType">[],
): Record<MemoryType, number> {
  const counts: Record<MemoryType, number> = {
    feedback: 0,
    project: 0,
    reference: 0,
    user: 0,
  };
  for (const item of items) {
    if (item.memoryType !== undefined) counts[item.memoryType] += 1;
  }
  return counts;
}

/**
 * Memory's tabs, in order, each with its count: All, the four kinds, then
 * Other for notes without one. The counts add up to All. A kind with no
 * notes is left out unless it is the one picked (an old link).
 */
export function memoryTabs(
  items: readonly Pick<KnowledgeItem, "memoryType">[],
  value: MemoryKindKey | null,
): { kind: MemoryKindKey | null; label: string; count: number }[] {
  const counts = memoryKindCounts(items);
  const other = items.filter((i) => i.memoryType === undefined).length;
  const kinds: { kind: MemoryKindKey; count: number }[] = [
    ...ORDER.map((kind) => ({ kind, count: counts[kind] })),
    { kind: OTHER_KIND, count: other },
  ];
  return [
    { kind: null, label: "All", count: items.length },
    ...kinds
      .filter((k) => k.count > 0 || k.kind === value)
      .map((k) => ({
        kind: k.kind,
        label: MEMORY_TAB_LABEL[k.kind],
        count: k.count,
      })),
  ];
}

/**
 * Memory's kind tabs: Linear's view pills (stock shadcn Buttons, pressed for
 * the one shown), each with its count.
 */
export function MemoryKindTabs({
  items,
  value,
  onChange,
}: {
  items: readonly Pick<KnowledgeItem, "memoryType">[];
  value: MemoryKindKey | null;
  onChange: (kind: MemoryKindKey | null) => void;
}): React.ReactElement {
  return (
    // Segmented tabs (the mock's `as__tabs`) on the Notes line.
    <TooltipProvider delayDuration={300}>
      {/* Drawn inside the page's tab row (`PageTabRow`), as its tabs. */}
      <div className="contents">
        {memoryTabs(items, value).map((tab) => {
          const on = tab.kind === value;
          return (
            <Tooltip key={tab.kind ?? "all"}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-pressed={on}
                  onClick={() => onChange(tab.kind)}
                  className={pageTabClass(on)}
                >
                  {tab.label}{" "}
                  <span className={PAGE_TAB_COUNT}>
                    {tab.count.toLocaleString("en-US")}
                  </span>
                </button>
              </TooltipTrigger>
              <TooltipContent className="max-w-[280px]">
                {MEMORY_TAB_HINT[tab.kind ?? "all"]}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </TooltipProvider>
  );
}

/** The list's chip: Linear's view tab on shadcn's Button, as the other filters. */
const CHIP =
  "h-7 flex-none gap-1.5 whitespace-nowrap rounded-full border-0 px-2.5 text-xs font-medium shadow-none";
const CHIP_ON =
  "bg-neutral-200 text-text-primary hover:bg-neutral-200 hover:text-text-primary";
const CHIP_OFF =
  "bg-muted text-text-tertiary hover:bg-neutral-200/70 hover:text-text-secondary";

/**
 * The Notes filter: one chip whose menu lists each kind with its count.
 * Nothing when no item has a kind, unless one is picked (an old link), so
 * the empty list still says what is filtered.
 */
export function MemoryKindFilter({
  items,
  value,
  onChange,
}: {
  items: readonly Pick<KnowledgeItem, "memoryType">[];
  value: MemoryKindKey | null;
  onChange: (kind: MemoryKindKey | null) => void;
}): React.ReactElement | null {
  const counts = memoryKindCounts(items);
  const shown = ORDER.filter((kind) => counts[kind] > 0 || kind === value);
  if (shown.length === 0) return null;
  const valueCount =
    value === OTHER_KIND
      ? items.filter((i) => i.memoryType === undefined).length
      : value
        ? counts[value]
        : 0;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={value !== null}
          className={cn(CHIP, value ? CHIP_ON : CHIP_OFF)}
        >
          {value ? MEMORY_TAB_LABEL[value] : "Memory"}{" "}
          {value && (
            <span className="font-normal tabular-nums text-text-secondary">
              {valueCount}
            </span>
          )}
          <ChevronDown aria-hidden className="size-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[200px]">
        {shown.map((kind) => (
          <DropdownMenuItem
            key={kind}
            onSelect={() => onChange(kind)}
            className="flex justify-between gap-4"
          >
            {MEMORY_KIND_LABEL[kind]}
            <span className="tabular-nums text-text-tertiary">
              {counts[kind]}
            </span>
          </DropdownMenuItem>
        ))}
        {value && (
          <DropdownMenuItem
            onSelect={() => onChange(null)}
            className="text-text-tertiary"
          >
            Any memory
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The row's kind word for a memory note ("Correction"), or null for any other item. */
export function memoryKindWord(
  item: Pick<KnowledgeItem, "memoryType">,
): string | null {
  return item.memoryType === undefined
    ? null
    : MEMORY_KIND_ONE[item.memoryType];
}

/**
 * The rule panel's lines for a memory note, under its words: what its kind
 * means, and that Claude never sees it listed when MEMORY.md does not link
 * to it. Nothing for any other item. The panel's header Badge says the kind
 * (`memoryKindWord`).
 */
export function MemoryKindDetail({
  item,
}: {
  item: Pick<KnowledgeItem, "memoryType" | "indexed">;
}): React.ReactElement | null {
  if (item.memoryType === undefined && item.indexed !== false) return null;
  return (
    <div className="mt-3 flex flex-col gap-1 text-xs text-text-tertiary">
      {item.memoryType !== undefined && (
        <p>{MEMORY_KIND_MEANS[item.memoryType]}</p>
      )}
      {item.indexed === false && (
        <p>
          MEMORY.md does not link to this memory, so Claude never sees it
          listed.
        </p>
      )}
    </div>
  );
}
