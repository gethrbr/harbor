/**
 * The small pieces every knowledge-manager screen shares: the agent mark, the
 * kind tile, the reach Badge and the page bar. Tags and chips are shadcn
 * Badges, folds are Collapsibles, meters are Progress bars and loading is
 * Skeletons (KM_LOOK_SPEC, "Built from shadcn, every control").
 */
import { useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  ArrowRight,
  ChevronRight,
  Check,
  CircleAlert,
  CircleDot,
  CircleX,
  Clock,
  Copy,
  EyeOff,
  Gauge,
  Minus,
  PenLine,
  Plug,
  Scissors,
  Share2,
  Shield,
  ShieldBan,
  ShieldQuestion,
  Trash2,
  type LucideIcon,
} from "lucide-react";

import {
  HeaderActions,
  HeaderCrumb,
} from "@/components/navigation/header-slots";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import type {
  AgentId,
  FindingKind,
  FindingOption,
} from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";
import { usePublishBreadcrumbLabel } from "@/stores/breadcrumb";

import { AgentLogo } from "./agent-logo";
import { ListSkeleton } from "./list-skeleton";
import {
  AGENTS,
  kindTone,
  optionMeaning,
  type KindTone,
  type OptionMeaning,
  type ReachShape,
} from "./model";

export const KIND_ICONS: Record<FindingKind, LucideIcon> = {
  broken: Shield,
  cost: Gauge,
  conflict: CircleAlert,
  share: ArrowRight,
  double: Copy,
  stale: Clock,
  "memory-stale": CircleDot,
  "memory-old": Clock,
  "memory-unlisted": EyeOff,
  missed: EyeOff,
  cut: Scissors,
  unused: Trash2,
  "dead-end": CircleX,
  learned: Check,
  "plugin-unused": Plug,
};

/**
 * The keyboard focus ring for a row that is itself the control (a list row,
 * a choice row). Everything else is a shadcn Button with its own ring.
 */
export const KM_FOCUS =
  "outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The kind's one status mark: the icon's colour, never a filled tile. Only a
 * rule agents keep breaking is amber; the rest are grey.
 */
const TONE_CLASS: Record<KindTone, string> = {
  hold: "text-status-warning",
  plain: "text-text-tertiary",
};

/** The 14px icon that says what kind of decision it is, as Linear's status icon. */
export function KindTile({
  kind,
  className,
}: {
  kind: FindingKind;
  className?: string;
}): React.ReactElement {
  const Icon = KIND_ICONS[kind];
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-3.5 flex-none place-items-center",
        TONE_CLASS[kindTone(kind)],
        className,
      )}
    >
      <Icon className="size-3.5" strokeWidth={2} />
    </span>
  );
}

/**
 * Each meaning's mark is grey: the icon's shape says what a choice does, and
 * colour is kept for status (amber needs a look, green is fine).
 */
const MEANING_CLASS: Record<OptionMeaning, string> = {
  stop: "text-text-secondary",
  ask: "text-text-secondary",
  share: "text-text-secondary",
  plain: "text-text-tertiary",
};

/** Which icon says it: a block is a barred shield, a removal a bin. */
function meaningIcon(
  option: Pick<FindingOption, "id" | "changes">,
  meaning: OptionMeaning,
): LucideIcon {
  if (meaning === "stop") {
    return option.changes.some((c) => c.type === "guardrail")
      ? ShieldBan
      : Trash2;
  }
  if (meaning === "ask") return ShieldQuestion;
  if (meaning === "share") return Share2;
  // "Change nothing" is a dash: an empty ring read as a radio button.
  return option.changes.some((c) => c.type !== "none") ? PenLine : Minus;
}

/**
 * The 14px mark on the left of a choice, its shape saying what the choice
 * does before the person reads it. Always beside the
 * choice's words, never colour alone.
 */
export function OptionMark({
  option,
}: {
  option: Pick<FindingOption, "id" | "changes">;
}): React.ReactElement {
  const meaning = optionMeaning(option);
  const Icon = meaningIcon(option, meaning);
  return (
    <span
      aria-hidden
      data-meaning={meaning}
      className={cn(
        "grid size-3.5 flex-none place-items-center",
        MEANING_CLASS[meaning],
      )}
    >
      <Icon className="size-3.5" strokeWidth={2} />
    </span>
  );
}

/** An agent's (or a source's) two-letter mark. */
export function AgentDot({
  short,
  className,
}: {
  short: string;
  className?: string;
}): React.ReactElement {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-4 flex-none place-items-center rounded-[5px] border border-border bg-muted text-[9.5px] font-semibold text-text-secondary",
        className,
      )}
    >
      {short}
    </span>
  );
}

/**
 * Who gets a rule: a green pill for every agent, an outline for some. With one
 * `agent` ("Claude Code only") the agent's logo leads the words.
 */
export function ReachPill({
  shape,
  label,
  agent,
}: {
  shape: ReachShape;
  label: string;
  agent?: AgentId;
}): React.ReactElement {
  return (
    <Badge
      // Every agent has it: done and shared, so green. Some: a quiet outline.
      variant="outline"
      className={cn(
        "h-[22px] gap-1.5 whitespace-nowrap py-0 font-normal",
        agent ? "pl-[7px] pr-2.5" : "px-2",
        shape === "all"
          ? "border-transparent bg-status-success/15 text-status-success"
          : "border-border text-text-tertiary",
      )}
    >
      {/* The badge's tint says it; no dot (decided 2026-12-09). */}
      {agent ? <AgentLogo id={agent} size={14} /> : null}
      {label}
    </Badge>
  );
}

/**
 * The page's name in the shell's 44px toolbar (the breadcrumb), its count or
 * short note beside it in tertiary, and the page's controls on the right.
 */
export function PageBar({
  title,
  sub,
  actions,
}: {
  title: string;
  sub?: string;
  actions?: React.ReactNode;
}): React.ReactElement {
  usePublishBreadcrumbLabel(title);
  return (
    <>
      {sub && (
        <HeaderCrumb>
          <span className="ml-2 truncate text-sm font-medium tabular-nums text-text-tertiary">
            {sub}
          </span>
        </HeaderCrumb>
      )}
      {actions && <HeaderActions>{actions}</HeaderActions>}
    </>
  );
}

/** A thin bar out of a whole, for "used" and coverage. */
export function Meter({
  percent,
  tone = "plain",
  className,
}: {
  percent: number;
  tone?: "plain" | "full" | "bad";
  className?: string;
}): React.ReactElement {
  return (
    <Progress
      value={Math.max(0, Math.min(100, percent))}
      className={cn(
        "h-1.5 bg-muted [&>div]:rounded-full",
        tone === "full" && "[&>div]:bg-status-success",
        tone === "bad" && "[&>div]:bg-status-danger",
        tone === "plain" && "[&>div]:bg-text-tertiary",
        className,
      )}
    />
  );
}

/**
 * What a screen shows while its first read is on the way: the page's own
 * frame and list, as quiet bars on its columns, so nothing jumps when it
 * lands (`list-skeleton.tsx`).
 */
export function Loading({
  what,
  cols,
  toolbar,
}: {
  what: string;
  /** The list's `grid-cols-[...]`, so the bars sit on its columns. */
  cols?: string;
  /** False on a page with no toolbar row. */
  toolbar?: boolean;
}): React.ReactElement {
  return <ListSkeleton what={what} cols={cols} toolbar={toolbar} />;
}

/**
 * The quiet "Show details" line: the technical part (files, lines, how it was
 * checked) stays folded until asked for.
 */
export function Details({
  label = "Show details",
  children,
  className,
}: {
  label?: string;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={className}>
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 h-6 gap-1 px-2 text-xs text-text-tertiary"
        >
          <ChevronRight
            aria-hidden
            className={cn(
              "transition-transform duration-200 ease-apple",
              open && "rotate-90",
            )}
          />
          {open ? "Hide details" : label}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 animate-in fade-in-0 slide-in-from-top-1 duration-200">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * A number that ticks: when it changes, the old one slides out and the new
 * one slides in. Under reduced motion it simply changes.
 */
export function TickNumber({ value }: { value: number }): React.ReactElement {
  const reduced = useReducedMotion();
  return (
    <span className="relative inline-flex overflow-hidden align-bottom tabular-nums">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          initial={reduced ? false : { y: "-100%", opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={reduced ? { opacity: 0 } : { y: "100%", opacity: 0 }}
          transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

/**
 * Harbor's warm signature: the harbour-light gold of the Review queue pill
 * (app.css `--badge-queue`), cleared for words in both themes. Harbor's own
 * brand mark only; never a meaning (green is done, amber is attention).
 */
export const KM_WARM =
  "border-badge-queue-foreground/30 bg-badge-queue text-badge-queue-foreground";

/**
 * A quiet neutral tag beside a choice, such as "Suggested": a word, no
 * colour. The className for an outline `Badge`.
 */
export const KM_TAG = "border-border bg-card font-normal text-text-tertiary";

/** How a helper chip reads: knows it, misses it, or has just been brought into line. */
export type ChipTone = "knows" | "misses" | "agrees";

/** Grey knows it, amber (attention) misses it, green has just been brought into line. */
const CHIP_TONE: Record<ChipTone, string> = {
  knows: "border-border bg-card text-text-secondary",
  misses:
    "border-dashed border-status-warning/60 bg-transparent text-status-warning",
  agrees: "border-status-success/40 text-status-success",
};

/**
 * A small row of helper chips: who knows a rule, or who misses it. The words
 * are the helpers' names, so the row reads without a sentence around it.
 */
export function HelperChips({
  ids,
  tone = "knows",
  className,
}: {
  ids: readonly AgentId[];
  tone?: ChipTone;
  className?: string;
}): React.ReactElement {
  return (
    <span className={cn("inline-flex flex-wrap gap-1", className)}>
      {ids.map((id) => (
        <Badge
          key={id}
          variant="outline"
          title={
            tone === "misses"
              ? `${AGENTS[id].name} does not know this`
              : AGENTS[id].name
          }
          className={cn(
            "h-[22px] gap-1 px-2 py-0 text-2xs font-normal transition-colors duration-300",
            CHIP_TONE[tone],
          )}
        >
          <AgentLogo id={id} size={14} />
          {AGENTS[id].name}
        </Badge>
      ))}
    </span>
  );
}

/**
 * Harbor's house mark, drawn in the current colour, for calm empty and all-clear states.
 * The path is `assets/logo.tsx`'s, moved so the circle's centre is the origin; the circle
 * has radius 345, so the box is the whole circle. A smaller box cut the mark's top off.
 */
export function HarbourMark({
  className,
}: {
  className?: string;
}): React.ReactElement {
  return (
    <svg
      aria-hidden
      viewBox="-345 -345 690 690"
      className={cn("size-10", className)}
      fill="currentColor"
      fillRule="evenodd"
    >
      <path d="M244.50 243.40L244.50 47.49A10 10 0 0 0 238.70 38.42L3.36 -70.54A8 8 0 0 0 -3.36 -70.54L-238.70 38.42A10 10 0 0 0 -244.50 47.49L-244.50 243.40A345 345 0 1 1 244.50 243.40ZM-3.79 -218.86A8 8 0 0 1 3.79 -218.86L185.89 -120.89A10 10 0 0 1 191.15 -112.09L191.15 -3.60L124.40 -34.50L124.40 -65.42A3 3 0 0 0 122.79 -68.08L0.93 -131.82A2 2 0 0 0 -0.93 -131.82L-122.79 -68.08A3 3 0 0 0 -124.40 -65.42L-124.40 -34.50L-191.15 -3.60L-191.15 -112.09A10 10 0 0 1 -185.89 -120.89ZM-172.45 298.81L-172.45 93.66A3 3 0 0 1 -170.71 90.94L-0.84 12.29A2 2 0 0 1 0.84 12.29L170.71 90.94A3 3 0 0 1 172.45 93.66L172.45 298.81A345 345 0 0 1 -172.45 298.81Z" />
    </svg>
  );
}
