/**
 * Needs you: the things to fix, one decision at a time, with its evidence and
 * two or three choices (plan, section 4). It is the top of Overview, the
 * app's one first screen; `/needs` opens Overview, keeping its query, so old
 * links and the app's `?finding=` deep links still land on their card.
 *
 * The queue keeps decided cards, struck through, so the person sees what they
 * just did. Keys: 1 2 3 choose, J K move, Enter applies, S skips, ⌘Z (in the
 * layout) takes the last one back.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  AnimatePresence,
  motion,
  type MotionProps,
  useReducedMotion,
} from "framer-motion";
import { Check } from "lucide-react";
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import {
  CancelledError,
  DecisionError,
  useApplyDecision,
  useSkipFinding,
} from "@/components/km/api";
import {
  harborBridge,
  OPEN_IN_APP,
  OPEN_IN_APP_HINT,
} from "@/components/km/bridge";
import { LockedHint } from "@/components/km/locked-hint";
import {
  describeChanges,
  isSolo,
  keptLine,
  attemptsLine,
  attemptsOf,
  type Attempt,
  isSkillsCard,
  kindLabel,
  nowSays,
  optionWritesFiles,
  plainWords,
  reachOf,
  reposOf,
  shortPath,
  suggestedIndex,
  soloName,
} from "@/components/km/model";
import {
  type OverviewCard,
  harmRank,
  overviewCards,
  overviewVerdict,
  shortActionLabel,
} from "@/components/km/overview-lines";
import { LIST_ROW_OPEN, PageScroll } from "@/components/km/page-frame";
import {
  PANE_ACTION,
  PANE_GUTTER,
  PaneBadge,
  PaneBody,
  PaneFooter,
  PaneHead,
  PaneShell,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import {
  AgentDot,
  Details,
  KindTile,
  HelperChips,
  KM_FOCUS,
  KM_TAG,
  OptionMark,
  ReachPill,
} from "@/components/km/parts";
import { fileWhere, KM_NAMES, KM_PATHS } from "@/components/km/paths";
import {
  type Applied,
  DECISION_TOAST_SPOT,
  statusOf,
  undoDecision,
  undoLastDecision,
  useDecisions,
} from "@/components/km/session-store";
import { SidePaneSlot } from "@/components/km/side-pane";
import {
  needsFixCommand,
  needsSkipCommand,
  TerminalLine,
} from "@/components/km/terminal-line";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { toastApiError, toastError } from "@/lib/api/error-toast";
import type {
  AgentId,
  Finding,
  FindingEvidence,
  FindingOption,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { CONTEXT_REVIEW_PATH } from "@/lib/constants/routes";
import { isOverlayOpen, isPlainKeyContext } from "@/lib/keyboard";
import { shortcut, thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

/** `/needs` is the top of Overview now: the old address opens it, query kept. */
export default function NeedsRedirect(): React.ReactElement {
  const { search } = useLocation();
  return <Navigate replace to={`${KM_PATHS.overview}${search}`} />;
}

/** How many groups the list shows before it folds the rest behind one button. */
const GROUPS_SHOWN = 10;

/** The option that asks which rules to send (plan, section 7: it needs `itemIds`). */
const PICK = "pick";

/** The rules a finding's evidence names, matched to their items by file and line. */
function evidenceItems(
  finding: Finding,
  items: readonly KnowledgeItemView[],
): (KnowledgeItemView | null)[] {
  return finding.evidence.map(
    (e) =>
      items.find(
        (i) =>
          e.path !== null &&
          i.source.path === e.path &&
          i.source.line === e.line,
      ) ?? null,
  );
}

/** The Guardrails screen, where a blocked command is listed. */
const GUARDRAILS_PATH = "/guardrails";

/** One group of the queue: the cards of one kind, as the queue names it. */
interface QueueGroup {
  key: string;
  kind: Finding["kind"];
  label: string;
  findings: Finding[];
}

/**
 * The queue's order: kinds grouped, most harmful first, the order the cards
 * show (`overviewCards`); a tie keeps where its first finding stood. The
 * unused-skills card is a group of its own, named for what it is.
 */
function groupByKind(findings: readonly Finding[]): QueueGroup[] {
  const groups = new Map<string, QueueGroup>();
  for (const finding of findings) {
    const key = isSkillsCard(finding) ? "skills" : finding.kind;
    const group = groups.get(key);
    if (group) group.findings.push(finding);
    else
      groups.set(key, {
        key,
        kind: finding.kind,
        label: kindLabel(finding),
        findings: [finding],
      });
  }
  return [...groups.values()].sort(
    (a, b) => harmRank(a.kind) - harmRank(b.kind),
  );
}

/** The SKILL.md paths of the unused-skills card, which its picks are made of. */
function skillPaths(finding: Finding): string[] {
  return finding.evidence.flatMap((e) => (e.path ? [e.path] : []));
}

/** Whether a choice blocks or asks before a command, so Guardrails lists it. */
function makesGuardrail(option: FindingOption | undefined): boolean {
  return option?.changes.some((c) => c.type === "guardrail") ?? false;
}

/**
 * Needs you as Overview draws it: the queue on top of the page, whatever the
 * page puts `below` it, and the open card in a pane on the right that the
 * person can drag wider. With nothing to fix it is one calm line, no pane.
 */
export function NeedsYou({
  findings,
  items,
  agents,
  learned = 0,
  missingAgents = 0,
  top,
  below,
}: {
  findings: Finding[];
  items: KnowledgeItemView[];
  agents: AgentId[];
  /** What Harbor learned in sessions, waiting in `/review`: one card when any. */
  learned?: number;
  /** Agents that miss rules the others get, from the table below. */
  missingAgents?: number;
  /** What sits above the list: the agents at a glance. */
  top?: React.ReactNode;
  below?: React.ReactNode;
}): React.ReactElement {
  const repoIds = useMemo(() => reposOf(items), [items]);
  const solo = isSolo(agents);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const done = useDecisions((s) => s.done);
  const applied = useDecisions((s) => s.applied);
  const markDone = useDecisions((s) => s.markDone);
  const apply = useApplyDecision();
  const skipFinding = useSkipFinding();

  // Decided ones stay in the queue, struck through. The list is in grouped
  // order, so J, K and the index match what is on screen.
  const groups = useMemo(
    () => groupByKind(findings.filter((f) => f.status !== "skipped")),
    [findings],
  );
  const list = useMemo(() => groups.flatMap((g) => g.findings), [groups]);
  const open = list.filter((f) => statusOf(f, done) === "open");

  const [index, setIndex] = useState(() => {
    const wanted = searchParams.get("finding");
    const at = wanted ? list.findIndex((f) => f.id === wanted) : -1;
    if (at >= 0) return at;
    const firstOpen = list.findIndex((f) => statusOf(f, done) === "open");
    return Math.max(0, firstOpen);
  });
  // A `?finding=` link followed while the page is open (an agent row's
  // "Give Cursor what it misses") moves to that card too.
  const wanted = searchParams.get("finding");
  const [seenWanted, setSeenWanted] = useState(wanted);
  // The pane opens on a card the person picks, or one a link names; the
  // page itself leads with the verdict and the cards.
  const [paneOpen, setPaneOpen] = useState(() => wanted !== null);
  if (wanted !== seenWanted) {
    setSeenWanted(wanted);
    const at = wanted ? list.findIndex((f) => f.id === wanted) : -1;
    if (at >= 0) {
      setIndex(at);
      setPaneOpen(true);
    }
  }
  const [choices, setChoices] = useState<Record<string, number>>({});
  const [picks, setPicks] = useState<Record<string, ReadonlySet<string>>>({});
  // How many needed you when the screen opened, for the all-clear's before and after.
  const [openAtStart] = useState(
    () => findings.filter((f) => f.status === "open").length,
  );
  // The short "fix moment" after a disagreement is settled, before the next card.
  const [moment, setMoment] = useState<{
    finding: Finding;
    kept: number;
    option: FindingOption;
    next: number;
  } | null>(null);
  const [allShown, setAllShown] = useState(false);

  const current = list[Math.min(index, list.length - 1)];
  const currentOpen = current ? statusOf(current, done) === "open" : false;
  const choice = current ? (choices[current.id] ?? suggestedIndex(current)) : 0;
  // The unused-skills card starts with every skill picked.
  const skillPicks = (finding: Finding): ReadonlySet<string> =>
    picks[finding.id] ?? new Set(skillPaths(finding));

  const nextOpenAfter = (from: number, skipId: string): number => {
    const after = list.findIndex(
      (f, i) => i > from && f.id !== skipId && statusOf(f, done) === "open",
    );
    if (after >= 0) return after;
    const any = list.findIndex(
      (f) => f.id !== skipId && statusOf(f, done) === "open",
    );
    return any >= 0 ? any : from;
  };

  /** Applies one finding's choice, from its card in the pane or on the page. */
  const applyChoice = (target: Finding, at: number): void => {
    if (statusOf(target, done) !== "open" || apply.isPending) return;
    const option = target.options[at];
    if (!option) return;
    const from = list.indexOf(target);
    // A file to fix by hand: open it and decide nothing, so the card stays.
    if (option.open !== undefined) {
      const bridge = harborBridge();
      if (!bridge) {
        toastError(
          OPEN_IN_APP,
          "Opening a file needs the Harbor desktop app. Open it to do this.",
        );
        return;
      }
      bridge.openPath(option.open);
      return;
    }
    if (optionWritesFiles(option) && !harborBridge()) {
      toastError(OPEN_IN_APP, OPEN_IN_APP_HINT);
      return;
    }
    let picked = option.id === PICK ? [...(picks[target.id] ?? [])] : null;
    if (picked && picked.length === 0) {
      toastError(
        "Pick at least one rule",
        "Tick the rules to send, then press Send these.",
      );
      return;
    }
    // The unused-skills card changes only the skills ticked; all of them
    // ticked is the whole card.
    if (option.changes.some((c) => c.type === "skill-setting")) {
      const chosen = skillPicks(target);
      if (chosen.size === 0) {
        toastError(
          "Pick at least one skill",
          "Tick the skills to change, then choose again.",
        );
        return;
      }
      picked = chosen.size === skillPaths(target).length ? null : [...chosen];
    }
    apply.mutate(
      picked
        ? { finding: target, option, itemIds: picked }
        : { finding: target, option },
      {
        onSuccess: (outcome) => {
          markDone({
            findingId: target.id,
            historyId: outcome.historyId,
            label: option.label,
            wroteFiles: outcome.wroteFiles,
          });
          // One toast at a time: each decision replaces the last one's. A
          // block or an ask is listed in Guardrails, so the toast links there.
          toast.success("Done", {
            ...DECISION_TOAST_SPOT,
            description: `You chose: ${option.label}`,
            action: {
              label: `Undo ${shortcut("Z")}`,
              onClick: () => void undoLastDecision(),
            },
            ...(makesGuardrail(option)
              ? {
                  cancel: {
                    label: `See it in ${KM_NAMES.blocked}`,
                    onClick: () => void navigate(GUARDRAILS_PATH),
                  },
                }
              : {}),
          });
          const next = nextOpenAfter(from, target.id);
          const kept =
            target.kind === "conflict" ? keptLine(target, option) : -1;
          if (kept >= 0) {
            setMoment({ finding: target, kept, option, next });
            return;
          }
          setIndex(next);
        },
        onError: (error) => {
          // Cancel in the diff dialog is the person's choice: no error toast.
          if (error instanceof CancelledError) return;
          if (error instanceof DecisionError) {
            toastError("That choice was not applied", error.message);
            return;
          }
          toastApiError("That choice was not applied", error, "km decision");
        },
      },
    );
  };

  const runApply = (): void => {
    if (current && currentOpen) applyChoice(current, choice);
  };

  /** Opens a finding's card in the pane. */
  const openCard = (finding: Finding): void => {
    const at = list.indexOf(finding);
    if (at >= 0) setIndex(at);
    setPaneOpen(true);
  };

  /** Moves on without deciding: from a decided card to the next open one. */
  const moveOn = (): void => {
    if (!current) return;
    setIndex(nextOpenAfter(index, current.id));
  };

  // A card Undo put back: the pane opens on it once the list has it again.
  const [backOn, setBackOn] = useState<string | null>(null);
  if (backOn !== null) {
    const at = list.findIndex((f) => f.id === backOn);
    if (at >= 0) {
      setBackOn(null);
      setIndex(at);
      setPaneOpen(true);
    }
  }

  /**
   * Skip takes a card off the list on the server, so it stays off after a
   * reload or a rescan until the rules it is about change. From the pane it
   * is the open card; from the list, the card's own Skip (decided
   * 2026-12-09: every card on the list can be dismissed). The toast's Undo puts it back.
   */
  const skipCard = (target: Finding): void => {
    if (statusOf(target, done) !== "open" || skipFinding.isPending) return;
    const from = list.indexOf(target);
    const before = index;
    if (current?.id === target.id) {
      const next = nextOpenAfter(from, target.id);
      // The card leaves the list, so every card after it moves up one.
      setIndex(next > from ? next - 1 : next);
    } else if (from >= 0 && from < index) {
      // A card above the open one leaves: the open one moves up one.
      setIndex(index - 1);
    }
    skipFinding.mutate(
      { findingId: target.id, skipped: true },
      {
        onSuccess: () => {
          toast.success("Skipped", {
            ...DECISION_TOAST_SPOT,
            description: target.short,
            action: {
              label: "Undo",
              onClick: () =>
                skipFinding.mutate(
                  { findingId: target.id, skipped: false },
                  {
                    onSuccess: () => setBackOn(target.id),
                    onError: (error) =>
                      toastApiError(
                        "That card was not put back",
                        error,
                        "km unskip",
                      ),
                  },
                ),
            },
          });
        },
        onError: (error) => {
          setIndex(before);
          toastApiError("That card was not skipped", error, "km skip");
        },
      },
    );
  };

  const skip = (): void => {
    if (current && currentOpen) skipCard(current);
  };

  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      if (!isPlainKeyContext(event) || isOverlayOpen()) return;
      // The keys work the card in the pane; with no pane, none apply.
      if (!paneOpen) return;
      if (event.key === "Escape") {
        setPaneOpen(false);
        return;
      }
      const target = event.target instanceof HTMLElement ? event.target : null;
      const key = event.key;
      if (current && currentOpen && ["1", "2", "3"].includes(key)) {
        const at = Number(key) - 1;
        if (current.options[at]) {
          event.preventDefault();
          setChoices((c) => ({ ...c, [current.id]: at }));
        }
        return;
      }
      if (key === "j" || key === "J" || key === "ArrowDown") {
        event.preventDefault();
        setIndex((i) => Math.min(list.length - 1, i + 1));
        return;
      }
      if (key === "k" || key === "K" || key === "ArrowUp") {
        event.preventDefault();
        setIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (key === "Enter") {
        // A chosen option applies, as Enter does from the page. Any other
        // button or link answers Enter itself.
        const onOption = target?.closest('[role="radio"]') != null;
        if (!onOption && target?.closest("button, a")) return;
        event.preventDefault();
        runApply();
        return;
      }
      if (key === "s" || key === "S") {
        event.preventDefault();
        skip();
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  });

  // Stable, so the pane keeps the one column while it stays open.
  const closePane = useCallback((): void => setPaneOpen(false), []);

  const currentItems = current ? evidenceItems(current, items) : [];
  const togglePick = (itemId: string): void => {
    if (!current) return;
    setPicks((all) => {
      // The skills card starts all ticked, so a first untick keeps the rest.
      const start =
        all[current.id] ?? (isSkillsCard(current) ? skillPaths(current) : []);
      const next = new Set(start);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return { ...all, [current.id]: next };
    });
  };

  // The pane shows once a card is opened, while there is one to decide, the
  // fix moment, or the all-clear after the last one fixed here.
  const paneShown =
    paneOpen && (open.length > 0 || moment !== null || done.size > 0);
  const cards = overviewCards(open, items);
  // Every group shows; only a very long list folds its tail away.
  const shownCards =
    allShown || cards.length <= GROUPS_SHOWN
      ? cards
      : cards.slice(0, GROUPS_SHOWN);
  const hidden = cards.length - shownCards.length;
  // What was fixed here, in the order fixed, each with its own Undo.
  const listed = new Set(list.map((f) => f.id));
  const fixedHere = [...applied.values()].filter(
    (a) => done.has(a.findingId) && listed.has(a.findingId),
  );

  return (
    <>
      <section
        aria-label={KM_NAMES.toFix}
        className="flex min-h-0 min-w-0 flex-col"
      >
        <PageScroll>
          <div className="mx-auto w-full max-w-3xl px-6 py-6">
            {/* Calm header: one clear count and zero noise. */}
            <header className="mb-5">
              <div className="flex items-center gap-2 text-base font-semibold tracking-tight text-text-primary">
                {open.length === 0 && missingAgents === 0 && (
                  <Check
                    aria-hidden
                    className="size-4 flex-none text-status-success"
                  />
                )}
                <span>
                  {noteLine(open, cards.length, missingAgents, agents.length)}
                </span>
              </div>
              {open.length > 0 && (
                <p className="mt-1 text-xs text-text-tertiary">
                  Most urgent first. Click any item to inspect, or fix in one
                  click.
                </p>
              )}
            </header>
            {top}
            {(shownCards.length > 0 || learned > 0 || fixedHere.length > 0) && (
              <div>
                <h2 className="sr-only">Fix first</h2>
                <ul aria-label="Things to fix" className="space-y-2">
                  {fixedHere.map((fixed) => (
                    <FixedRow key={fixed.findingId} fixed={fixed} />
                  ))}
                  {shownCards.map((card, at) => (
                    <ProblemRow
                      key={card.group}
                      card={card}
                      // The first row's button is the page's one recommended step.
                      primary={at === 0}
                      // The row is the group: it stays marked while J and K
                      // walk the group's other findings in the pane.
                      selected={
                        paneShown &&
                        current !== undefined &&
                        current !== null &&
                        kindLabel(current) === card.group
                      }
                      // With the pane open the pane holds the buttons; the list
                      // keeps its words whole.
                      compact={paneShown}
                      busy={apply.isPending}
                      onOpen={() => openCard(card.finding)}
                      onFix={() =>
                        card.direct
                          ? applyChoice(
                              card.finding,
                              suggestedIndex(card.finding),
                            )
                          : openCard(card.finding)
                      }
                      skipping={skipFinding.isPending}
                      onSkip={() => skipCard(card.finding)}
                    />
                  ))}
                  {learned > 0 && (
                    <li className={cn(FIX_ROW, "py-3")}>
                      <span className="min-w-0 flex-1 text-[13px] leading-snug text-text-primary">
                        Harbor learned{" "}
                        {learned === 1 ? "1 thing" : `${learned} things`} from
                        your sessions. Keep what is right.
                      </span>
                      <Button
                        asChild
                        size="sm"
                        variant={
                          shownCards.length === 0 ? "default" : "outline"
                        }
                        className="h-7 flex-none px-2.5 text-xs font-medium"
                      >
                        <Link to={CONTEXT_REVIEW_PATH}>Review them</Link>
                      </Button>
                    </li>
                  )}
                </ul>
                {hidden > 0 && (
                  <div className="mt-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-text-secondary"
                      onClick={() => setAllShown(true)}
                    >
                      Show {hidden} more {hidden === 1 ? "group" : "groups"}
                    </Button>
                  </div>
                )}
              </div>
            )}
            {below}
          </div>
        </PageScroll>
      </section>
      {paneShown && (
        // The one column beside the list every pane opens in (`side-pane.tsx`),
        // with the frame every pane shares (`pane-frame.tsx`). The page's own
        // keys close it, so the slot leaves Esc alone.
        <SidePaneSlot onClose={closePane} escape={false}>
          <PaneShell label="Decision" role="region">
            {/* Moving between cards swaps them in place, with no fade out and
              in: the old card's exit used to leave the pane empty for half a
              second on every click. Only the fix moment and the all-clear
              animate. A new card is keyed, so it starts at its top. */}
            {current && currentOpen && !moment && open.length > 0 ? (
              <DecisionCard
                key={current.id}
                onClose={closePane}
                finding={current}
                evidenceItems={currentItems}
                picked={
                  isSkillsCard(current)
                    ? skillPicks(current)
                    : (picks[current.id] ?? EMPTY)
                }
                onTogglePick={togglePick}
                position={index + 1}
                total={list.length}
                choice={choice}
                onChoose={(at) =>
                  setChoices((c) => ({ ...c, [current.id]: at }))
                }
                onApply={runApply}
                onSkip={skip}
                applying={apply.isPending}
                solo={solo}
                agents={agents}
                repoIds={repoIds}
                onSelectAll={(ids) =>
                  setPicks((all) => ({ ...all, [current.id]: new Set(ids) }))
                }
              />
            ) : (
              <>
                <PaneHead onClose={closePane} />
                <div
                  className={cn(
                    "flex min-h-0 flex-1 justify-center overflow-y-auto overflow-x-hidden py-6",
                    PANE_GUTTER,
                  )}
                >
                  <AnimatePresence mode="wait" initial={false}>
                    {moment ? (
                      <FixMoment
                        key={`moment-${moment.finding.id}`}
                        finding={moment.finding}
                        kept={moment.kept}
                        option={moment.option}
                        onDone={() => {
                          setIndex(moment.next);
                          setMoment(null);
                        }}
                      />
                    ) : open.length === 0 ? (
                      <AllClear
                        key="all-clear"
                        solo={solo}
                        name={soloName(agents)}
                        before={Math.max(openAtStart, done.size)}
                        fixed={done.size}
                        onKnowledge={() => void navigate(KM_PATHS.instructions)}
                      />
                    ) : current ? (
                      <DecidedNote
                        key={`done-${current.id}`}
                        finding={current}
                        chosen={
                          done.has(current.id)
                            ? current.options[
                                choices[current.id] ?? suggestedIndex(current)
                              ]
                            : undefined
                        }
                        onNext={moveOn}
                      />
                    ) : null}
                  </AnimatePresence>
                </div>
              </>
            )}
          </PaneShell>
        </SidePaneSlot>
      )}
    </>
  );
}

/** A clean, airy card row for the To fix inbox. */
const FIX_ROW =
  "relative flex items-center gap-3.5 rounded-xl border border-border/60 bg-card/40 px-4 py-3 transition-colors duration-fast hover:border-border hover:bg-card/80";

/** The page's one line of numbers: how much there is to fix, worst first. */
function noteLine(
  open: readonly Finding[],
  groups: number,
  missingAgents: number,
  agents: number,
): string {
  const things = open.length;
  // The same "All good" line the rest of the app says, or where agents
  // still miss rules when nothing is left to decide.
  if (things === 0) return overviewVerdict(open, missingAgents, agents);
  if (things === 1) return "1 thing to fix.";
  if (groups <= 1) return `${things} things to fix.`;
  return `${things} things to fix.`;
}

/**
 * A thing fixed on this page: its row says what was done, in green, with
 * its own Undo, so a fix is never a leap (plan, section 3: "To fix").
 */
function FixedRow({ fixed }: { fixed: Applied }): React.ReactElement {
  const [undoing, setUndoing] = useState(false);
  const undo = (): void => {
    setUndoing(true);
    void undoDecision(fixed).finally(() => setUndoing(false));
  };
  return (
    <li className={cn(FIX_ROW, "h-11")}>
      <span
        aria-hidden
        className="grid size-7 flex-none place-items-center rounded-md bg-status-success/10 text-status-success"
      >
        <Check className="size-3.5" strokeWidth={2.25} />
      </span>
      <span className="min-w-0 flex-1 truncate text-xs leading-5 text-text-secondary">
        <span className="font-medium text-text-primary">Done</span>
        <span className="px-1.5 text-text-tertiary">·</span>
        {fixed.label}
      </span>
      <Button
        size="sm"
        variant="ghost"
        disabled={undoing}
        onClick={undo}
        aria-label={`Undo: ${fixed.label}`}
        className="h-7 flex-none px-2.5 text-xs text-text-secondary hover:text-text-primary"
      >
        Undo
      </Button>
    </li>
  );
}

/**
 * One group of problems as one row of the list: its icon, the problem in one
 * line, the group and how many are in it, and a short button that does the
 * suggested fix. What the fix changes is the button's hover line and the
 * pane's; clicking the rest of the row opens the pane, to see why first.
 */
function ProblemRow({
  card,
  primary,
  selected,
  compact,
  busy,
  onOpen,
  onFix,
  skipping,
  onSkip,
}: {
  card: OverviewCard;
  primary: boolean;
  selected: boolean;
  compact: boolean;
  busy: boolean;
  onOpen: () => void;
  onFix: () => void;
  skipping: boolean;
  onSkip: () => void;
}): React.ReactElement {
  const short = shortActionLabel(card.option.label);
  const hover = card.option.detail
    ? `${card.option.label}. ${card.option.detail}`
    : card.option.label;
  return (
    <li
      className={cn(
        FIX_ROW,
        "group",
        // The keyboard ring goes round the whole card, not the words alone.
        "has-[>button:focus-visible]:outline has-[>button:focus-visible]:outline-1 has-[>button:focus-visible]:-outline-offset-1 has-[>button:focus-visible]:outline-foreground/30",
        selected && LIST_ROW_OPEN,
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected ? "true" : undefined}
        // The group first, as a screen reader hears a list of problems.
        aria-label={`${card.group} · ${card.sentence}`}
        className="flex min-w-0 flex-1 items-start gap-3 text-left outline-none"
      >
        <span
          aria-hidden
          className="mt-0.5 grid size-7 flex-none place-items-center rounded-lg bg-muted/70"
        >
          <KindTile kind={card.kind} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="line-clamp-2 text-[14px] font-medium leading-snug text-text-primary">
            {card.sentence}
          </span>
          {/* The group in plain words, and how many are in it. */}
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-text-tertiary">
            <span className="truncate">{card.group}</span>
            {card.more > 0 && (
              <>
                <span aria-hidden>·</span>
                <span
                  data-num
                  className="flex-none rounded bg-muted/80 px-1.5 py-0.5 text-[11px] tabular-nums text-text-secondary"
                >
                  {card.more + 1}
                </span>
              </>
            )}
          </span>
        </span>
      </button>
      {!compact && (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant={primary ? "default" : "outline"}
            disabled={busy && card.direct}
            onClick={onFix}
            aria-label={card.option.label}
            title={hover}
            className="h-8 max-w-[200px] flex-none px-3 text-xs font-medium"
          >
            <span className="truncate">{short}</span>
          </Button>
          {/* The quiet way out: grey, never red. It hides this row only; the
        next one of a group comes up in its place. */}
          <Button
            size="sm"
            variant="ghost"
            disabled={skipping}
            onClick={onSkip}
            aria-label={`Skip: ${card.sentence}`}
            title={`Hide this until the rules it is about change. Undo brings it back. From the terminal: ${needsSkipCommand(card.finding.id)}`}
            className="h-8 flex-none px-2 text-xs text-text-tertiary hover:text-text-primary"
          >
            Skip
          </Button>
        </div>
      )}
    </li>
  );
}

/** Who checked a finding: an agent's logo, or a one-character mark for the rest. */
interface ThinkerLine {
  mark: string | { agent: AgentId };
  text: string;
}

function thinkerLine(thinker: NonNullable<Finding["thinker"]>): ThinkerLine {
  const calls = `${thinker.calls} ${thinker.calls === 1 ? "time" : "times"}`;
  switch (thinker.by) {
    case "local":
      return { mark: "≈", text: `Found on ${thisComputer()}, no AI used` };
    case "claude":
      return {
        mark: { agent: "claude" },
        text: `Claude Code took a look, on your Claude plan (${calls})`,
      };
    case "codex":
      return {
        mark: { agent: "codex" },
        text: `Codex took a look, on your ChatGPT plan (${calls})`,
      };
    case "api-key":
      return { mark: "K", text: `Checked with your own AI key (${calls})` };
  }
}

function EvidenceRow({
  evidence,
  solo,
  agents,
  share = false,
  noteBelow = false,
}: {
  evidence: FindingEvidence;
  solo: boolean;
  agents: AgentId[];
  share?: boolean;
  /** The note says what happens to this very line ("this rule is past it"), so it sits under it. */
  noteBelow?: boolean;
}): React.ReactElement {
  // A shared rule says which file it is in: two copies of one rule (in
  // style.mdc and in CLAUDE.md) otherwise read as the same row twice.
  const from =
    noteBelow || (!evidence.path && !share)
      ? (evidence.note ?? "")
      : share && evidence.path
        ? fileWhere(evidence.path)
        : "";
  let right: React.ReactNode = null;
  if (share && !solo) {
    right = <HelperChips ids={missingFrom(evidence, agents)} tone="misses" />;
  } else if (!solo && evidence.loadedBy?.length) {
    const reach = reachOf(evidence.loadedBy, agents);
    right = (
      <ReachPill
        shape={reach.shape}
        label={reach.label}
        agent={reach.shape === "one" ? evidence.loadedBy[0] : undefined}
      />
    );
  } else if (evidence.path && evidence.note && !noteBelow) {
    right = <StatusNote bad={evidence.bad}>{evidence.note}</StatusNote>;
  } else if (evidence.bad) {
    right = <StatusNote bad>it ran anyway</StatusNote>;
  }
  return (
    // The words keep a readable width: when the agent chips beside them
    // would squeeze them to a word a line (a narrow pane, four agents), the
    // chips move under the words instead.
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-3.5 gap-y-1.5 border-b-[0.5px] border-border px-3 py-2 last:border-b-0">
      <div className="min-w-[12rem] flex-1">
        <div className="break-words text-sm text-text-primary">
          {plainWords(evidence.text)}
        </div>
        {from && (
          <div className="mt-0.5 text-xs text-text-tertiary">{from}</div>
        )}
      </div>
      {right && <div className="max-w-full flex-none">{right}</div>}
    </div>
  );
}

/**
 * A quiet status in tertiary; a bad one (it ran anyway) is an amber badge,
 * never a dot (decided 2026-12-09).
 */
function StatusNote({
  bad = false,
  children,
}: {
  bad?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap text-xs",
        bad
          ? "h-5 rounded-md bg-status-warning/15 px-1.5 font-medium text-status-warning"
          : "text-text-tertiary",
      )}
    >
      {children}
    </span>
  );
}

/** The cost card's evidence: one bar, used against never used. */
function CostMeter({
  evidence,
}: {
  evidence: FindingEvidence[];
}): React.ReactElement {
  const counts = evidence.map((e) => Number.parseInt(e.note ?? "", 10) || 0);
  const total = counts.reduce((a, b) => a + b, 0) || 1;
  return (
    <div className="grid gap-2 px-3.5 py-3">
      <div className="flex h-2 gap-0.5 overflow-hidden rounded bg-muted">
        {evidence.map((e, i) => (
          <span
            key={e.text}
            className={cn(
              "block h-full",
              e.bad ? "bg-mode-hold" : "bg-text-tertiary",
            )}
            style={{ width: `${(counts[i] / total) * 100}%` }}
          />
        ))}
      </div>
      <div className="flex justify-between text-xs text-text-tertiary">
        {evidence.map((e, i) => (
          <span key={e.text}>
            {Math.round((counts[i] / total) * 100)}% {e.text.toLowerCase()}
            {e.note ? ` · ${e.note}` : ""}
          </span>
        ))}
      </div>
    </div>
  );
}

const EMPTY: ReadonlySet<string> = new Set();

/** Evidence rows shown before "Show all": enough to see the point. */
const EVIDENCE_PREVIEW = 4;

function DecisionCard({
  finding,
  evidenceItems,
  picked,
  onTogglePick,
  position,
  total,
  choice,
  onChoose,
  onApply,
  onSkip,
  applying,
  solo,
  agents,
  repoIds,
  onSelectAll,
  onClose,
}: {
  /** The head's close button. */
  onClose: () => void;
  finding: Finding;
  evidenceItems: (KnowledgeItemView | null)[];
  picked: ReadonlySet<string>;
  onTogglePick: (itemId: string) => void;
  position: number;
  total: number;
  choice: number;
  onChoose: (at: number) => void;
  onApply: () => void;
  onSkip: () => void;
  applying: boolean;
  solo: boolean;
  agents: AgentId[];
  repoIds: string[];
  onSelectAll: (itemIds: string[]) => void;
}): React.ReactElement {
  const option = finding.options[choice];
  const disagree = finding.kind === "conflict";
  const skills = isSkillsCard(finding);
  const skillTotal = skills ? skillPaths(finding).length : 0;
  // A skill switch acts on the skills ticked; leaving them on acts on none.
  const pickingSkills =
    option?.changes.some((c) => c.type === "skill-setting") ?? false;
  const share = finding.kind === "share";
  const headline = finding.question;
  const pickable = evidenceItems.flatMap((item) => (item ? [item.id] : []));
  const needsApp = option
    ? optionWritesFiles(option) && !harborBridge()
    : false;
  const thinker = finding.thinker ? thinkerLine(finding.thinker) : null;
  const picking = option?.id === PICK;
  const chosenLabel = option?.label ?? "Choose one";
  const applyLabel =
    picking || pickingSkills
      ? picked.size === 0
        ? "Pick some first"
        : picking
          ? `Send these ${picked.size}`
          : picked.size === skillTotal
            ? chosenLabel
            : `${chosenLabel}: ${picked.size} of ${skillTotal}`
      : chosenLabel;
  const [showAll, setShowAll] = useState(false);
  // A rule that keeps being ignored shows the rule and one line about the
  // runs; the runs themselves wait behind Show details.
  const broken = finding.kind === "broken";
  const attempts = broken ? attemptsOf(finding) : [];
  const rows = finding.evidence
    .map((evidence, i) => ({ evidence, item: evidenceItems[i] ?? null }))
    .filter(({ evidence }) => !(broken && evidence.bad));
  // Keep the chosen option in sight: choosing "Let me pick" opens a long
  // list above it and would push it out of the pane's body.
  const choicesRef = useRef<HTMLDivElement>(null);
  // Only on a new choice: a card opens at its top, with its question in view.
  const firstChoice = useRef(true);
  useEffect(() => {
    if (firstChoice.current) {
      firstChoice.current = false;
      return;
    }
    const chosen = choicesRef.current?.querySelector<HTMLElement>(
      '[role="radio"][aria-checked="true"]',
    );
    chosen?.scrollIntoView?.({ block: "nearest" });
  }, [choice]);
  const shown =
    picking || showAll || rows.length <= EVIDENCE_PREVIEW + 1
      ? rows
      : rows.slice(0, EVIDENCE_PREVIEW);

  return (
    <>
      <PaneHead
        onClose={onClose}
        actions={
          <span className="mr-1 tabular-nums">
            {position} of {total}
          </span>
        }
      >
        <KindTile kind={finding.kind} />
        <PaneBadge>{kindLabel(finding)}</PaneBadge>
        {finding.repoId && (
          <span className="min-w-0 truncate">{finding.repoId}</span>
        )}
      </PaneHead>
      <PaneBody>
        <article
          aria-labelledby="decision-question"
          // Left on the pane's gutter; a pane dragged wide keeps a readable line.
          className="max-w-[660px]"
        >
          <PaneTitle id="decision-question" className="text-pretty">
            {headline}
          </PaneTitle>
          <PaneSummary className="mb-5 max-w-[72ch]">{finding.why}</PaneSummary>

          {skills && (
            <SkillsList
              evidence={finding.evidence}
              picked={picked}
              onToggle={onTogglePick}
              onSetAll={onSelectAll}
              proof={finding.proof}
            />
          )}

          {finding.evidence.length > 0 && !disagree && !skills && (
            <div className="mb-5 overflow-hidden rounded-lg border-[0.5px] border-border">
              {finding.kind === "cost" ? (
                <CostMeter evidence={finding.evidence} />
              ) : (
                <>
                  {picking && (
                    <div className="flex h-9 items-center gap-3 border-b-[0.5px] border-border px-3 text-xs text-text-tertiary">
                      <span className="tabular-nums">
                        {picked.size} of {pickable.length} picked
                      </span>
                      <span className="ml-auto flex gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onSelectAll(pickable)}
                        >
                          All
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onSelectAll([])}
                        >
                          None
                        </Button>
                      </span>
                    </div>
                  )}
                  <div
                    className={cn(
                      // Seven whole rows (36 px each), so no row is ever cut in half;
                      // the soft edge says there is more below.
                      picking &&
                        "max-h-[252px] overflow-y-auto overscroll-contain [mask-image:linear-gradient(to_bottom,black_calc(100%-28px),transparent)]",
                    )}
                  >
                    {shown.map(({ evidence, item }, i) =>
                      picking && item ? (
                        <label
                          key={`${evidence.text}-${i}`}
                          className="grid h-9 cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-3 border-b-[0.5px] border-border px-3 transition-colors last:border-b-0 hover:bg-accent"
                        >
                          <Checkbox
                            checked={picked.has(item.id)}
                            onCheckedChange={() => onTogglePick(item.id)}
                            aria-label={evidence.text}
                          />
                          <span className="truncate text-sm text-text-primary">
                            {plainWords(evidence.text)}
                          </span>
                          <HelperChips
                            ids={missingFrom(evidence, agents)}
                            tone="misses"
                          />
                        </label>
                      ) : (
                        <EvidenceRow
                          key={`${evidence.text}-${i}`}
                          evidence={evidence}
                          solo={solo}
                          agents={agents}
                          share={share}
                          noteBelow={finding.kind === "cut"}
                        />
                      ),
                    )}
                    {attempts.length > 0 && (
                      <div className="flex h-9 items-center gap-2 px-3 text-sm text-text-tertiary">
                        {attemptsLine(attempts, finding.proof)}
                      </div>
                    )}
                  </div>
                </>
              )}
              {shown.length < rows.length && (
                <Button
                  variant="ghost"
                  onClick={() => setShowAll(true)}
                  className="h-9 w-full justify-start rounded-none border-t-[0.5px] border-border px-3 text-xs font-normal text-text-tertiary active:scale-100"
                >
                  Show all {rows.length}
                </Button>
              )}
              {finding.proof && !broken && (
                <div className="flex items-baseline gap-2 border-t-[0.5px] border-border px-3 py-2.5 text-xs text-text-tertiary">
                  <Check className="size-3 translate-y-0.5 flex-none" />
                  <span>{finding.proof}</span>
                </div>
              )}
            </div>
          )}

          <div
            ref={choicesRef}
            role="radiogroup"
            aria-label="Choices"
            className="mb-4 grid gap-1.5"
          >
            {finding.options.map((opt, i) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={i === choice}
                onClick={() => onChoose(i)}
                className={cn(
                  KM_FOCUS,
                  // The chosen one is lifted: a raised fill and a firmer edge,
                  // no drop shadow (only floating things get one).
                  "grid min-h-10 w-full scroll-mb-2 grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-3 rounded-lg border-[0.5px] px-3 py-2 text-left transition-[border-color,background-color] duration-fast",
                  i === choice
                    ? "border-input bg-neutral-100"
                    : "border-border hover:bg-accent",
                )}
              >
                <OptionMark option={opt} />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-text-primary">
                    {opt.label}
                  </span>
                  <OptionDetail finding={finding} option={opt} solo={solo} />
                </span>
                {opt.suggested ? (
                  <Badge
                    variant="outline"
                    className={cn(
                      "px-2 py-px text-2xs transition-opacity duration-fast",
                      KM_TAG,
                      // Another choice is made: the suggestion steps back.
                      i !== choice && "opacity-40",
                    )}
                  >
                    Suggested
                  </Badge>
                ) : (
                  <span />
                )}
              </button>
            ))}
          </div>

          {option && (
            <TerminalLine
              stacked
              className="mt-3"
              command={needsFixCommand(finding.id, option.id)}
            />
          )}

          <Details className="mt-5 border-t border-border pt-4">
            <DecisionDetails
              finding={finding}
              option={option}
              thinker={thinker}
              repoIds={repoIds}
              attempts={attempts}
            />
          </Details>
        </article>
      </PaneBody>

      {/* The pane's bar, so the confirm button is always whole on screen
          however long the card above it grows. Skip is the quiet one. */}
      <PaneFooter
        end={
          <Button
            variant="ghost"
            className={PANE_ACTION}
            onClick={onSkip}
            title={`Take it off the list; Undo puts it back. From the terminal: ${needsSkipCommand(finding.id)}`}
          >
            Skip
          </Button>
        }
      >
        {/* In a plain browser the button stays, turned off, and says why
            on hover; the app-wide banner says it once for every page. */}
        <LockedHint
          locked={needsApp}
          className="inline-flex min-w-0 max-w-full"
        >
          {/* A long label ("Send them to Claude Code, Codex, Cursor,
              Copilot, Gemini CLI and OpenCode") is cut with an ellipsis
              inside the pane, whole on hover, never past its edge. */}
          <Button
            className={cn(PANE_ACTION, "min-w-0 max-w-full")}
            onClick={onApply}
            disabled={
              needsApp || ((picking || pickingSkills) && picked.size === 0)
            }
            aria-busy={applying || undefined}
            title={applyLabel}
          >
            <span className="truncate">{applyLabel}</span>
          </Button>
        </LockedHint>
      </PaneFooter>
    </>
  );
}

/**
 * The unused-skills card's list: one readable row per skill (its name, where
 * it applies, its use), every one ticked to start, with a select-all box.
 * Scrolls inside itself, so a hundred skills never push the choices away.
 */
function SkillsList({
  evidence,
  picked,
  onToggle,
  onSetAll,
  proof,
}: {
  evidence: FindingEvidence[];
  picked: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onSetAll: (paths: string[]) => void;
  proof: string | null;
}): React.ReactElement {
  const rows = evidence.flatMap((e) =>
    e.path ? [{ ...e, path: e.path }] : [],
  );
  const all = rows.length > 0 && picked.size === rows.length;
  const columns =
    "grid grid-cols-[16px_minmax(0,1fr)_minmax(0,150px)_96px] items-center gap-3 px-3";
  return (
    <div className="mb-5 overflow-hidden rounded-lg border-[0.5px] border-border">
      <div
        className={cn(
          columns,
          "h-9 border-b-[0.5px] border-border text-xs text-text-tertiary",
        )}
      >
        <Checkbox
          checked={all}
          onCheckedChange={() => onSetAll(all ? [] : rows.map((r) => r.path))}
          aria-label="Select all skills"
        />
        <span className="tabular-nums">
          {picked.size} of {rows.length} picked
        </span>
        <span>Where</span>
        <span>Last 30 days</span>
      </div>
      <div className="max-h-[216px] overflow-y-auto overscroll-contain">
        {rows.map((row) => (
          <label
            key={row.path}
            className={cn(
              columns,
              "h-9 cursor-pointer border-b-[0.5px] border-border transition-colors last:border-b-0 hover:bg-accent",
            )}
          >
            <Checkbox
              checked={picked.has(row.path)}
              onCheckedChange={() => onToggle(row.path)}
              aria-label={row.text}
            />
            <span className="truncate text-sm text-text-primary">
              {row.text}
            </span>
            <span className="truncate text-xs text-text-secondary">
              {row.note ?? ""}
            </span>
            <span className="text-xs text-text-tertiary">Not used</span>
          </label>
        ))}
      </div>
      {proof && (
        <div className="flex items-baseline gap-2 border-t-[0.5px] border-border px-3 py-2.5 text-xs text-text-tertiary">
          <Check className="size-3 translate-y-0.5 flex-none" />
          <span>{proof}</span>
        </div>
      )}
    </div>
  );
}

/** The folded part of a card: where each line is written, what the choice changes, who checked. */
function DecisionDetails({
  finding,
  option,
  thinker,
  repoIds,
  attempts,
}: {
  finding: Finding;
  option: Finding["options"][number] | undefined;
  thinker: ThinkerLine | null;
  repoIds: string[];
  attempts: readonly Attempt[];
}): React.ReactElement {
  const places = finding.evidence.filter((e) => e.path);
  return (
    <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-4 gap-y-3 text-xs">
      {attempts.length > 0 && (
        <>
          <dt className="text-text-tertiary">What ran</dt>
          <dd className="grid gap-1 text-text-secondary">
            {attempts.map((a, i) => (
              <span
                key={`${a.command}-${i}`}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-3"
              >
                <span className="truncate font-mono text-2xs">{a.command}</span>
                <span className="text-text-tertiary">{a.who}</span>
              </span>
            ))}
          </dd>
        </>
      )}
      {finding.kind === "conflict" && finding.proof && (
        <>
          <dt className="text-text-tertiary">What differs</dt>
          <dd className="text-text-secondary">{finding.proof}</dd>
        </>
      )}
      {places.length > 0 && (
        <>
          <dt className="text-text-tertiary">Where it is written</dt>
          <dd className="grid gap-1 font-mono text-2xs text-text-secondary">
            {places.map((e, i) => (
              <span key={`${e.path}-${i}`} className="truncate">
                {shortPath(e.path ?? "", repoIds)}
                {e.line === null ? "" : `:${e.line}`}
              </span>
            ))}
          </dd>
        </>
      )}
      {option && (
        <>
          <dt className="text-text-tertiary">This choice changes</dt>
          <dd className="flex flex-wrap gap-1.5">
            {describeChanges(option.changes, repoIds).map((tag) => (
              <span
                key={tag}
                className="rounded-md border border-border bg-card px-1.5 py-px font-mono text-2xs text-text-secondary"
              >
                {tag}
              </span>
            ))}
          </dd>
        </>
      )}
      {thinker && (
        <>
          <dt className="text-text-tertiary">Who checked</dt>
          <dd className="flex items-center gap-[7px] text-text-secondary">
            {typeof thinker.mark === "string" ? (
              <AgentDot
                short={thinker.mark}
                className="size-[15px] rounded text-[8.5px]"
              />
            ) : (
              <AgentLogo id={thinker.mark.agent} size={16} />
            )}
            {thinker.text}
          </dd>
        </>
      )}
    </dl>
  );
}

function DecidedNote({
  finding,
  chosen,
  onNext,
}: {
  finding: Finding;
  /** The choice made on this screen; unknown for one decided before it opened. */
  chosen: FindingOption | undefined;
  onNext: () => void;
}): React.ReactElement {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      className="m-auto max-w-[440px] text-center"
    >
      <p className="mb-1 text-sm text-text-primary">
        {plainWords(finding.short)}
      </p>
      <p className="mb-5 text-sm text-text-tertiary">
        <Check
          aria-hidden
          className="mr-1 inline size-3.5 -translate-y-px text-status-success"
        />
        Done. You can take it back in Changes, or with {shortcut("Z")} if it was
        the last one.
      </p>
      <div className="flex items-center justify-center gap-2">
        <Button onClick={onNext}>Next one</Button>
        {makesGuardrail(chosen) && (
          <Button variant="ghost" asChild>
            <Link to={GUARDRAILS_PATH}>See it in {KM_NAMES.blocked}</Link>
          </Button>
        )}
      </div>
    </motion.div>
  );
}

/** The reward: everything agrees, with the before and after side by side. */
function AllClear({
  solo,
  name,
  before,
  fixed,
  onKnowledge,
}: {
  solo: boolean;
  name: string;
  before: number;
  fixed: number;
  onKnowledge: () => void;
}): React.ReactElement {
  const reduced = useReducedMotion();
  const rise = (delay: number): MotionProps =>
    reduced
      ? {}
      : {
          initial: { opacity: 0, y: 8 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.32, delay, ease: [0.2, 0.8, 0.2, 1] },
        };
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      className="m-auto w-full max-w-[460px] text-center"
    >
      <motion.div
        {...(reduced
          ? {}
          : {
              initial: { opacity: 0, scale: 0.8 },
              animate: { opacity: 1, scale: 1 },
              transition: { duration: 0.36, ease: [0.2, 0.8, 0.2, 1] },
            })}
        className="mx-auto mb-6 grid size-16 place-items-center rounded-full border border-status-success/40 bg-status-success/15 text-status-success"
      >
        <Check className="size-8" aria-hidden />
      </motion.div>
      <motion.h2
        {...rise(0.08)}
        className="mb-2 text-2xl font-semibold tracking-[-0.01em] text-text-primary"
      >
        Everything agrees now
      </motion.h2>
      <motion.p
        {...rise(0.14)}
        className="mb-8 leading-relaxed text-text-secondary"
      >
        {solo
          ? `${name}'s rules and memories agree with each other.`
          : "Your agents know the same things, and nothing disagrees."}{" "}
        Harbor will tell you when something new comes up.
      </motion.p>
      <motion.div
        {...rise(0.2)}
        className="mb-8 grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-card text-left"
      >
        <div className="border-r border-border px-5 py-4">
          <div className="text-xs text-text-tertiary">Needed you</div>
          <div className="mt-1 flex items-baseline gap-2 text-[28px] font-semibold tabular-nums tracking-[-0.03em] text-text-primary">
            <span className="text-text-tertiary line-through decoration-1">
              {before}
            </span>
            <span aria-hidden className="text-lg text-text-tertiary">
              →
            </span>
            0
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-xs text-text-tertiary">Fixed just now</div>
          <div className="mt-1 text-[28px] font-semibold tabular-nums tracking-[-0.03em] text-status-success">
            {fixed}
          </div>
        </div>
      </motion.div>
      <motion.div {...rise(0.26)} className="flex justify-center gap-2.5">
        <Button variant="default" onClick={onKnowledge}>
          See what your AI knows
        </Button>
      </motion.div>
    </motion.div>
  );
}

/** The agents a line does not reach. */
function missingFrom(
  evidence: FindingEvidence,
  agents: readonly AgentId[],
): AgentId[] {
  const reach = evidence.loadedBy ?? [];
  return agents.filter((id) => !reach.includes(id));
}

/**
 * The second line of a choice. For a disagreement it is the line the choice
 * keeps, quoted, with who is told it now; otherwise the server's own words.
 */
function OptionDetail({
  finding,
  option,
  solo,
}: {
  finding: Finding;
  option: FindingOption;
  solo: boolean;
}): React.ReactElement {
  const kept = finding.kind === "conflict" ? keptLine(finding, option) : -1;
  const line = kept >= 0 ? finding.evidence[kept] : undefined;
  if (!line) {
    return (
      <span className="mt-px block text-xs text-text-tertiary">
        {option.detail}
      </span>
    );
  }
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-2">
      <span className="text-xs text-text-secondary">“{line.text}”</span>
      {!solo && line.loadedBy && line.loadedBy.length > 0 && (
        <HelperChips ids={line.loadedBy} />
      )}
    </span>
  );
}

/** The fix moment's beats, in milliseconds from its start. */
const MOMENT_REWRITE_AT = 260;
const MOMENT_MERGE_AT = 720;
const MOMENT_TOTAL_MS = 1400;
/** Under reduced motion only the result shows, for this long. */
const MOMENT_REDUCED_MS = 1000;

type MomentBeat = "apart" | "rewritten" | "merged";

/**
 * The fix moment, so a settled disagreement reads as success: the two sides
 * side by side, the other side rewriting to the kept words, then both boxes
 * becoming one bright box with a tick and a plain line ("Copilot now says
 * vitest too"), and a green pulse across every helper. About 1.4 s; under
 * reduced motion only the result shows.
 */
function FixMoment({
  finding,
  kept,
  option,
  onDone,
}: {
  finding: Finding;
  kept: number;
  option: FindingOption;
  onDone: () => void;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const [beat, setBeat] = useState<MomentBeat>(reduced ? "merged" : "apart");
  const keptText = finding.evidence[kept]?.text ?? "";
  const everyone = [
    ...new Set(finding.evidence.flatMap((line) => line.loadedBy ?? [])),
  ];

  useEffect(() => {
    if (reduced) {
      const done = window.setTimeout(onDone, MOMENT_REDUCED_MS);
      return () => window.clearTimeout(done);
    }
    const timers = [
      window.setTimeout(() => setBeat("rewritten"), MOMENT_REWRITE_AT),
      window.setTimeout(() => setBeat("merged"), MOMENT_MERGE_AT),
      window.setTimeout(onDone, MOMENT_TOTAL_MS),
    ];
    return () => timers.forEach((timer) => window.clearTimeout(timer));
    // Runs once per moment; onDone moves to the next card.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the moment's own timer, set once when it opens
  }, []);

  return (
    <motion.section
      aria-label="Putting it right"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, y: -8 }}
      transition={{ duration: 0.2 }}
      className="m-auto w-full max-w-[660px]"
    >
      <AnimatePresence mode="wait" initial={false}>
        {beat === "merged" ? (
          <motion.div
            key="merged"
            initial={reduced ? false : { opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.26, ease: [0.2, 0.8, 0.2, 1] }}
            className="mx-auto max-w-[460px] rounded-2xl border border-status-success/40 bg-card px-6 py-6 text-center shadow-[0_0_0_4px_hsl(var(--status-success)/0.08)]"
          >
            <span className="mx-auto mb-3 grid size-9 place-items-center rounded-full bg-status-success/15 text-status-success">
              <Check className="size-5" aria-hidden />
            </span>
            <p className="text-lg font-semibold text-text-primary">
              {nowSays(finding, kept, option)}
            </p>
            <p className="mt-2 text-sm text-text-secondary">{keptText}</p>
            <motion.div
              animate={reduced ? undefined : { scale: [1, 1.06, 1] }}
              transition={{ delay: 0.18, duration: 0.42 }}
              className="mt-4 flex justify-center"
            >
              <HelperChips ids={everyone} tone="agrees" />
            </motion.div>
          </motion.div>
        ) : (
          <motion.div
            key="apart"
            exit={{ opacity: 0, scale: 0.97 }}
            transition={{ duration: 0.16 }}
            className="grid grid-cols-2 gap-3"
          >
            {finding.evidence.map((line, i) => {
              const changes = i !== kept;
              const text =
                changes && beat === "rewritten" ? keptText : line.text;
              return (
                <div
                  key={`${line.path}-${i}`}
                  className="overflow-hidden rounded-xl border border-border bg-card px-4 py-3.5"
                >
                  <HelperChips
                    ids={line.loadedBy ?? []}
                    tone="knows"
                    className="mb-3"
                  />
                  <div className="relative h-[42px] text-sm leading-snug text-text-primary">
                    <AnimatePresence initial={false} mode="wait">
                      <motion.span
                        key={text}
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -10 }}
                        transition={{
                          duration: 0.16,
                          ease: [0.2, 0.8, 0.2, 1],
                        }}
                        className="absolute inset-0"
                      >
                        {text}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                </div>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.section>
  );
}
