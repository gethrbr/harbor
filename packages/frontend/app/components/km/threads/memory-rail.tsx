/**
 * The memory rail: a thin column along the open chat's right edge that shows
 * what the agent is holding right now. One mark per rule it got in this chat,
 * in the order they arrived, with the count on top. Hover a mark for the
 * rule's words, why Harbor sent it and where it was learned; click it for the
 * Memory view on that rule. Click the count, or press `]`, and the rail opens
 * to 240px: the same marks, each with its words and state.
 *
 * It moves only when something happens, and each move says what:
 * - Harbor sends rules: the new marks settle in from above.
 * - Harbor learns a rule here: its mark arrives with one Harbor-coloured ring.
 * - A rule learned with another agent reaches this one: the source agent's
 *   logo hands off to this agent's logo, about 850 ms, once per rule and
 *   agent, ever (`markTraveled`).
 * - The guard stops a command, or the turn check sends a turn back: the
 *   rule's mark turns amber with one amber ring.
 * Under reduced motion every one of them is a plain fade.
 *
 * The marks come from `memory-rail-model.ts`; the data is the chat's own:
 * `session-rules` (what was sent, with why and where it was learned) and the
 * chat's learned, stopped and sent-back lines.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  AnimatePresence,
  motion,
  type Transition,
  useAnimationControls,
  useReducedMotion,
} from "framer-motion";
import { ChevronRight, ScrollText } from "lucide-react";
import { createPortal } from "react-dom";

import { AgentLogo } from "@/components/km/agent-logo";
import { AGENTS } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { type SessionRule, useSessionRules } from "@/lib/api/session-rules";
import { cn } from "@/lib/utils";

import { CROSSFADE, MESSAGE } from "./chat-motion";
import { MemorySheet, openMemory } from "./memory-button";
import {
  groupWords,
  hasTraveled,
  markTraveled,
  type RailGroup,
  railGroups,
  type RailMark,
  railMarks,
  stateWord,
  travelKey,
  warningWords,
} from "./memory-rail-model";
import { carriedWords, shortDay } from "./memory-reach";
import { agentIdOf, type AgentThread, type ChatLine } from "./model";
import { PANEL_SPRING } from "./motion";
import { useChatSessions } from "./rules-it-got";
import { useSessionAgents } from "./use-session-agents";

/** The rail's two widths, in px. */
export const RAIL_CLOSED = 32;
export const RAIL_OPEN = 240;

const OPEN_KEY = "harbor.rail.open";

/**
 * The travel's beats, in seconds from its start: the source logo is in, the
 * line has drawn to this agent's logo, that logo has landed (the rail's mark
 * settles), the words are in, the fade starts, all gone. About 1.2 s of
 * movement, then the words hold about 2 s.
 */
const TRAVEL_BEATS = {
  source: 0.25,
  line: 0.65,
  land: 0.9,
  words: 1.2,
  fade: 3.2,
  end: 3.5,
} as const;
/** Out-quint: quick to leave, slow to land, no overshoot. */
const TRAVEL_EASE = [0.22, 1, 0.36, 1] as const;
/** The mark's settle once the travel lands, 0.96 to 1. */
const SETTLE_S = 0.35;
/** Space between the travel's chip and the rail, px. */
const TRAVEL_GAP = 6;
/** Under this many px the chat column keeps the rail closed and opens it over the chat. */
const NARROW_CHAT = 720;

/** One ring, out and gone: the Harbor-coloured learned ring, the amber warning ring. */
const RING_S = 0.9;

const COACHED_KEY = "harbor.rail.coached";

/** Whether the one-time coach line beside the rail has been seen through. */
function readCoached(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(COACHED_KEY) === "1";
}

function markCoached(): void {
  try {
    window.localStorage.setItem(COACHED_KEY, "1");
  } catch {
    // A blocked store only means the line shows once more.
  }
}

function readOpen(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(OPEN_KEY) === "1";
}

function inField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  );
}

/** Open or closed, kept on this computer; `]` flips it while no field has the cursor. */
function useRailOpen(): [boolean, () => void] {
  const [open, setOpen] = useState(readOpen);
  const flip = (): void =>
    setOpen((was) => {
      const next = !was;
      window.localStorage.setItem(OPEN_KEY, next ? "1" : "0");
      return next;
    });
  const flipRef = useRef(flip);
  flipRef.current = flip;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "]" || event.metaKey || event.ctrlKey || event.altKey)
        return;
      if (inField(event.target) || event.defaultPrevented) return;
      event.preventDefault();
      flipRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return [open, flip];
}

/**
 * What changed since the rail was first drawn: marks that arrived, and marks
 * whose state moved. The first draw is the chat as it was, so it moves nothing.
 */
function useArrivals(marks: readonly RailMark[]): {
  arrived: ReadonlySet<string>;
  changed: ReadonlySet<string>;
} {
  const first = useRef<Map<string, RailMark["state"]> | null>(null);
  const last = useRef<Map<string, RailMark["state"]>>(new Map());
  const [moves, setMoves] = useState<{
    arrived: ReadonlySet<string>;
    changed: ReadonlySet<string>;
  }>({ arrived: new Set(), changed: new Set() });
  useEffect(() => {
    const now = new Map(marks.map((mark) => [mark.key, mark.state]));
    if (first.current === null) {
      first.current = now;
      last.current = now;
      return;
    }
    const arrived = new Set<string>();
    const changed = new Set<string>();
    for (const [key, state] of now) {
      const was = last.current.get(key);
      if (was === undefined) arrived.add(key);
      else if (was !== state) changed.add(key);
    }
    last.current = now;
    if (arrived.size > 0 || changed.size > 0) {
      setMoves((before) => ({
        arrived: new Set([...before.arrived, ...arrived]),
        changed: new Set([...before.changed, ...changed]),
      }));
    }
  }, [marks]);
  return moves;
}

export function MemoryRail({
  thread,
  lines,
  vendor,
}: {
  thread: AgentThread;
  /** The chat as drawn: its learned, stopped and sent-back lines. */
  lines: readonly ChatLine[];
  /** The agent the chat runs now (another one after a switch). */
  vendor: string;
}): React.ReactElement | null {
  const sessions = useChatSessions(thread.id);
  const { data, isError, isPending } = useSessionRules(sessions);
  // While the chat's sessions are worked out again (a switch found), the
  // query asks anew; the rail keeps the chat's last answer so it never blinks.
  const kept = useRef<{ threadId: string; rules: SessionRule[] } | null>(null);
  if (data) kept.current = { threadId: thread.id, rules: data.rules };
  const rules =
    data?.rules ??
    (kept.current?.threadId === thread.id ? kept.current.rules : null);
  const agentOf = useSessionAgents();
  const agent = agentIdOf(vendor);
  const marks = useMemo(
    () =>
      railMarks({
        rules: rules ?? [],
        lines,
        sessions,
        agent,
        agentOf,
      }),
    [rules, lines, sessions, agent, agentOf],
  );
  const [open, flip] = useRailOpen();
  const reduced = useReducedMotion() ?? false;
  const moves = useArrivals(marks);
  const narrow = useNarrowChat();
  const [coached, setCoached] = useState(readCoached);
  const coachDone = (): void => {
    markCoached();
    setCoached(true);
  };
  useEffect(() => {
    // Opened once (a click, or `]`), the coach line has done its job.
    if (open && !coached) coachDone();
  }, [open, coached]);
  if (isError) return null;
  // Still reading what the chat was sent: the rail keeps its width and shows
  // its shape, so the chat beside it never moves when the rules land.
  const loading = isPending && rules === null && marks.length === 0;
  const agentName = agent ? AGENTS[agent].name : "The agent";
  const head = `${marks.length} ${marks.length === 1 ? "rule" : "rules"} ${agentName} got in this chat. Click to see them.`;
  // Wide, the open rail takes its width from the chat; narrow (the side panel
  // open, say), it stays 32px in the row and opens over the chat instead.
  const transition = reduced ? { duration: 0 } : PANEL_SPRING;
  return (
    <TooltipProvider delayDuration={120} skipDelayDuration={60}>
      <motion.aside
        ref={narrow.ref}
        aria-label="What the agent holds"
        initial={false}
        animate={{ width: open && !narrow.is ? RAIL_OPEN : RAIL_CLOSED }}
        transition={transition}
        className="relative flex min-h-0 flex-none flex-col"
      >
        <motion.div
          initial={false}
          animate={{ width: open ? RAIL_OPEN : RAIL_CLOSED }}
          transition={transition}
          className={cn(
            "absolute inset-y-0 right-0 flex min-h-0 flex-col overflow-hidden border-l border-border bg-background",
            open && narrow.is && "z-20 border-b",
          )}
          // Over the chat, it ends above the reply box so Send stays in view.
          style={{ bottom: open && narrow.is ? narrow.replyHeight : 0 }}
        >
          {loading ? (
            <RailLoading open={open} />
          ) : open ? (
            <>
              <button
                type="button"
                onClick={flip}
                aria-expanded
                aria-keyshortcuts="]"
                title="Close the rail ( ] )"
                className={cn(
                  "group/railhead flex h-9 flex-none items-center text-2xs text-text-tertiary transition-colors duration-press hover:text-text-primary",
                  KM_FOCUS,
                )}
              >
                <span
                  className="flex flex-none justify-center font-medium tabular-nums text-text-secondary"
                  style={{ width: RAIL_CLOSED }}
                >
                  {marks.length}
                </span>
                <span className="flex min-w-0 flex-1 items-center gap-1 whitespace-nowrap pr-3">
                  <span className="text-text-secondary">
                    {marks.length === 1 ? "rule" : "rules"} {agentName} got here
                  </span>
                  <ChevronRight
                    aria-hidden
                    className="ml-auto size-3.5 flex-none"
                  />
                </span>
              </button>
              {marks.length === 0 ? (
                <p
                  className="whitespace-nowrap py-1 text-2xs text-text-tertiary"
                  style={{ paddingLeft: RAIL_CLOSED }}
                >
                  No rules sent in this chat yet.
                </p>
              ) : (
                <ul
                  aria-label="Rules in this chat"
                  className="quiet-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden pb-3"
                >
                  <AnimatePresence initial={false}>
                    {marks.map((mark) => (
                      <RailItem
                        key={mark.key}
                        mark={mark}
                        open
                        agent={agent}
                        threadId={thread.id}
                        arrived={moves.arrived.has(mark.key)}
                        changed={moves.changed.has(mark.key)}
                        reduced={reduced}
                      />
                    ))}
                  </AnimatePresence>
                </ul>
              )}
              <button
                type="button"
                onClick={() => openMemory(thread.id, null)}
                className={cn(
                  "flex h-9 flex-none items-center whitespace-nowrap border-t border-border pr-3 text-2xs text-text-tertiary transition-colors duration-100 hover:text-text-primary",
                  KM_FOCUS,
                )}
                style={{ paddingLeft: RAIL_CLOSED }}
              >
                Every rule in this project
              </button>
            </>
          ) : (
            <ClosedRail
              marks={marks}
              agent={agent}
              head={head}
              moves={moves}
              reduced={reduced}
              onOpen={flip}
            />
          )}
        </motion.div>
        <AnimatePresence>
          {!open && !coached && marks.length > 0 && (
            <CoachLine
              key="coach"
              agentName={agentName}
              reduced={reduced}
              onDone={coachDone}
            />
          )}
        </AnimatePresence>
        <MemorySheet thread={thread} />
      </motion.aside>
    </TooltipProvider>
  );
}

/**
 * The rail while the chat's rules are read: its head (the rules mark, a bar
 * for the count) and, open, a few rows. It waits 150ms before it shows, so
 * a quick read never flashes (`.skeleton-group` in app.css).
 */
function RailLoading({ open }: { open: boolean }): React.ReactElement {
  const bar = "rounded-sm bg-muted motion-reduce:animate-none";
  return (
    <div role="status" className="skeleton-group flex min-h-0 flex-1 flex-col">
      <span className="sr-only">Reading the rules this chat got</span>
      {open ? (
        <div aria-hidden className="flex flex-col">
          <div className="flex h-9 items-center">
            <span
              className="flex flex-none justify-center"
              style={{ width: RAIL_CLOSED }}
            >
              <Skeleton className={cn("h-2 w-2.5", bar)} />
            </span>
            <Skeleton className={cn("h-2 w-32", bar)} />
          </div>
          {[0.8, 0.62, 0.72].map((share) => (
            <div
              key={share}
              className="flex h-8 items-center pr-3"
              style={{ paddingLeft: RAIL_CLOSED }}
            >
              <Skeleton
                className={cn("h-2", bar)}
                style={{ width: `${share * 100}%` }}
              />
            </div>
          ))}
        </div>
      ) : (
        <div aria-hidden className="flex flex-col items-center gap-0.5 pt-2.5">
          <ScrollText className="size-3.5 text-text-tertiary" />
          <span className="flex h-4 items-center">
            <Skeleton className={cn("h-2 w-2.5", bar)} />
          </span>
        </div>
      )}
    </div>
  );
}

/** How long the coach line stays once it is in view, in ms. */
const COACH_MS = 8000;

/**
 * The one-time coach line: a callout on the popover surface, its caret on the
 * rail head, saying what the rail is. It goes after about 8 s in view, on any
 * click or key anywhere, or when the rail is opened; once per computer.
 */
function CoachLine({
  agentName,
  reduced,
  onDone,
}: {
  agentName: string;
  reduced: boolean;
  onDone: () => void;
}): React.ReactElement {
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const finish = (): void => done.current();
    const timer = window.setTimeout(finish, COACH_MS + (reduced ? 0 : 600));
    window.addEventListener("pointerdown", finish, true);
    window.addEventListener("keydown", finish, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", finish, true);
      window.removeEventListener("keydown", finish, true);
    };
  }, [reduced]);
  return (
    <motion.div
      role="status"
      // Under reduced motion it is simply there.
      initial={reduced ? false : { opacity: 0, x: 4 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0 }}
      transition={reduced ? { duration: 0 } : { ...MESSAGE, delay: 0.6 }}
      className="pointer-events-none absolute right-full top-1.5 z-30 mr-2.5 flex h-7 items-center whitespace-nowrap rounded-md border border-border bg-popover px-2.5 text-xs text-text-primary"
    >
      Harbor gave {agentName} these rules. Press{" "}
      <kbd className="mx-1 rounded border border-border px-1 font-mono text-2xs leading-4 text-text-secondary">
        ]
      </kbd>{" "}
      to see them.
      {/* The caret, on the rail head: the same surface and hairline. */}
      <span
        aria-hidden
        className="absolute -right-[5px] top-[8px] size-2.5 rotate-45 border-r border-t border-border bg-popover"
      />
    </motion.div>
  );
}

/**
 * The closed rail, one button that opens it: a rules mark over the count, then
 * a few group marks rather than one per rule. Something that happened here
 * (learned, stopped, sent back, broke) leads with its own highlighted mark;
 * the rules simply followed are counted by where they came from.
 */
function ClosedRail({
  marks,
  agent,
  head,
  moves,
  reduced,
  onOpen,
}: {
  marks: readonly RailMark[];
  agent: AgentId | null;
  head: string;
  moves: { arrived: ReadonlySet<string>; changed: ReadonlySet<string> };
  reduced: boolean;
  onOpen: () => void;
}): React.ReactElement {
  const groups = useMemo(() => railGroups(marks), [marks]);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpen}
          aria-expanded={false}
          aria-keyshortcuts="]"
          aria-label={head}
          className={cn(
            "flex min-h-0 flex-1 cursor-pointer flex-col items-center gap-3 pt-2.5 transition-colors duration-press hover:bg-accent",
            KM_FOCUS,
          )}
        >
          <span className="flex flex-col items-center gap-0.5 text-text-secondary">
            <ScrollText aria-hidden className="size-3.5" />
            <span className="text-2xs font-medium leading-4 tabular-nums">
              {marks.length}
            </span>
          </span>
          {groups.length > 0 && (
            <span aria-hidden className="h-px w-3 bg-border" />
          )}
          <span className="flex flex-col items-center gap-2.5">
            {groups.map((group) => (
              <GroupMark
                key={group.key}
                group={group}
                agent={agent}
                reduced={reduced}
                moved={group.marks.some(
                  (mark) =>
                    moves.arrived.has(mark.key) || moves.changed.has(mark.key),
                )}
              />
            ))}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent
        side="left"
        sideOffset={8}
        className="max-w-64 border border-border bg-popover px-3 py-2 text-xs text-text-primary"
      >
        {head}
      </TooltipContent>
    </Tooltip>
  );
}

/** One group: its mark, its count under it, and what it is on hover. */
function GroupMark({
  group,
  agent,
  reduced,
  moved,
}: {
  group: RailGroup;
  agent: AgentId | null;
  reduced: boolean;
  moved: boolean;
}): React.ReactElement {
  const settle = useAnimationControls();
  const words = groupWords(group, (id) => AGENTS[id].name);
  const carried =
    group.kind === "agent"
      ? group.marks.find(
          (mark) => mark.carried?.crossAgent && mark.conventionId,
        )
      : undefined;
  const pulse =
    !reduced && moved && (group.kind === "learned" || group.kind === "warning")
      ? group.kind
      : null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span aria-label={words} className="flex flex-col items-center gap-0.5">
          <span className="relative flex size-4 items-center justify-center">
            <motion.span
              className="flex items-center justify-center"
              initial={false}
              animate={settle}
            >
              {group.kind === "agent" ? (
                <AgentLogo id={group.agent} size={14} className="size-3" />
              ) : group.kind === "learned" && agent ? (
                <AgentLogo id={agent} size={14} className="size-3" />
              ) : (
                <span
                  aria-hidden
                  className={cn(
                    "block size-1.5 rounded-full",
                    group.kind === "warning"
                      ? "bg-status-warning"
                      : group.kind === "learned"
                        ? "bg-sun"
                        : "bg-text-tertiary",
                  )}
                />
              )}
            </motion.span>
            {(group.kind === "learned" || group.kind === "warning") && (
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute inset-0 rounded-full border",
                  group.kind === "warning"
                    ? "border-status-warning"
                    : "border-sun",
                )}
              />
            )}
            {pulse && <Ring tone={pulse} />}
            {carried?.carried && carried.conventionId && agent && (
              <Travel
                from={carried.carried.from ?? agent}
                to={agent}
                at={carried.carried.at}
                travel={travelKey(carried.conventionId, agent)}
                reduced={reduced}
                onLanded={() =>
                  void settle.start({
                    scale: [0.96, 1],
                    transition: { duration: SETTLE_S, ease: TRAVEL_EASE },
                  })
                }
              />
            )}
          </span>
          <span
            className={cn(
              "text-2xs leading-3 tabular-nums",
              group.kind === "warning"
                ? "text-status-warning"
                : group.kind === "learned"
                  ? "text-sun-text"
                  : "text-text-tertiary",
            )}
          >
            {group.marks.length}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="left"
        sideOffset={10}
        className="border border-border bg-popover px-2.5 py-1.5 text-xs text-text-primary"
      >
        {words}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Whether the chat column is too narrow to give the open rail its width: the
 * row the rail sits in, less the closed rail, under `NARROW_CHAT`. With it,
 * how far the reply box row (`data-reply-row`) reaches up from the row's
 * bottom, so the rail opened over the chat ends above the box and never
 * hides Send.
 */
function useNarrowChat(): {
  ref: (node: HTMLElement | null) => void;
  is: boolean;
  replyHeight: number;
} {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [is, setIs] = useState(false);
  const [replyHeight, setReplyHeight] = useState(0);
  useEffect(() => {
    const row = node?.parentElement;
    if (!row || typeof ResizeObserver === "undefined") return;
    const reply = row.querySelector<HTMLElement>("[data-reply-row]");
    const read = (): void => {
      const rowBox = row.getBoundingClientRect();
      setIs(rowBox.width - RAIL_CLOSED < NARROW_CHAT);
      setReplyHeight(
        reply
          ? Math.max(0, rowBox.bottom - reply.getBoundingClientRect().top)
          : 0,
      );
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(row);
    if (reply) watch.observe(reply);
    return () => watch.disconnect();
  }, [node]);
  return { ref: setNode, is, replyHeight };
}

/** One rule: its mark in the rail's narrow column, its words beside it when open. */
function RailItem({
  mark,
  open,
  agent,
  threadId,
  arrived,
  changed,
  reduced,
}: {
  mark: RailMark;
  open: boolean;
  agent: AgentId | null;
  threadId: string;
  arrived: boolean;
  changed: boolean;
  reduced: boolean;
}): React.ReactElement {
  const word = stateWord(mark);
  const label = word ? `${mark.text} (${word})` : mark.text;
  return (
    <motion.li
      layout={reduced ? false : "position"}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={reduced ? CROSSFADE : MESSAGE}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={label}
            onClick={() => openMemory(threadId, mark.conventionId)}
            className={cn(
              "group/mark flex w-full items-start text-left transition-colors duration-press hover:bg-accent",
              open ? "min-h-8 py-1.5" : "h-5",
              KM_FOCUS,
            )}
          >
            <span
              className="flex flex-none items-center justify-center"
              style={{ width: RAIL_CLOSED, height: open ? 20 : "100%" }}
            >
              <Glyph
                mark={mark}
                agent={agent}
                arrived={arrived}
                changed={changed}
                reduced={reduced}
              />
            </span>
            {open && (
              <span className="flex min-w-0 flex-1 flex-col pr-3">
                <span
                  dir="auto"
                  className="line-clamp-2 text-2xs leading-4 text-text-secondary group-hover/mark:text-text-primary"
                >
                  {mark.text}
                </span>
                {word && (
                  <span className="mt-0.5 text-2xs leading-4 text-text-tertiary">
                    {word}
                  </span>
                )}
              </span>
            )}
          </button>
        </TooltipTrigger>
        {/* Open, the row says it all; the hover is the narrow rail's. */}
        {!open && (
          <TooltipContent
            side="left"
            sideOffset={8}
            className="max-w-64 border border-border bg-popover px-3 py-2 text-text-primary"
          >
            <MarkCard mark={mark} />
          </TooltipContent>
        )}
      </Tooltip>
    </motion.li>
  );
}

/** The hover: the rule's words, why it was sent, where it was learned, what happened. */
export function MarkCard({ mark }: { mark: RailMark }): React.ReactElement {
  return (
    <span className="flex flex-col gap-1">
      <span dir="auto" className="line-clamp-4 text-xs leading-5">
        {mark.text}
      </span>
      {mark.why && (
        <span className="text-2xs leading-4 text-text-tertiary">
          {mark.why}
        </span>
      )}
      {mark.carried ? (
        <span className="flex items-center gap-1 text-2xs leading-4 text-text-secondary">
          {mark.carried.from && (
            <AgentLogo id={mark.carried.from} size={14} className="size-3" />
          )}
          {carriedWords(mark.carried, (id) => AGENTS[id].name)}
        </span>
      ) : mark.learnedHere ? (
        <span className="text-2xs leading-4 text-sun-text">
          Learned in this chat
        </span>
      ) : null}
      {mark.warning && (
        <span className="break-all text-2xs leading-4 text-status-warning">
          {warningWords(mark.warning)}
        </span>
      )}
    </span>
  );
}

/**
 * The mark itself says where the rule came from at a glance: the logo of the
 * agent it was learned with (12px) when it was learned in a chat, a small
 * neutral dot for a project rule. Its state is a ring: Harbor-coloured when
 * Harbor learned it in this chat, amber when the guard stopped or held a call
 * against it, a turn was sent back for it or a record says it was broken;
 * none while it was simply followed.
 */
function Glyph({
  mark,
  agent,
  arrived,
  changed,
  reduced,
}: {
  mark: RailMark;
  agent: AgentId | null;
  arrived: boolean;
  changed: boolean;
  reduced: boolean;
}): React.ReactElement {
  const source = mark.learnedHere ? agent : (mark.carried?.from ?? null);
  const crossAgent =
    !mark.learnedHere && mark.carried?.crossAgent && mark.carried.from;
  const pulse =
    reduced || !(arrived || changed)
      ? null
      : mark.state === "warning"
        ? "warning"
        : mark.state === "learned" && arrived
          ? "learned"
          : null;
  const settle = useAnimationControls();
  return (
    <span className="relative flex size-4 items-center justify-center">
      <motion.span
        className="flex items-center justify-center"
        initial={false}
        animate={settle}
      >
        {source ? (
          <AgentLogo
            id={source}
            size={14}
            className="size-3 transition-opacity duration-300"
          />
        ) : (
          <span
            aria-hidden
            className={cn(
              "block size-1.5 rounded-full transition-colors duration-300",
              mark.state === "warning"
                ? "bg-status-warning"
                : mark.state === "learned"
                  ? "bg-sun"
                  : "bg-text-tertiary",
            )}
          />
        )}
      </motion.span>
      {mark.state !== "sent" && (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 rounded-full border transition-colors duration-300",
            mark.state === "warning" ? "border-status-warning" : "border-sun",
          )}
        />
      )}
      {pulse && <Ring tone={pulse} />}
      {crossAgent && agent && mark.conventionId && mark.carried && (
        <Travel
          from={mark.carried.from ?? agent}
          to={agent}
          at={mark.carried.at}
          travel={travelKey(mark.conventionId, agent)}
          reduced={reduced}
          onLanded={() =>
            void settle.start({
              scale: [0.96, 1],
              transition: { duration: SETTLE_S, ease: TRAVEL_EASE },
            })
          }
        />
      )}
    </span>
  );
}

/** One ring out from the mark, then gone: a border, never a glow. */
function Ring({ tone }: { tone: "learned" | "warning" }): React.ReactElement {
  return (
    <motion.span
      aria-hidden
      initial={{ opacity: 0.9, scale: 0.6 }}
      animate={{ opacity: 0, scale: 1.7 }}
      transition={{ duration: RING_S, ease: TRAVEL_EASE }}
      className={cn(
        "pointer-events-none absolute inset-0 rounded-full border",
        tone === "warning" ? "border-status-warning" : "border-sun",
      )}
    />
  );
}

interface Anchor {
  /** The mark's centre line, px from the top of the window. */
  top: number;
  /** The rail's left edge, px from the right of the window. */
  right: number;
}

/**
 * The travel, once per rule and agent, ever: "this rule came from Claude Code
 * to Codex". Beside the rail, over the chat's edge, the source agent's logo
 * appears, a Harbor-coloured line draws from it to this agent's logo, the
 * rule's mark in the rail settles (0.96 to 1), and one line says where it was
 * learned ("From Claude Code, Dec 9"), held about 2 s, then all of it fades.
 * Drawn in a portal so the rail's narrow column never clips it.
 */
function Travel({
  from,
  to,
  at,
  travel,
  reduced,
  onLanded,
}: {
  from: AgentId;
  to: AgentId;
  at: string;
  travel: string;
  reduced: boolean;
  onLanded: () => void;
}): React.ReactElement | null {
  const [playing, setPlaying] = useState(
    () => !reduced && !hasTraveled(travel),
  );
  const probe = useRef<HTMLSpanElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const landed = useRef(onLanded);
  landed.current = onLanded;
  useEffect(() => {
    // Nothing to play (seen before, or reduced motion): kept as seen now.
    if (!playing) markTraveled(travel);
  }, [playing, travel]);
  useLayoutEffect(() => {
    if (!playing || !probe.current) return;
    const mark = probe.current.getBoundingClientRect();
    const rail = probe.current.closest("aside")?.getBoundingClientRect();
    setAnchor({
      top: mark.top + mark.height / 2,
      right: window.innerWidth - (rail?.left ?? mark.left) + TRAVEL_GAP,
    });
  }, [playing]);
  useEffect(() => {
    if (!anchor) return;
    const timer = window.setTimeout(
      () => landed.current(),
      TRAVEL_BEATS.land * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [anchor]);
  if (!playing) return null;
  const day = shortDay(at);
  const words = `From ${AGENTS[from].name}${day ? `, ${day}` : ""}`;
  const beat = (start: number, end: number): Transition => ({
    delay: start,
    duration: end - start,
    ease: TRAVEL_EASE,
  });
  return (
    <span ref={probe} aria-hidden className="absolute inset-0">
      {anchor &&
        createPortal(
          // Its own presence: the rail list mounts without entrances
          // (`initial={false}`), which would otherwise skip the travel too.
          <AnimatePresence>
            <motion.div
              key="travel"
              aria-hidden
              data-rail-travel
              className="pointer-events-none fixed z-50 flex h-7 -translate-y-1/2 items-center gap-2 rounded-md border border-border bg-popover px-2 text-2xs text-text-primary"
              style={{ top: anchor.top, right: anchor.right }}
              initial={{ opacity: 0 }}
              animate={{ opacity: [0, 1, 1, 0] }}
              transition={{
                duration: TRAVEL_BEATS.end,
                times: [
                  0,
                  TRAVEL_BEATS.source / TRAVEL_BEATS.end,
                  TRAVEL_BEATS.fade / TRAVEL_BEATS.end,
                  1,
                ],
                ease: "easeOut",
              }}
              onAnimationComplete={() => {
                // Kept once it has been seen whole; cut short, it plays again.
                markTraveled(travel);
                setPlaying(false);
              }}
            >
              <motion.span
                className="flex flex-none"
                initial={{ opacity: 0, scale: 0.85 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={beat(0, TRAVEL_BEATS.source)}
              >
                <AgentLogo id={from} size={16} className="size-4" />
              </motion.span>
              <span className="relative flex h-4 w-7 flex-none items-center">
                <motion.span
                  className="block h-0.5 w-full origin-left rounded-full bg-sun"
                  initial={{ scaleX: 0 }}
                  animate={{ scaleX: 1 }}
                  transition={beat(TRAVEL_BEATS.source, TRAVEL_BEATS.line)}
                />
              </span>
              <motion.span
                className="flex flex-none"
                initial={{ opacity: 0, scale: 0.85 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={beat(TRAVEL_BEATS.line - 0.1, TRAVEL_BEATS.land)}
              >
                <AgentLogo id={to} size={16} className="size-4" />
              </motion.span>
              <motion.span
                className="whitespace-nowrap pl-0.5"
                initial={{ opacity: 0, x: -4 }}
                animate={{ opacity: 1, x: 0 }}
                transition={beat(TRAVEL_BEATS.land - 0.1, TRAVEL_BEATS.words)}
              >
                {words}
              </motion.span>
            </motion.div>
          </AnimatePresence>,
          document.body,
        )}
    </span>
  );
}
