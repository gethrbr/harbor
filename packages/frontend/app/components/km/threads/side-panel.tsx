/**
 * The right of Threads, in four tabs: Memory (what Harbor gave the agent in
 * this chat), Changes (what the agent changed in its folder), Scripts (the
 * folder's scripts, run from here, their output streamed) and PR (the pull requests
 * the chat worked on and the branch's, on GitHub, and their CI checks). The tabs are
 * a real tablist: the arrow keys, Home and End move between them. Changes
 * carries its counts in the tab, so the numbers show while Memory is open.
 *
 * The tabs are Linear's text tabs: the open one in full colour over a 2px bar,
 * the rest grey, counts quiet. A click does not focus a tab (no ring on a
 * mouse press); the keyboard does, with a quiet ring. Every tab's content is
 * built from `panel-frame.tsx`, so padding, bar height, rows and type match.
 * A tab is one entry in `TABS` and `TAB_WORDS` (and its widths).
 */
import { useId, useRef, useState } from "react";

import { motion, useReducedMotion } from "framer-motion";
import { X } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { type ChangesScope, scopedFiles, totalsOf } from "./changes-model";
import { ChangesPanel } from "./changes-panel";
import { GuardrailsHere } from "./chat-guardrails";
import { HandoffRows } from "./handoff-parts";
import type { HandoffMark } from "./handoffs";
import { ThreadMemoryCard } from "./memory-card";
import {
  type AgentThread,
  agentName,
  type ThreadBlock,
  type ThreadLearning,
  type ThreadPr,
  type ThreadUsage,
} from "./model";
import { FADE, ROW_SPRING } from "./motion";
import { PanelScroll } from "./panel-frame";
import { PrPanel, useThreadPrs } from "./pr-panel";
import { ScriptsPanel } from "./scripts-panel";
import { cannotReadChanges, useThreadChanges } from "./use-thread-changes";

/** No calls stopped: one array, so the card's inputs stay the same between renders. */
const NO_BLOCKS: readonly ThreadBlock[] = [];

export type SideTab = "memory" | "changes" | "scripts" | "pr";

const TABS: readonly SideTab[] = ["memory", "changes", "scripts", "pr"];

/** The tab `by` places from `tab`, round the ends (Ctrl+Tab on the page). */
export function sideTabAfter(tab: SideTab, by: 1 | -1): SideTab {
  const at = TABS.indexOf(tab);
  return TABS[(at + by + TABS.length) % TABS.length] ?? tab;
}

const TAB_WORDS: Record<SideTab, string> = {
  memory: "Memory",
  changes: "Changes",
  scripts: "Scripts",
  pr: "PR",
};

/** The column is wider on Changes: a diff needs room a list of counts does not. */
export const SIDE_WIDTH: Record<SideTab, number> = {
  memory: 320,
  changes: 520,
  scripts: 440,
  pr: 440,
};

/** The same, floating over a narrow window's chat. */
export const FLOATING_WIDTH: Record<SideTab, number> = {
  memory: 336,
  changes: 560,
  scripts: 480,
  pr: 480,
};

export function ThreadSidePanel({
  thread,
  tab,
  onTab,
  running,
  learned = null,
  blocked: stopped = NO_BLOCKS,
  edited = null,
  usage = null,
  prs = null,
  onUndoLearning,
  onSendToChat,
  onClose,
  className,
  handoffs,
  reading = false,
}: {
  thread: AgentThread;
  /** The chat itself is still being read: what it learned and stopped is not known yet. */
  reading?: boolean;
  /** The handoffs this chat left or picked up, for the Thread section. */
  handoffs?: readonly HandoffMark[];
  /** What Harbor learned in this chat; null when Harbor could not be asked. */
  learned?: readonly ThreadLearning[] | null;
  /** What Harbor's guard stopped in this chat. */
  blocked?: readonly ThreadBlock[];
  /** The files this chat's own tool calls changed; null when nobody can say. */
  edited?: readonly string[] | null;
  /** The tokens the chat used and a cost estimate; null while unknown. */
  usage?: ThreadUsage | null;
  /** The pull requests this chat worked on, for the PR tab; null while unknown. */
  prs?: readonly ThreadPr[] | null;
  /** Undo on a learning; absent when there is no Harbor to ask. */
  onUndoLearning?: (learning: ThreadLearning) => Promise<boolean>;
  tab: SideTab;
  onTab: (tab: SideTab) => void;
  /** The agent is answering in this chat now: its changes are read every 5 seconds. */
  running: boolean;
  /** Puts words in this chat's box: the Scripts tab's "Send output to chat". */
  onSendToChat?: (text: string) => boolean;
  /** Shown as a close button when the panel floats over the chat. */
  onClose?: () => void;
  className?: string;
}): React.ReactElement {
  const id = useId();
  const calm = useReducedMotion() ?? false;
  const tabRefs = useRef<Record<SideTab, HTMLButtonElement | null>>({
    memory: null,
    changes: null,
    scripts: null,
    pr: null,
  });
  const blocked = cannotReadChanges(thread.cwd);
  // The chat's own files get the diff cap first, so "This chat" always has its diffs.
  const changes = useThreadChanges(thread.cwd, running, edited);
  // The PR tab's reads, shared with it: the label carries its failing checks.
  const { failing } = useThreadPrs(thread.cwd, tab === "pr", prs);
  const view = changes.data ?? null;
  // The scope the person picked, for this thread only: another chat starts on its own default.
  const [picked, setPicked] = useState<{
    id: string;
    scope: ChangesScope;
  } | null>(null);
  const scoped =
    view?.kind === "files"
      ? scopedFiles(
          view,
          edited,
          thread.cwd,
          picked?.id === thread.id ? picked.scope : null,
        )
      : null;
  const totals = scoped ? totalsOf(scoped.files) : null;

  const move = (event: React.KeyboardEvent): void => {
    const at = TABS.indexOf(tab);
    const next =
      event.key === "ArrowRight"
        ? TABS[(at + 1) % TABS.length]
        : event.key === "ArrowLeft"
          ? TABS[(at - 1 + TABS.length) % TABS.length]
          : event.key === "Home"
            ? TABS[0]
            : event.key === "End"
              ? TABS[TABS.length - 1]
              : undefined;
    if (!next) return;
    event.preventDefault();
    onTab(next);
    tabRefs.current[next]?.focus();
  };

  return (
    // `data-side-panel`: F6 finds the panel by it (page-regions.ts).
    <div data-side-panel="" className={cn("flex min-h-0 flex-col", className)}>
      <div className="flex h-11 flex-none items-stretch justify-between gap-2 border-b border-border pl-2 pr-3">
        <div
          role="tablist"
          aria-label="About this thread"
          className="flex min-w-0 items-stretch gap-0.5 overflow-hidden"
        >
          {TABS.map((name) => {
            const on = name === tab;
            return (
              <button
                key={name}
                ref={(node) => {
                  tabRefs.current[name] = node;
                }}
                type="button"
                role="tab"
                id={`${id}-${name}-tab`}
                aria-selected={on}
                aria-controls={`${id}-${name}`}
                tabIndex={on ? 0 : -1}
                // A mouse press does not take focus, so no ring is drawn on a click;
                // Tab and the arrow keys still focus the tab, with the quiet ring below.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onTab(name)}
                onKeyDown={move}
                className={cn(
                  "relative flex flex-none select-none items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-xs font-medium outline-none transition-colors duration-press focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50 active:text-text-primary",
                  on
                    ? "text-text-primary"
                    : "text-text-tertiary hover:text-text-secondary",
                )}
              >
                {on && (
                  <motion.span
                    layoutId={`${id}-under`}
                    aria-hidden
                    transition={calm ? { duration: 0 } : ROW_SPRING}
                    className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-text-primary"
                  />
                )}
                <span className="relative">{TAB_WORDS[name]}</span>
                {name === "pr" && failing > 0 && (
                  <span className="relative font-normal tabular-nums text-status-danger">
                    {failing.toLocaleString("en-US")}
                    <span className="sr-only"> failing</span>
                  </span>
                )}
                {name === "changes" && totals && (
                  <span className="font-normal tabular-nums text-text-tertiary">
                    {totals.files.toLocaleString("en-US")}
                    <span className="sr-only">
                      {totals.files === 1 ? " file" : " files"}
                    </span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {onClose && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Close panel"
            onClick={onClose}
            className={cn(
              "size-6 flex-none self-center rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
              KM_FOCUS,
            )}
          >
            <X />
          </Button>
        )}
      </div>
      {/* The tab swaps at once, as Linear's do: only the new one fades in.
          A fade-out kept the old tab drawn under the new one when it was
          heavy (hundreds of changed files). */}
      <motion.div
        key={tab}
        role="tabpanel"
        id={`${id}-${tab}`}
        aria-labelledby={`${id}-${tab}-tab`}
        initial={calm ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={FADE}
        className="flex min-h-0 flex-1 flex-col"
      >
        {tab === "memory" ? (
          <PanelScroll>
            <ThreadMemoryCard
              thread={thread}
              learned={learned}
              reading={reading}
              blocked={stopped}
              edited={edited}
              usage={usage}
              onUndoLearning={onUndoLearning}
              guardrails={<GuardrailsHere />}
              threadRows={
                handoffs && handoffs.length > 0 ? (
                  <HandoffRows marks={handoffs} />
                ) : null
              }
              bare
              className="min-h-full flex-none overflow-y-visible"
            />
          </PanelScroll>
        ) : tab === "pr" ? (
          <PanelScroll>
            <PrPanel
              key={thread.cwd ?? ""}
              cwd={thread.cwd}
              chatPrs={prs}
              onSendToChat={onSendToChat}
            />
          </PanelScroll>
        ) : tab === "scripts" ? (
          <PanelScroll>
            <ScriptsPanel
              key={thread.cwd ?? ""}
              cwd={thread.cwd}
              onSendToChat={onSendToChat}
            />
          </PanelScroll>
        ) : (
          <PanelScroll>
            <ChangesPanel
              key={thread.cwd ?? ""}
              blocked={blocked}
              view={view}
              scoped={scoped}
              onScope={(scope) => setPicked({ id: thread.id, scope })}
              error={
                changes.error instanceof Error ? changes.error.message : null
              }
              loading={changes.isPending && blocked === null}
              onRetry={() => void changes.refetch()}
              retrying={changes.isRefetching}
              git={
                thread.cwd && blocked === null
                  ? {
                      threadId: thread.id,
                      cwd: thread.cwd,
                      running,
                      firstPrompt: thread.prompts[0]?.text ?? null,
                    }
                  : undefined
              }
              review={{
                chatId: thread.id,
                agent: agentName(thread.vendor),
                onSend: onSendToChat,
              }}
            />
          </PanelScroll>
        )}
      </motion.div>
    </div>
  );
}
