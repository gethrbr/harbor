/**
 * The left column of Threads: search, the project and agent filters, and the
 * threads by day, newest first. Each row shows its agent's logo in colour, a
 * turning ring while that agent is answering, and a dot when the chat moved on
 * since you last had it open.
 *
 * The highlight slides between rows rather than jumping, so the eye can follow
 * j and k down a long list, and "new since you looked" is kept on this
 * computer (see seen.ts) because the chats themselves live on this computer.
 *
 * Each row has a menu (its "..." on hover, or a right click) to rename, pin or
 * mark the thread done. Chats that need you (an approval waiting, or a run
 * that failed or finished since you looked) lead under "Needs you", pinned
 * ones come next, and done ones wait folded in "Done" at the foot
 * (thread-inbox.ts, thread-marks.ts).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AnimatePresence, motion } from "framer-motion";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  CheckCheck,
  CircleCheck,
  CircleDot,
  Clock,
  FolderMinus,
  GitBranch,
  MoreHorizontal,
  PencilLine,
  Pin,
  PinOff,
  Search,
  Trash2,
  Undo2,
  X,
} from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { dayLabel } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import { useWaitingThreads } from "./approvals-store";
import { HOVER_INTENT_MS } from "./chat-prefetch";
import { listMove } from "./list-keys";
import {
  agentIdOf,
  agentName,
  agoLabel,
  type AgentThread,
  type ThreadFilter,
  threadTitle,
} from "./model";
import { FADE, ROW_SPRING } from "./motion";
import {
  PROJECT_COLOUR_NAMES,
  PROJECT_SWATCH,
  setProjectColour,
  useProjectColour,
} from "./project-looks";
import { ProjectMark } from "./project-mark";
import { hasNewActivity, markSeen, useSeenThreads } from "./seen";
import { snoozeOptions, untilLabel } from "./snooze";
import type { NeedsYouReason } from "./thread-inbox";
import { NAME_LIMIT } from "./thread-marks";
import {
  clearSelection,
  noteAnchor,
  selectRange,
  toggleSelected,
  useSelected,
  useSelection,
} from "./thread-selection";
import { inWorktree } from "./worktrees";

/** A day's heading or a thread, in the one flat order the list draws. */
export type ListItem =
  | { readonly kind: "day"; readonly label: string; readonly count: number }
  | { readonly kind: "thread"; readonly thread: AgentThread };

/** The heading over the pinned threads. */
export const PINNED_LABEL = "Pinned";

/** The heading over the chats that need you, which lead the list. */
export const NEEDS_YOU_LABEL = "Needs you";

/** The folded section of chats marked done, at the list's foot. */
export const DONE_LABEL = "Done";

/**
 * The threads with a heading before each day, the ones that need you (given
 * first) under "Needs you", and the pinned ones (given next) under "Pinned".
 * One flat list, so a thread that moves from Yesterday to Today slides there
 * instead of being drawn anew.
 */
export function listItems(
  threads: readonly AgentThread[],
  now: Date,
  pinned: ReadonlySet<string> = NO_IDS,
  needsYou: ReadonlyMap<string, NeedsYouReason> = NO_REASONS,
): ListItem[] {
  const items: ListItem[] = [];
  let heading: { kind: "day"; label: string; count: number } | null = null;
  for (const thread of threads) {
    const label = needsYou.has(thread.id)
      ? NEEDS_YOU_LABEL
      : pinned.has(thread.id)
        ? PINNED_LABEL
        : dayLabel(thread.at, now);
    if (!heading || heading.label !== label) {
      heading = { kind: "day", label, count: 0 };
      items.push(heading);
    }
    heading.count += 1;
    items.push({ kind: "thread", thread });
  }
  return items;
}

/** One filter as a chip that opens its choices: "Project", or the one picked. */
function FilterChip({
  label,
  all,
  value,
  options,
  nameOf,
  onChange,
}: {
  label: string;
  all: string;
  value: string | null;
  options: readonly string[];
  nameOf: (option: string) => string;
  onChange: (value: string | null) => void;
}): React.ReactElement {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* A quiet dropdown, not a filled pill: the list is the content and
            the filters are chrome. Picked, it takes the raised grey so the
            narrowed list says why it is short. */}
        <Button
          variant="ghost"
          className={cn(
            "h-7 max-w-[140px] gap-1 rounded-lg px-2 text-xs font-medium shadow-none",
            value !== null
              ? "bg-neutral-200 text-text-primary hover:bg-neutral-200"
              : "text-text-tertiary hover:bg-accent hover:text-text-secondary",
            KM_FOCUS,
          )}
        >
          <span className="truncate">{value ? nameOf(value) : label}</span>
          <ChevronDown aria-hidden className="!size-3 flex-none opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[180px]">
        <DropdownMenuRadioGroup
          value={value ?? ""}
          onValueChange={(next) => onChange(next === "" ? null : next)}
        >
          <DropdownMenuRadioItem value="">{all}</DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {options.map((option) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {nameOf(option)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Focus: the one project the list keeps to, or all of them. Picked, it shows
 * the project's square and name, and the menu changes that project's colour.
 * The page keeps the pick across restarts (project-looks.ts).
 */
function FocusChip({
  value,
  options,
  onChange,
}: {
  value: string | null;
  options: readonly string[];
  onChange: (value: string | null) => void;
}): React.ReactElement {
  const colour = useProjectColour(value ?? "");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          aria-label={value ? `Focus: ${value}` : "Focus on one project"}
          className={cn(
            "h-7 max-w-[160px] gap-1.5 rounded-lg px-2 text-xs font-medium shadow-none",
            value !== null
              ? "bg-neutral-200 text-text-primary hover:bg-neutral-200"
              : "text-text-tertiary hover:bg-accent hover:text-text-secondary",
            KM_FOCUS,
          )}
        >
          {value && <ProjectMark project={value} size={14} />}
          <span className="truncate">{value ?? "Focus"}</span>
          <ChevronDown aria-hidden className="!size-3 flex-none opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[200px]">
        <DropdownMenuRadioGroup
          value={value ?? ""}
          onValueChange={(next) => onChange(next === "" ? null : next)}
        >
          <DropdownMenuRadioItem value="">All projects</DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option}
              value={option}
              className="gap-2"
            >
              <ProjectMark project={option} size={14} />
              <span className="truncate">{option}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {value && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                {`${value}'s colour`}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={String(colour)}
                  onValueChange={(next) =>
                    setProjectColour(value, Number(next))
                  }
                >
                  {PROJECT_COLOUR_NAMES.map((name, index) => (
                    <DropdownMenuRadioItem
                      key={name}
                      value={String(index)}
                      className="gap-2"
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "size-3.5 flex-none rounded-[3px]",
                          PROJECT_SWATCH[index],
                        )}
                      />
                      {name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A focused list's line for another project's chats that need you. */
export interface ElsewhereCount {
  readonly repo: string;
  readonly count: number;
}

const NO_IDS: ReadonlySet<string> = new Set();
const NO_RUNS = NO_IDS;
const NO_NAMES: Readonly<Record<string, string>> = {};
const NO_COUNTS: ReadonlyMap<string, number> = new Map();
const NO_REASONS: ReadonlyMap<string, NeedsYouReason> = new Map();
const NO_THREADS: readonly AgentThread[] = [];
const NO_ELSEWHERE: readonly ElsewhereCount[] = [];

/**
 * A quiet count on a chat that left things waiting in To fix: grey, as the
 * row's other facts are. Red stays the sidebar's (a notification count).
 */
function ToFixCount({ count }: { count: number }): React.ReactElement {
  const words = `${count} to fix from this chat`;
  return (
    <span
      title={words}
      className="flex-none rounded-md bg-muted px-1 text-2xs leading-4 tabular-nums text-text-secondary"
    >
      <span aria-hidden>{count} to fix</span>
      <span className="sr-only">{words}</span>
    </span>
  );
}

/** What a row's menu can do to its thread; absent, the rows have no menu. */
export interface ThreadRowActions {
  rename: (id: string, name: string) => void;
  pin: (id: string, pinned: boolean) => void;
  /** Mark done (out of the main list until it moves on) or back. */
  archive: (id: string, archived: boolean) => void;
  /** Mark unread (the dot until you open it) or read; absent, no menu item. */
  markUnread?: (id: string, unread: boolean) => void;
  /** Delete from Harbor's list (the page confirms); absent, no menu item. */
  remove?: (id: string) => void;
  /** Remove the worktree Harbor made for the chat (its branch stays); only on such rows. */
  removeWorktree?: (id: string) => void;
  /** Done until then, then back, unread; absent, no Snooze item. */
  snooze?: (id: string, until: Date) => void;
}

export function ThreadList({
  threads,
  total,
  openId,
  onOpen,
  filter,
  onFilter,
  repos,
  agents,
  now,
  running = NO_RUNS,
  names = NO_NAMES,
  pinned = NO_IDS,
  actions,
  needsYou = NO_REASONS,
  done = NO_THREADS,
  doneOpen = false,
  onDoneOpen,
  markedUnread = NO_IDS,
  toFix = NO_COUNTS,
  elsewhere = NO_ELSEWHERE,
  onIntent,
}: {
  /** Focused on one project: the other projects with chats that need you. */
  elsewhere?: readonly ElsewhereCount[];
  /** A row about to be opened (pointer resting on it, or keyboard focus): the page reads it ahead. */
  onIntent?: (id: string) => void;
  /** The threads the filter keeps. */
  threads: readonly AgentThread[];
  /** How many there are before the filter, for the empty line. */
  total: number;
  openId: string | null;
  onOpen: (id: string) => void;
  filter: ThreadFilter;
  onFilter: (next: ThreadFilter) => void;
  repos: readonly string[];
  agents: readonly string[];
  now: Date;
  /** Chats with an agent answering in them now. */
  running?: ReadonlySet<string>;
  /** The names you gave threads, by id. */
  names?: Readonly<Record<string, string>>;
  /** The pinned threads; they come next in `threads`, after the ones that need you. */
  pinned?: ReadonlySet<string>;
  /** Rename, pin and mark done from a row's menu. */
  actions?: ThreadRowActions;
  /** The chats that need you, and why; they come first in `threads`. */
  needsYou?: ReadonlyMap<string, NeedsYouReason>;
  /** The chats marked done, for the folded section at the foot. */
  done?: readonly AgentThread[];
  /** The Done section is open. */
  doneOpen?: boolean;
  onDoneOpen?: (open: boolean) => void;
  /** Threads you marked unread: they show the dot like new activity. */
  markedUnread?: ReadonlySet<string>;
  /** How many things each chat left waiting in To fix, by thread id. */
  toFix?: ReadonlyMap<string, number>;
}): React.ReactElement {
  const items = useMemo(
    () => listItems(threads, now, pinned, needsYou),
    [threads, now, pinned, needsYou],
  );
  const open = useMemo(
    () =>
      threads.find((thread) => thread.id === openId) ??
      done.find((thread) => thread.id === openId) ??
      null,
    [threads, done, openId],
  );
  const seen = useSeenThreads(open);
  // One tab stop for the whole list (the open chat's row, else the first);
  // the arrow keys walk the rest, so Tab leaves the list in one press.
  const firstShown = items.find((item) => item.kind === "thread");
  const tabStopId =
    open?.id ?? (firstShown?.kind === "thread" ? firstShown.thread.id : null);
  // The page passes a new onOpen each render; the rows keep one, so a row
  // only draws again when its own thread, time or state changes.
  const latestOnOpen = useRef(onOpen);
  useEffect(() => {
    latestOnOpen.current = onOpen;
  }, [onOpen]);
  const openRow = useCallback((id: string) => latestOnOpen.current(id), []);
  // The same for the menu's actions, so a rename does not redraw every row.
  const latestActions = useRef(actions);
  useEffect(() => {
    latestActions.current = actions;
  }, [actions]);
  const hasActions = actions !== undefined;
  const canSnooze = actions?.snooze !== undefined;
  const rowActions = useMemo<ThreadRowActions | undefined>(
    () =>
      hasActions
        ? {
            rename: (id, name) => latestActions.current?.rename(id, name),
            pin: (id, next) => latestActions.current?.pin(id, next),
            archive: (id, next) => latestActions.current?.archive(id, next),
            markUnread: (id, next) =>
              latestActions.current?.markUnread?.(id, next),
            remove: (id) => latestActions.current?.remove?.(id),
            removeWorktree: (id) => latestActions.current?.removeWorktree?.(id),
            // Copied like the rest: left out, the row menu never offered Snooze.
            ...(canSnooze
              ? {
                  snooze: (id: string, until: Date) =>
                    latestActions.current?.snooze?.(id, until),
                }
              : {}),
          }
        : undefined,
    [hasActions, canSnooze],
  );
  const intent = useRowIntent(onIntent);
  const filtered =
    filter.query !== "" || filter.repo !== null || filter.agent !== null;
  const row = (thread: AgentThread, isDone: boolean): React.ReactElement => {
    const reason = needsYou.get(thread.id) ?? null;
    const isRunning = running.has(thread.id);
    return (
      <ThreadRow
        key={thread.id}
        thread={thread}
        open={thread.id === openId}
        tabStop={thread.id === tabStopId}
        running={isRunning}
        unread={
          thread.id !== openId &&
          !isRunning &&
          reason !== "failed" &&
          (reason === "finished" ||
            markedUnread.has(thread.id) ||
            hasNewActivity(thread, seen))
        }
        failed={reason === "failed"}
        ago={agoLabel(thread.at, now)}
        onOpen={openRow}
        name={names[thread.id] ?? null}
        pinned={pinned.has(thread.id)}
        archived={isDone}
        actions={rowActions}
        toFix={toFix.get(thread.id) ?? 0}
      />
    );
  };

  return (
    <section
      aria-label="Threads"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="flex flex-none flex-col gap-1 px-3 pb-1 pt-2">
        <label className="flex h-8 w-full min-w-0 items-center gap-2 rounded-full bg-secondary px-3 ring-text-tertiary focus-within:ring-1">
          <Search
            aria-hidden
            className="pointer-events-none size-3.5 flex-none text-text-tertiary"
          />
          <input
            type="search"
            aria-label="Search threads"
            placeholder="Search"
            value={filter.query}
            onChange={(event) =>
              onFilter({ ...filter, query: event.target.value })
            }
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              if (filter.query) onFilter({ ...filter, query: "" });
              else event.currentTarget.blur();
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary [&::-webkit-search-cancel-button]:hidden"
          />
          {filter.query ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Clear the search"
              onClick={() => onFilter({ ...filter, query: "" })}
              className="size-5 flex-none rounded text-text-tertiary hover:text-text-primary [&_svg]:size-3"
            >
              <X />
            </Button>
          ) : null}
        </label>
        {(repos.length > 1 || agents.length > 1) && (
          <div className="-mx-1 flex h-7 items-center gap-0.5">
            {repos.length > 1 && (
              <FocusChip
                value={filter.repo}
                options={repos}
                onChange={(repo) => onFilter({ ...filter, repo })}
              />
            )}
            {agents.length > 1 && (
              <FilterChip
                label="Agent"
                all="All agents"
                value={filter.agent}
                options={agents}
                nameOf={agentName}
                onChange={(agent) => onFilter({ ...filter, agent })}
              />
            )}
          </div>
        )}
        {/* Focused on one project, the others' chats that need you still
            say so, one line each; a click moves Focus there. */}
        {filter.repo !== null &&
          elsewhere.map(({ repo, count }) => (
            <button
              key={repo}
              type="button"
              onClick={() => onFilter({ ...filter, repo })}
              className={cn(
                "flex h-7 items-center gap-2 rounded-lg px-2 text-left text-xs text-text-secondary hover:bg-accent hover:text-text-primary",
                KM_FOCUS,
              )}
            >
              <ProjectMark project={repo} size={14} />
              <span className="min-w-0 truncate">
                <span className="font-medium">{repo}</span>
                {`: ${count} ${count === 1 ? "needs" : "need"} you`}
              </span>
            </button>
          ))}
      </div>
      {items.length === 0 && done.length === 0 ? (
        <div className="flex flex-col items-start gap-3 px-4 py-6">
          <p className="text-xs leading-5 text-text-tertiary">
            {total === 0 || !filtered
              ? "Your agent chats land here."
              : "No thread matches the search and filters."}
          </p>
          {total > 0 && filtered && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onFilter({ query: "", repo: null, agent: null })}
            >
              Clear the search and filters
            </Button>
          )}
        </div>
      ) : (
        <motion.div
          layoutScroll
          data-thread-list
          // The pointer moving again brings hover back (noteListMove).
          onPointerMove={(event) =>
            event.currentTarget.removeAttribute("data-key-nav")
          }
          onPointerOver={(event) => intent.hover(rowIdOf(event.target))}
          onPointerLeave={() => intent.hover(null)}
          onFocus={(event) => intent.focus(rowIdOf(event.target))}
          className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto pb-2"
        >
          <AnimatePresence initial={false}>
            {items.map((item) =>
              item.kind === "day" ? (
                <DayHeading
                  key={`day:${item.label}`}
                  label={item.label}
                  count={item.count}
                />
              ) : (
                row(item.thread, false)
              ),
            )}
            {done.length > 0 && (
              <DoneToggle
                key="done-toggle"
                count={done.length}
                open={doneOpen}
                onToggle={onDoneOpen}
              />
            )}
            {doneOpen && done.map((thread) => row(thread, true))}
          </AnimatePresence>
        </motion.div>
      )}
      {actions && (
        <SelectionBar
          actions={actions}
          pinned={pinned}
          threads={threads}
          done={done}
        />
      )}
    </section>
  );
}

/**
 * Under the list once chats are picked (Cmd+click, Shift+click): one action
 * for all of them. Esc or the X lets go. Deleting stays one chat at a time.
 */
function SelectionBar({
  actions,
  pinned,
  threads,
  done,
}: {
  actions: ThreadRowActions;
  pinned: ReadonlySet<string>;
  threads: readonly AgentThread[];
  done: readonly AgentThread[];
}): React.ReactElement | null {
  const picked = useSelection();
  const count = picked.size;
  useEffect(() => {
    if (count === 0) return;
    const letGo = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      clearSelection();
    };
    window.addEventListener("keydown", letGo);
    return () => window.removeEventListener("keydown", letGo);
  }, [count]);
  if (count === 0) return null;
  const words = count === 1 ? "1 chat picked" : `${count} chats picked`;
  const ids = [...picked];
  const doneIds = new Set(done.map((thread) => thread.id));
  const allDone = ids.every((id) => doneIds.has(id));
  const allPinned = ids.every((id) => pinned.has(id));
  const forAll = (act: (id: string) => void) => (): void => {
    for (const id of ids) act(id);
    clearSelection();
  };
  return (
    <div
      role="toolbar"
      aria-label={words}
      className="mx-1.5 mb-1.5 flex flex-col gap-1.5 rounded-lg border border-border bg-secondary p-2"
    >
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-xs font-medium text-text-primary">{words}</span>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Let go of the picked chats (Esc)"
          title="Let go (Esc)"
          onClick={clearSelection}
          className="size-5 rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5"
        >
          <X />
        </Button>
      </div>
      <div className="flex flex-wrap gap-1">
        <Button
          variant="ghost"
          size="sm"
          onClick={forAll((id) => actions.archive(id, !allDone))}
          className="h-7 gap-1.5 px-2 text-xs [&_svg]:size-3.5"
        >
          {allDone ? <Undo2 aria-hidden /> : <CircleCheck aria-hidden />}
          {allDone ? "Move out of Done" : "Mark as done"}
        </Button>
        {!allDone && (
          <Button
            variant="ghost"
            size="sm"
            onClick={forAll((id) => actions.pin(id, !allPinned))}
            className="h-7 gap-1.5 px-2 text-xs [&_svg]:size-3.5"
          >
            {allPinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
            {allPinned ? "Unpin" : "Pin"}
          </Button>
        )}
        {!allDone && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              // The dot is new activity (seen.ts) or one you put back by hand.
              markSeen(threads.filter((thread) => picked.has(thread.id)));
              forAll((id) => actions.markUnread?.(id, false))();
            }}
            className="h-7 gap-1.5 px-2 text-xs [&_svg]:size-3.5"
          >
            <CheckCheck aria-hidden />
            Mark as read
          </Button>
        )}
      </div>
    </div>
  );
}

/** The thread id of the row an event happened in, or null. */
function rowIdOf(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return (
    target.closest<HTMLElement>("button[data-thread-id]")?.dataset.threadId ??
    null
  );
}

/**
 * Intent to open a row: focus says it at once; the pointer says it once it
 * has rested on one row for `HOVER_INTENT_MS`, so a pointer crossing the
 * list reads nothing.
 */
function useRowIntent(onIntent: ((id: string) => void) | undefined): {
  hover: (id: string | null) => void;
  focus: (id: string | null) => void;
} {
  const latest = useRef(onIntent);
  latest.current = onIntent;
  const timer = useRef<{ id: string; handle: number } | null>(null);
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current.handle);
    },
    [],
  );
  return useMemo(
    () => ({
      hover: (id) => {
        if (timer.current?.id === id) return;
        if (timer.current) window.clearTimeout(timer.current.handle);
        timer.current = null;
        if (id === null || !latest.current) return;
        const handle = window.setTimeout(() => {
          timer.current = null;
          latest.current?.(id);
        }, HOVER_INTENT_MS);
        timer.current = { id, handle };
      },
      focus: (id) => {
        if (id !== null) latest.current?.(id);
      },
    }),
    [],
  );
}

const DayHeading = memo(function DayHeading({
  label,
  count,
}: {
  label: string;
  count: number;
}): React.ReactElement {
  return (
    <motion.h3
      layout="position"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: FADE }}
      transition={{ layout: ROW_SPRING, default: FADE }}
      className="sticky top-0 z-20 flex h-8 items-end gap-1.5 bg-background px-4 pb-1.5 text-xs text-text-tertiary"
    >
      {label}
      <span className="font-normal tabular-nums">{count}</span>
    </motion.h3>
  );
});

/**
 * The line that opens and folds the chats marked done. It sits in the list
 * after the last chat, so a chat marked done slides down into it.
 */
const DoneToggle = memo(function DoneToggle({
  count,
  open,
  onToggle,
}: {
  count: number;
  open: boolean;
  onToggle?: (open: boolean) => void;
}): React.ReactElement {
  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: FADE }}
      transition={{ layout: ROW_SPRING, default: FADE }}
      className="px-1.5 pt-2"
    >
      <Button
        variant="ghost"
        aria-expanded={open}
        disabled={!onToggle}
        onClick={() => onToggle?.(!open)}
        className={cn(
          "h-7 w-full justify-start gap-1.5 rounded-md px-2.5 text-xs font-medium text-text-tertiary hover:text-text-primary",
          KM_FOCUS,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 transition-transform duration-fast",
            open && "rotate-90",
          )}
        />
        {DONE_LABEL}
        <span className="font-normal tabular-nums">{count}</span>
      </Button>
    </motion.div>
  );
});

/**
 * The chat's project square (project-mark.tsx), or the agent's 16px logo when
 * it has no project, level with the title line: two projects' chats never look
 * alike (founder mixed up a Sway and a Harbor chat twice, 12-14). While the agent
 * answers, a short arc turns slowly around it; under reduced motion it stands
 * still.
 */
function AgentMark({
  vendor,
  running,
  project = null,
  cwd = null,
}: {
  vendor: string;
  running: boolean;
  /** A folder of the project, where its own icon is looked for. */
  cwd?: string | null;
  /** The chat's project: its square stands in for the agent's logo. */
  project?: string | null;
}): React.ReactElement {
  const agent = agentIdOf(vendor);
  return (
    <span
      aria-hidden
      className="relative grid size-4 flex-none place-items-center"
    >
      {project ? (
        <ProjectMark project={project} cwd={cwd} />
      ) : agent ? (
        <AgentLogo id={agent} size={16} />
      ) : (
        <span className="text-2xs font-medium uppercase text-text-tertiary">
          {vendor.slice(0, 1)}
        </span>
      )}
      <AnimatePresence>
        {running && (
          <motion.svg
            key="ring"
            viewBox="0 0 28 28"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={FADE}
            className="absolute -inset-1 size-6"
          >
            <circle
              cx="14"
              cy="14"
              r="13"
              fill="none"
              strokeWidth="1.25"
              className="stroke-sun/20"
            />
            <circle
              cx="14"
              cy="14"
              r="13"
              fill="none"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeDasharray="18 64"
              className="origin-center animate-spin stroke-sun [animation-duration:1.8s] motion-reduce:animate-none"
            />
          </motion.svg>
        )}
      </AnimatePresence>
    </span>
  );
}

/** The row mark's words for work its agent left running in the background. */
export function backgroundTitle(count: number): string {
  return count === 1
    ? "1 task still running in the background"
    : `${count} tasks still running in the background`;
}

/**
 * The end of a row's meta line (the time, or "Answering", "Failed", "Needs
 * your OK") gives its place to the row's "..." while the pointer is on the
 * row, a key has focus in it, or its menu is open. It fades, so nothing moves.
 */
const ROW_END =
  "transition-opacity duration-fast group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 group-has-[[data-state=open]]/row:opacity-0";

/** The menu's key hints, as the page's keys read them (use-thread-keys.ts). */
const MENU_KEYS = { rename: "N", pin: "P", archive: "E" } as const;

/**
 * A row's "..." menu: rename, pin, mark done. It opens from the button that
 * shows on hover or focus, or from a right click anywhere on the row.
 */
function RowMenu({
  thread,
  pinned,
  archived,
  open,
  onOpenChange,
  onRename,
  actions,
  unread = false,
}: {
  thread: AgentThread;
  pinned: boolean;
  archived: boolean;
  /** The row shows the dot now: "Mark as unread" is left out. */
  unread?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: () => void;
  actions: ThreadRowActions;
}): React.ReactElement {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Thread actions"
          // Out of the Tab order: the row opens this menu from the keys
          // (the menu key, or Shift+F10), so one row is one stop, not two.
          tabIndex={-1}
          className={cn(
            // It takes the end slot of the meta line, where the time sits
            // (ROW_END), and shows when the time hides: the dots line up
            // with the time's right edge (16px in) and centre on that 16px
            // line (5px under it).
            "absolute bottom-[3px] right-[13px] z-10 size-5 rounded-md text-text-tertiary opacity-0 transition-opacity duration-fast hover:text-text-primary focus-visible:opacity-100 group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100 data-[state=open]:opacity-100 [&_svg]:size-3.5",
            KM_FOCUS,
          )}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-[180px]"
        // The menu gives focus back to its button, not to the rename field.
        onCloseAutoFocus={(event) => event.preventDefault()}
        // The keys the menu shows work while it is open, on this row: the
        // page's own keys stand down under an open menu, and the menu's
        // type-to-find would otherwise take the letter.
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          const key = event.key.toUpperCase();
          const act =
            key === MENU_KEYS.rename
              ? onRename
              : key === MENU_KEYS.pin && !archived
                ? () => actions.pin(thread.id, !pinned)
                : key === MENU_KEYS.archive
                  ? () => actions.archive(thread.id, !archived)
                  : null;
          if (act === null || event.shiftKey) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(false);
          act();
        }}
      >
        <DropdownMenuItem onSelect={onRename} className="gap-2 text-xs">
          <PencilLine aria-hidden className="size-3.5" />
          Rename
          <DropdownMenuShortcut>{MENU_KEYS.rename}</DropdownMenuShortcut>
        </DropdownMenuItem>
        {!archived && (
          <DropdownMenuItem
            onSelect={() => actions.pin(thread.id, !pinned)}
            className="gap-2 text-xs"
          >
            {pinned ? (
              <PinOff aria-hidden className="size-3.5" />
            ) : (
              <Pin aria-hidden className="size-3.5" />
            )}
            {pinned ? "Unpin" : "Pin to the top"}
            <DropdownMenuShortcut>{MENU_KEYS.pin}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          onSelect={() => actions.archive(thread.id, !archived)}
          className="gap-2 text-xs"
        >
          {archived ? (
            <Undo2 aria-hidden className="size-3.5" />
          ) : (
            <CircleCheck aria-hidden className="size-3.5" />
          )}
          {archived ? "Move out of Done" : "Mark as done"}
          <DropdownMenuShortcut>{MENU_KEYS.archive}</DropdownMenuShortcut>
        </DropdownMenuItem>
        {actions.snooze && !archived && (
          <SnoozeItems thread={thread} snooze={actions.snooze} />
        )}
        {actions.markUnread && !unread && (
          <DropdownMenuItem
            onSelect={() => actions.markUnread?.(thread.id, true)}
            className="gap-2 text-xs"
          >
            <CircleDot aria-hidden className="size-3.5" />
            Mark as unread
          </DropdownMenuItem>
        )}
        {actions.removeWorktree && inWorktree(thread) && (
          <DropdownMenuItem
            onSelect={() => actions.removeWorktree?.(thread.id)}
            className="gap-2 text-xs"
          >
            <FolderMinus aria-hidden className="size-3.5" />
            Remove worktree...
          </DropdownMenuItem>
        )}
        {actions.remove && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => actions.remove?.(thread.id)}
              className="gap-2 text-xs"
            >
              <Trash2 aria-hidden className="size-3.5" />
              Delete from Harbor...
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "Snooze", beside "Mark as done": done until a time, then back, unread. */
function SnoozeItems({
  thread,
  snooze,
}: {
  thread: AgentThread;
  snooze: (id: string, until: Date) => void;
}): React.ReactElement {
  // Read when the menu opens, so the times are this minute's.
  const now = new Date();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className="gap-2 text-xs">
        <Clock aria-hidden className="size-3.5" />
        Snooze
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-[200px]">
        {snoozeOptions(now).map((option) => (
          <DropdownMenuItem
            key={option.choice}
            onSelect={() => snooze(thread.id, option.until)}
            className="gap-2 text-xs"
          >
            {option.label}
            <span className="ml-auto pl-4 tabular-nums text-text-tertiary">
              {untilLabel(option.until, now)}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The field a row's title turns into while you rename it. */
function RenameField({
  initial,
  onDone,
}: {
  initial: string;
  /** The new name, or null when the rename was called off. */
  onDone: (name: string | null) => void;
}): React.ReactElement {
  const [value, setValue] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const finish = (name: string | null): void => {
    if (finished.current) return;
    finished.current = true;
    onDone(name);
  };
  return (
    <input
      ref={field}
      aria-label="Thread name"
      value={value}
      maxLength={NAME_LIMIT}
      dir="auto"
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          finish(value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      }}
      className="h-5 min-w-0 flex-1 rounded-sm bg-background px-1 text-xs font-medium leading-4 text-text-primary outline-none ring-1 ring-text-tertiary"
    />
  );
}

/** Ask the open row to start a rename (N on the page). */
export const RENAME_EVENT = "harbor:threads:rename";

/** The keys a row answers, as the list keys they mean. */
const ROW_KEYS: Readonly<Record<string, string>> = {
  ArrowDown: "ArrowDown",
  ArrowUp: "ArrowUp",
  j: "ArrowDown",
  k: "ArrowUp",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Home: "Home",
  End: "End",
};

/**
 * Says how the open row is about to move. By key, hover is held back until
 * the pointer moves, so only the open row is lit, as in Linear.
 */
export function noteListMove(by: "key" | "pointer", within?: Element): void {
  if (by !== "key") return;
  const list =
    within?.closest("[data-thread-list]") ??
    document.querySelector("[data-thread-list]");
  list?.setAttribute("data-key-nav", "");
}

/**
 * After a key opened thread `id` from the page (J, K, Cmd+Shift+], Cmd+1):
 * its row comes into view, and takes focus if focus was in the list, so the
 * focus ring follows the open row instead of staying behind.
 */
export function showRowByKey(id: string): void {
  noteListMove("key");
  const row = document.querySelector<HTMLElement>(
    `button[data-thread-id="${CSS.escape(id)}"]`,
  );
  if (!row) return;
  if (document.activeElement?.closest("[data-thread-list]")) {
    row.focus({ preventScroll: true });
  }
  row.scrollIntoView?.({ block: "nearest" });
}

/**
 * The row a list key moves to from `from` (the arrows one, PageUp and
 * PageDown a page, Home and End the ends), or null.
 */
function rowFor(from: HTMLElement, key: string): HTMLElement | null {
  const list = from.closest("[data-thread-list]") ?? document;
  const rows = [
    ...list.querySelectorAll<HTMLElement>("button[data-thread-id]"),
  ];
  const to = listMove(key, rows.indexOf(from), rows.length);
  const row = to === null ? undefined : rows[to];
  return row && row !== from ? row : null;
}

/** The list a row sits in. */
function listOf(row: HTMLElement): HTMLElement | null {
  return row.closest<HTMLElement>('section[aria-label="Threads"]');
}

/** The chats the list shows, top to bottom (Shift+click picks a run of them). */
function listedIds(row: HTMLElement): string[] {
  const rows = listOf(row)?.querySelectorAll<HTMLElement>("[data-thread-id]");
  return [...(rows ?? [])].flatMap((each) =>
    each.dataset.threadId ? [each.dataset.threadId] : [],
  );
}

/** The chat open now, as the list shows it. */
function openIn(row: HTMLElement): string | null {
  return (
    listOf(row)?.querySelector<HTMLElement>("[data-thread-id][aria-current]")
      ?.dataset.threadId ?? null
  );
}

const ThreadRow = memo(function ThreadRow({
  thread,
  open,
  tabStop = false,
  running,
  unread,
  failed = false,
  ago,
  onOpen,
  name = null,
  pinned = false,
  archived = false,
  actions,
  toFix = 0,
}: {
  thread: AgentThread;
  open: boolean;
  /** The list's one Tab stop; the arrow keys reach the other rows. */
  tabStop?: boolean;
  running: boolean;
  unread: boolean;
  /** Its last run failed since you last looked. */
  failed?: boolean;
  ago: string;
  onOpen: (id: string) => void;
  /** The name you gave it; null shows its first words. */
  name?: string | null;
  pinned?: boolean;
  /** The row sits in the Done section. */
  archived?: boolean;
  actions?: ThreadRowActions;
  /** Things this chat left waiting in To fix. */
  toFix?: number;
}): React.ReactElement {
  const where = [thread.repo, thread.branch].filter(Boolean).join(" on ");
  // With the project's square leading the row, the agent's small logo opens
  // the second line, so a row still says which agent it is.
  const agent = thread.repo ? agentIdOf(thread.vendor) : null;
  const waiting = useWaitingThreads().has(thread.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const selected = useSelected(thread.id);
  const title = name ?? threadTitle(thread);
  // N on the page renames the open thread's row.
  useEffect(() => {
    if (!open || !actions) return;
    const start = (event: Event): void => {
      if ((event as CustomEvent<string>).detail === thread.id) {
        setRenaming(true);
      }
    };
    window.addEventListener(RENAME_EVENT, start);
    return () => window.removeEventListener(RENAME_EVENT, start);
  }, [open, actions, thread.id]);
  const finishRename = (next: string | null): void => {
    setRenaming(false);
    if (next !== null && next.trim() !== title) {
      actions?.rename(
        thread.id,
        next.trim() === threadTitle(thread) ? "" : next,
      );
    }
  };
  // The 16px mark sits on the title's 20px line, 2px down, not above it.
  const mark = (
    <span className="relative mt-0.5">
      <AgentMark
        vendor={thread.vendor}
        running={running}
        project={thread.repo ?? null}
        cwd={thread.cwd}
      />
    </span>
  );
  const rowClass = cn(
    // OpenBot's row (2026-12-13): a 20px title and a 16px line, 2px between,
    // 8px around. The hover snaps on with no fade and the press sinks a hair.
    // scroll-mt-8: a row scrolled into view by key clears the sticky h-8 day heading.
    "relative grid w-full scroll-mt-8 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 rounded-lg p-2 text-left transition-transform duration-base ease-standard active:scale-[0.99]",
    !open && "hover:bg-secondary",
    // Moving by key: no hover light under a resting pointer.
    !open && "[[data-key-nav]_&]:hover:bg-transparent",
    KM_FOCUS,
  );
  // The open row's fill appears in place, as in Linear: a click lands on a row
  // the hover already lit, so nothing moves. A shared fill sliding between rows
  // crossed day headings and the scroll edge and read as lag (founder, 12-12).
  const highlight = (open || selected) && (
    <span
      aria-hidden
      className={cn(
        "absolute inset-0 rounded-lg",
        selected ? "bg-highlight" : "bg-secondary",
      )}
    />
  );
  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: FADE }}
      transition={{ layout: ROW_SPRING, default: FADE }}
      className="group/row relative px-1.5"
      onContextMenu={
        actions && !renaming
          ? (event) => {
              event.preventDefault();
              setMenuOpen(true);
            }
          : undefined
      }
    >
      {renaming ? (
        <div className={cn(rowClass, "bg-accent")}>
          {mark}
          <span className="relative flex min-w-0 flex-col gap-y-0.5">
            <RenameField initial={title} onDone={finishRename} />
            <span className="truncate text-xs leading-4 text-text-tertiary">
              Enter keeps it, Esc leaves it. Empty gives back its own name.
            </span>
          </span>
        </div>
      ) : (
        <button
          type="button"
          data-thread-id={thread.id}
          aria-current={open || undefined}
          data-selected={selected || undefined}
          tabIndex={tabStop ? 0 : -1}
          onKeyDown={(event) => {
            const plain = !(
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey
            );
            const key = plain ? (ROW_KEYS[event.key] ?? null) : null;
            if (key) {
              // The row the key reaches takes focus and opens, so the ring
              // and the open row never part (J and K too, from a row).
              event.preventDefault();
              const row = rowFor(event.currentTarget, key);
              const id = row?.dataset.threadId;
              if (!row || !id) return;
              noteListMove("key", row);
              row.focus({ preventScroll: true });
              onOpen(id);
              row.scrollIntoView?.({ block: "nearest" });
            } else if (
              actions &&
              (event.key === "ContextMenu" ||
                (event.key === "F10" && event.shiftKey))
            ) {
              event.preventDefault();
              setMenuOpen(true);
            }
          }}
          onClick={(event) => {
            // Cmd+click picks the row, Shift+click the rows up to it, for one
            // action on all of them (the bar under the list); a plain click opens.
            if (actions && (event.metaKey || event.ctrlKey)) {
              toggleSelected(thread.id, openIn(event.currentTarget));
              return;
            }
            if (actions && event.shiftKey) {
              selectRange(
                thread.id,
                listedIds(event.currentTarget),
                openIn(event.currentTarget),
              );
              return;
            }
            clearSelection();
            noteAnchor(thread.id);
            noteListMove("pointer");
            onOpen(thread.id);
          }}
          onDoubleClick={actions ? () => setRenaming(true) : undefined}
          className={rowClass}
        >
          {highlight}
          {mark}
          <span className="relative grid min-w-0 grid-cols-[minmax(0,1fr)] gap-y-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <span
                dir="auto"
                className={cn(
                  "min-w-0 flex-1 truncate text-start text-[15px] font-medium leading-5 tracking-[-0.1px]",
                  open || unread || failed || waiting
                    ? "text-text-primary"
                    : "text-text-secondary",
                )}
              >
                {/* A new title (the AI one landing, a rename) crossfades in; the first shows as is. */}
                <AnimatePresence initial={false} mode="wait">
                  <motion.span
                    key={title}
                    dir="auto"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={FADE}
                  >
                    {title}
                  </motion.span>
                </AnimatePresence>
              </span>
              <AnimatePresence initial={false}>
                {unread && (
                  <motion.span
                    key="unread"
                    aria-hidden
                    initial={{ opacity: 0, scale: 0.4 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.4 }}
                    transition={FADE}
                    className="size-1.5 flex-none rounded-full bg-sun"
                  />
                )}
              </AnimatePresence>
            </span>
            <span className="flex items-center gap-2 text-xs leading-4 text-text-tertiary">
              <span className="flex min-w-0 flex-1 items-center gap-1">
                {agent && (
                  <span title={agentName(thread.vendor)} className="flex-none">
                    <AgentLogo id={agent} size={14} />
                  </span>
                )}
                <span className="min-w-0 truncate">
                  {where || agentName(thread.vendor)}
                </span>
              </span>
              {toFix > 0 && <ToFixCount count={toFix} />}
              {inWorktree(thread) && (
                <span
                  title={`In a worktree of its own${thread.branch ? ` on ${thread.branch}` : ""}`}
                  className="flex flex-none items-center gap-0.5"
                >
                  <GitBranch aria-hidden className="size-3" />
                  <span className="sr-only">In a worktree</span>
                </span>
              )}
              {(thread.background ?? 0) > 0 && (
                <span
                  data-background-mark
                  title={backgroundTitle(thread.background ?? 0)}
                  className="flex flex-none items-center"
                >
                  <Activity
                    aria-hidden
                    className="size-3 motion-safe:animate-pulse"
                  />
                  <span className="sr-only">
                    {backgroundTitle(thread.background ?? 0)}
                  </span>
                </span>
              )}
              <span className={cn("flex flex-none", actions && ROW_END)}>
                {waiting ? (
                  <span className="flex-none font-medium text-sun-text">
                    Needs your OK
                  </span>
                ) : running ? (
                  <span className="flex-none font-medium text-sun-text">
                    Answering
                  </span>
                ) : failed ? (
                  <span className="flex-none font-medium text-destructive">
                    Failed
                  </span>
                ) : (
                  <span className="min-w-3.5 flex-none text-end tabular-nums">
                    {ago}
                  </span>
                )}
              </span>
            </span>
          </span>
          {pinned && <span className="sr-only">Pinned.</span>}
          {unread && (
            <span className="sr-only">New since you last looked.</span>
          )}
        </button>
      )}
      {actions && !renaming && (
        <RowMenu
          thread={thread}
          pinned={pinned}
          archived={archived}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onRename={() => setRenaming(true)}
          unread={unread}
          actions={actions}
        />
      )}
    </motion.div>
  );
});
