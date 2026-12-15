/**
 * A new chat started from Harbor. Before the first message the box sits in
 * the middle of the page with what the agent will know in the folder under
 * it: memory is the point, so it is the one thing on the page besides the
 * box. When the first message goes, the box glides to the foot of the page
 * and the live answer rises in above it; the page then opens the chat it
 * made. The box's properties pick the agent and model, the account it runs
 * on (with two or more), the folder and what the agent may do.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { AnimatePresence, motion } from "framer-motion";
import { GitFork, X } from "lucide-react";
import { useSearchParams } from "react-router";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import { AccountPicker } from "@/components/km/threads/account-picker";
import { DEFAULT_ACCOUNT } from "@/components/km/threads/agent-accounts";
import {
  type DraftImage,
  imageNote,
} from "@/components/km/threads/attachments";
import { WorktreePicker } from "@/components/km/threads/branch-picker";
import type { ModelRetry } from "@/components/km/threads/chat-parts";
import { ReplyBox, ModePicker } from "@/components/km/threads/composer";
import { useFolderFiles } from "@/components/km/threads/composer-help";
import {
  FADE,
  spring,
  SWAP,
  useCalm,
} from "@/components/km/threads/composer-motion";
import { shownEffort } from "@/components/km/threads/composer-options";
import type { ToolbarItem } from "@/components/km/threads/composer-toolbar";
import { EffortPicker } from "@/components/km/threads/effort-picker";
import {
  type FolderMemory,
  useFolderMemory,
} from "@/components/km/threads/folder-memory";
import { FolderPicker } from "@/components/km/threads/folder-picker";
import type { ForkOrigin } from "@/components/km/threads/forks";
import { WaitingHandoffs } from "@/components/km/threads/handoff-parts";
import { NewChatFolderOffer } from "@/components/km/threads/harbor-here";
import { LeftOffCard, useLeftOff } from "@/components/km/threads/left-off-card";
import {
  agentIdOf,
  agentName,
  type AgentCatalogEntry,
  isWritableAgent,
  type RunEffort,
  type RunMode,
  threadsBridge,
} from "@/components/km/threads/model";
import {
  AgentModelPicker,
  useAgentCatalog,
} from "@/components/km/threads/model-picker";
import { CHAT_COLUMN, LiveAnswer } from "@/components/km/threads/thread-view";
import type {
  LiveRun,
  QueueView,
} from "@/components/km/threads/use-thread-run";
import type { HandoffRow } from "@/lib/api/handoffs";
import { cn } from "@/lib/utils";

export interface NewChatChoice {
  vendor: string;
  model: string | null;
  folder: string | null;
  mode: RunMode;
  /** How hard the agent thinks; null keeps its own default. */
  effort?: RunEffort | null;
  /** Run the chat in a new git worktree on a new `harbor/...` branch. */
  worktree?: boolean;
  /** The branch that worktree starts from; null or absent: the current commit. */
  base?: string | null;
}

/** A fork waiting for its first message, as the page shows it. */
export interface ForkNote extends ForkOrigin {
  /** How many messages it carries. */
  count: number;
  /** Open the chat it came from. */
  onOpen: () => void;
  /** Start a plain new chat instead. */
  onDrop: () => void;
}

/** The box's glide from the middle of the page to its foot. */
const GLIDE = spring(0.5);

/**
 * The agent a link asked for (`/threads?new&agent=codex`, as the command
 * palette opens it): one Harbor can write to and that is installed here.
 * Anything else is ignored.
 */
export function linkedAgent(
  asked: string | null,
  catalog: readonly AgentCatalogEntry[],
): string | null {
  if (!asked || !isWritableAgent(asked)) return null;
  const entry = catalog.find((agent) => agent.vendor === asked);
  return entry?.installed ? asked : null;
}

/** "1 rule", "34 rules". */
function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/**
 * What the agent will know here, under the box: the count, and three of the
 * rules in their own words.
 */
function MemoryPreview({
  agent,
  vendor,
  folder,
  memory,
}: {
  agent: string;
  vendor: string;
  folder: string | null;
  memory: FolderMemory | null;
}): React.ReactElement {
  const id = agentIdOf(vendor);
  if (!folder) {
    return (
      <p className="px-4 text-xs leading-5 text-text-tertiary">
        Pick a folder, and Harbor brings the rules it has for it.
      </p>
    );
  }
  if (!memory || memory.rules + memory.notes === 0) {
    return (
      <p className="px-4 text-xs leading-5 text-text-tertiary">
        Harbor sends your rules for this folder with the first message, and
        keeps them coming as the work moves.
      </p>
    );
  }
  return (
    <section
      aria-label={`What ${agent} will know`}
      className="flex flex-col gap-2.5 px-4"
    >
      <p className="flex items-center gap-2 text-xs leading-5 text-text-secondary">
        {id && <AgentLogo id={id} size={14} />}
        <span>
          {agent} starts with{" "}
          <span className="font-medium tabular-nums text-text-primary">
            {count(memory.rules, "rule", "rules")}
          </span>{" "}
          for {memory.project}
          {memory.notes > 0 && (
            <>
              {" "}
              and{" "}
              <span className="tabular-nums">
                {count(memory.notes, "memory note", "memory notes")}
              </span>
            </>
          )}
        </span>
      </p>
      {memory.sample.length > 0 && (
        <ul className="flex flex-col gap-1.5 border-l border-border pl-3.5">
          {memory.sample.map((line) => (
            <li
              key={line}
              className="truncate text-xs leading-5 text-text-tertiary"
            >
              {line}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const NO_IDS: readonly string[] = [];

export function NewChatView({
  choice,
  onChoice,
  folders,
  live,
  threadId,
  disabledReason,
  send,
  stop,
  queue = null,
  fork = null,
  waiting = null,
  beside = NO_IDS,
  handingTo = null,
  account = DEFAULT_ACCOUNT,
  onAccount,
  modelRetry = null,
}: {
  choice: NewChatChoice;
  onChoice: (choice: NewChatChoice) => void;
  /** The account of `choice.vendor` the first message runs on (`agent-accounts.ts`). */
  account?: string;
  /** Pick another; absent, no account picker. Shown only with two or more accounts. */
  onAccount?: (account: string) => void;
  /** Folders chats ran in, newest first. */
  folders: readonly string[];
  live: LiveRun | null;
  /** The agent refused the model the first message was sent with: the way on, under its error. */
  modelRetry?: ModelRetry | null;
  /**
   * A handoff on its way in, to this agent: its first message is about to go.
   * Said in place of the question, so the page never shows an empty form there.
   */
  handingTo?: string | null;
  /** The id the new chat runs under, for the approval cards waiting in it. */
  threadId: string;
  /** Why nothing can be sent, or null. */
  disabledReason: string | null;
  /**
   * `leftOff: false` when the "Where you left off" card is switched off; else
   * `leftOffExclude`, the chats it left out, so the agent gets what it showed.
   */
  send: (
    text: string,
    images?: DraftImage[],
    options?: { leftOff?: boolean; leftOffExclude?: readonly string[] },
  ) => Promise<boolean>;
  stop: () => void;
  /** Messages waiting for the first answer to finish. */
  queue?: QueueView | null;
  /** The chat this one is forked from, until its first message goes. */
  fork?: ForkNote | null;
  /**
   * The sessions of the chat open before New chat: "Where you left off" never lists
   * the chat the person just came from.
   */
  beside?: readonly string[];
  /** Handoffs waiting in the folder's project, each with Pick up. */
  waiting?: {
    rows: readonly HandoffRow[];
    onPickUp: (row: HandoffRow) => void;
  } | null;
}): React.ReactElement {
  const calm = useCalm();
  const [params] = useSearchParams();
  const catalog = useAgentCatalog();
  const asked = linkedAgent(params.get("agent"), catalog);
  // A link that names an agent picks it, once per link.
  const picked = useRef<string | null>(null);
  const latest = useRef({ choice, onChoice });
  useLayoutEffect(() => {
    latest.current = { choice, onChoice };
  });
  useEffect(() => {
    if (!asked || picked.current === asked) return;
    picked.current = asked;
    const { choice: now, onChoice: pick } = latest.current;
    if (now.vendor !== asked) pick({ ...now, vendor: asked, model: null });
  }, [asked]);
  const agent = agentName(choice.vendor);
  const memory = useFolderMemory(choice.folder, agentIdOf(choice.vendor));
  const scroller = useRef<HTMLDivElement>(null);
  const started = live !== null;
  // A fork carries its own chat, so the card is for a plain new chat only.
  const leftOff = useLeftOff(fork || started ? null : choice.folder, beside);
  const [carry, setCarry] = useState(true);
  // Words the card puts in the box ("Continue: <step>"); a new object each time.
  const [fill, setFill] = useState<{ text: string } | null>(null);
  const continueStep = (text: string): void => {
    // The step needs the chat it came from: the card is switched back on.
    setCarry(true);
    setFill({ text });
  };

  // Follow the answer as it streams in.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  });

  const busy = live?.running ?? false;
  // "In a new worktree" is offered for a git folder, when the app can make one.
  const canWorktree = Boolean(threadsBridge()?.createWorktree);
  const files = useFolderFiles(choice.folder, canWorktree && !started);
  const gitFolder = files?.state === "ready";
  // The row under the box, in order; the lowest priority folds into "..."
  // first when the window is narrow (composer-toolbar.tsx). Agent and folder stay.
  const controls: ToolbarItem[] = [
    {
      key: "agent",
      priority: 100,
      pinned: true,
      node: (
        <AgentModelPicker
          vendor={choice.vendor}
          model={choice.model}
          onPick={(vendor, model) => onChoice({ ...choice, vendor, model })}
          disabled={busy}
        />
      ),
    },
    ...(onAccount
      ? [
          {
            // As in a chat's box: only with two or more accounts of the agent.
            key: "account",
            priority: 60,
            node: (
              <AccountPicker
                vendor={choice.vendor}
                account={account}
                onPick={onAccount}
                disabled={busy}
              />
            ),
          },
        ]
      : []),
    {
      key: "folder",
      priority: 90,
      pinned: true,
      node: (
        <FolderPicker
          folder={choice.folder}
          folders={folders}
          onFolder={(folder) => onChoice({ ...choice, folder, base: null })}
          disabled={busy}
        />
      ),
    },
    {
      key: "effort",
      priority: 20,
      node: (
        <EffortPicker
          vendor={choice.vendor}
          effort={shownEffort(
            choice.effort ?? null,
            choice.vendor,
            choice.model,
            catalog.find((entry) => entry.vendor === choice.vendor),
          )}
          onEffort={(effort) => onChoice({ ...choice, effort })}
          disabled={busy}
        />
      ),
    },
    {
      key: "mode",
      priority: 40,
      node: (
        <ModePicker
          mode={choice.mode}
          onMode={(mode) => onChoice({ ...choice, mode })}
          disabled={busy}
          vendor={choice.vendor}
        />
      ),
    },
    ...(canWorktree && gitFolder && !started && choice.folder
      ? [
          {
            key: "worktree",
            // On, where the chat runs is worth more room than its mode.
            priority: choice.worktree ? 50 : 30,
            node: (
              <WorktreePicker
                folder={choice.folder}
                on={choice.worktree === true}
                base={choice.base ?? null}
                onChange={({ worktree, base }) =>
                  onChoice({ ...choice, worktree, base })
                }
                agent={agent}
                disabled={busy}
              />
            ),
          },
        ]
      : []),
  ];

  const rise = {
    initial: calm ? { opacity: 0 } : { opacity: 0, y: 8 },
    animate: { opacity: 1, y: 0, transition: calm ? FADE : spring(0.4) },
  };

  return (
    <article
      aria-label="New chat"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <header className="flex h-11 flex-none items-center gap-2 border-b border-border px-5">
        <h2 className="text-xs font-medium text-text-primary">New chat</h2>
      </header>
      {fork && (
        <div className="flex h-9 flex-none items-center gap-2 border-b border-border px-5 text-xs text-text-tertiary">
          <GitFork aria-hidden className="size-3.5 flex-none" />
          <span className="min-w-0 truncate">
            Forked from{" "}
            <button
              type="button"
              onClick={fork.onOpen}
              className={cn(
                "rounded-sm text-text-secondary underline-offset-2 hover:text-text-primary hover:underline",
                KM_FOCUS,
              )}
            >
              {fork.title}
            </button>
            . Your first message carries its {fork.count}{" "}
            {fork.count === 1 ? "message" : "messages"} up to there.
          </span>
          {!started && (
            <button
              type="button"
              aria-label="Start a plain new chat instead"
              title="Start a plain new chat instead"
              onClick={fork.onDrop}
              className={cn(
                "ml-auto grid size-6 flex-none place-items-center rounded-md hover:bg-accent hover:text-text-primary",
                KM_FOCUS,
              )}
            >
              <X aria-hidden className="size-3.5" />
            </button>
          )}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        {started ? (
          <motion.div
            ref={scroller}
            {...rise}
            className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto"
          >
            <div className={cn(CHAT_COLUMN, "flex flex-col pb-10 pt-6")}>
              <LiveAnswer
                run={live}
                agent={agent}
                threadId={threadId}
                modelRetry={modelRetry}
              />
            </div>
          </motion.div>
        ) : (
          // Above the box: the question, settled at the bottom of the space.
          <div className="flex min-h-0 flex-[1] flex-col justify-end">
            <div className={cn(CHAT_COLUMN, "pb-5")}>
              <h3 className="px-4 text-[22px] font-medium leading-7 tracking-[-0.015em] text-text-primary">
                <AnimatePresence initial={false} mode="popLayout">
                  <motion.span
                    key={handingTo ? "handing" : agent}
                    className="inline-block"
                    initial={calm ? { opacity: 0 } : { opacity: 0, y: 6 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: calm ? FADE : SWAP,
                    }}
                    exit={{ opacity: 0, transition: { duration: 0.1 } }}
                  >
                    {handingTo
                      ? `Handing off to ${agentName(handingTo)}...`
                      : `What should ${agent} do?`}
                  </motion.span>
                </AnimatePresence>
              </h3>
            </div>
          </div>
        )}
        <motion.div
          layout="position"
          layoutDependency={started}
          transition={calm ? { duration: 0 } : GLIDE}
          className={cn(
            CHAT_COLUMN,
            "w-full flex-none",
            started ? "pb-5 pt-2" : "",
          )}
        >
          <ReplyBox
            placeholder={
              disabledReason ?? `Ask ${agent} to build, fix or explain…`
            }
            label={`Start a chat with ${agent}`}
            hint={null}
            busy={busy}
            disabled={disabledReason !== null}
            controls={controls}
            focusOnOpen
            draft={fill}
            onSubmit={(text, images) =>
              send(
                text,
                images,
                carry ? { leftOffExclude: beside } : { leftOff: false },
              )
            }
            onStop={stop}
            queue={queue}
            agent={agent}
            imageNote={imageNote(choice.vendor)}
          />
        </motion.div>
        {!started && (
          <div className="min-h-0 flex-[1.4] overflow-hidden">
            <motion.div
              key={`${choice.vendor}:${choice.folder ?? ""}`}
              initial={calm ? { opacity: 0 } : { opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0, transition: calm ? FADE : SWAP }}
              className={cn(CHAT_COLUMN, "pt-5")}
            >
              {choice.folder && (
                <LeftOffCard
                  agent={agent}
                  folder={choice.folder}
                  leftOff={leftOff}
                  carry={carry}
                  onCarry={setCarry}
                  onContinue={
                    disabledReason === null ? continueStep : undefined
                  }
                />
              )}
              {waiting && (
                <WaitingHandoffs
                  rows={waiting.rows}
                  agent={agent}
                  disabled={disabledReason !== null || busy}
                  onPickUp={waiting.onPickUp}
                />
              )}
              <NewChatFolderOffer
                folder={choice.folder}
                vendor={choice.vendor}
              />
              <MemoryPreview
                agent={agent}
                vendor={choice.vendor}
                folder={choice.folder}
                memory={memory}
              />
            </motion.div>
          </div>
        )}
      </div>
    </article>
  );
}
