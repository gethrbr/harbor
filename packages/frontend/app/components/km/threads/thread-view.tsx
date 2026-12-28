/**
 * The middle of Threads: the chat itself, as Linear's agent chat shows one.
 * Your prompts are bubbles on the right, the agent's reply is plain text, and
 * Harbor's lines sit between them where they happened (rules sent with the
 * first prompt, updates as the work moved, rules sent again after
 * compaction). It opens on the newest words, at the bottom, as a chat does.
 *
 * The box at the foot writes to the agent and carries the chat on: your words
 * show at once, the agent's answer streams in under them with each tool it
 * used, and Stop ends it. Hovering one of your messages offers Save as rule,
 * and Edit and resend, which puts its words back in the box (as Up in the
 * empty box does for your last one).
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  AnimatePresence,
  motion,
  type TargetAndTransition,
  useReducedMotion,
} from "framer-motion";
import { SquareSlash } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { type HowToDraft, howToDraftFrom } from "@/components/km/how-to-draft";
import { SaveHowToSheet } from "@/components/km/how-to-sheet";
import { dayLabel, type LogoId, timeLabel } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { quietCommand } from "./agent-builtins";
import { ApprovalStack } from "./approval-card";
import { usePendingApprovals } from "./approvals-store";
import type { DraftImage } from "./attachments";
import { BusyElsewhereCard } from "./busy-elsewhere-card";
import { ChatAnnouncer } from "./chat-announcer";
import { ChatHeaderMeta, ChatHeaderMore } from "./chat-header-meta";
import { CROSSFADE, MESSAGE, RISE, SEND } from "./chat-motion";
import {
  CHAT_TEXT,
  ChatAgentMessage,
  ChatBubble,
  ChatDate,
  ChatError,
  ModelRefusedLine,
  type ModelRetry,
  ChatEvent,
  ChatTyping,
} from "./chat-parts";
import { ChatReadError, ChatSkeleton } from "./chat-skeleton";
import { splitCombined } from "./combine";
import { CombineCard } from "./combine-card";
import { CompactionKeptCard } from "./compaction-kept-card";
import { ReplyBox } from "./composer";
import type { ToolbarItem } from "./composer-toolbar";
import { ContextMeter } from "./context-meter";
import { type DenialActions, DeniedOffers } from "./denied-offer";
import { readDraft } from "./drafts";
import { CHAT_SCROLL_INTENT, useFollowFoot } from "./follow";
import { splitForked } from "./forks";
import { ChatHandoff } from "./handoff-parts";
import {
  type HandoffLine,
  type HandoffMark,
  shownPickWords,
  withHandoffLines,
} from "./handoffs";
import { HarborAllowedLines } from "./harbor-allowed";
import { ChatHowToSaved } from "./howto-line";
import { SentImages } from "./image-tray";
import { accountMoveFrom, relayFrom } from "./limit-relay";
import { ChatLearned, ChatStopped } from "./memory-lines";
import { MemoryRail } from "./memory-rail";
import {
  logoIdOf,
  agentName,
  type AgentThread,
  type ChatLine,
  lineAt,
  type ThreadContext,
  type ThreadEvent,
  type ThreadHowTo,
  type ThreadLearning,
  type ThreadBackgroundTask,
  type ThreadMessage,
  type ThreadWorkingIn,
  threadTitle,
} from "./model";
import { OpenFolderButton } from "./open-in-editor";
import { ChatPeerMessage } from "./peer-line";
import { PlanCard } from "./plan-card";
import { AccountMoveEvent } from "./relay-cards";
import type { OpinionAction } from "./reply-actions";
import { BackgroundWork, ReplyWithSteps } from "./reply-steps";
import {
  RunningStrip,
  spotlight,
  targetIn,
  type RunningTarget,
} from "./running-strip";
import { INSERT_EVENT, type InsertDetail, withInserted } from "./scripts-model";
import { ChatSentBack } from "./sent-back-line";
import { SentRulesLine, type SentRulesScope } from "./sent-rules";
import { StallLine } from "./stall-line";
import { BackToNewest, StreamingMarkdown, ToolGroup } from "./stream";
import {
  activityLabel,
  liveLearning,
  segmentsOf,
  type StreamSegment,
} from "./stream-model";
import { ChatSubagents } from "./subagents-block";
import { SwitchCard } from "./switch-card";
import { groupOf, splitSwitched, useSwitchGroups } from "./switches";
import { FIND_EVENT, ThreadFind } from "./thread-find";
import { RevertedLine, TurnChanges, useTurnCheckpoints } from "./turn-changes";
import { placeMarks, turnKey, type TurnMark } from "./turn-checkpoints";
import {
  type LiveRun,
  type QueueView,
  steeredWords,
  steersLive,
  tryUnsentAgain,
} from "./use-thread-run";
import { headerBranch, movedTo } from "./worktrees";

export const REPLY_TEXT = cn(
  "break-words",
  CHAT_TEXT,
  // Paragraphs 10px apart (about two thirds of the 14.5px text), so a reply reads as
  // one unit; a list sits as close as a paragraph and its items closer still.
  "[&_a]:underline [&_a]:underline-offset-2 [&_li]:mb-0.5 [&_ol]:mb-2.5 [&_ol]:list-decimal [&_ol]:ps-5 [&_p:last-child]:mb-0 [&_p]:mb-2.5 [&_strong]:font-semibold [&_ul]:mb-2.5 [&_ul]:list-disc [&_ul]:ps-5 [&_li>ul]:mb-0 [&_li>ol]:mb-0 [&_li>ul]:mt-0.5 [&_li>ol]:mt-0.5",
  // A quote sits on a hairline at its own start side, so a Hebrew quote has it on the right.
  "[&_blockquote]:my-2.5 [&_blockquote]:border-s-2 [&_blockquote]:border-border [&_blockquote]:ps-3 [&_blockquote]:text-text-secondary",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs",
  "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
  // A heading sits closer to what it heads than to what came before it.
  "[&_h1]:mb-1.5 [&_h1]:mt-5 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-1.5 [&_h2]:mt-5 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:mt-4 [&_h3]:font-semibold [&>:first-child]:mt-0",
  // Tables style themselves (reply-markdown.tsx), so a plan or a teammate's
  // message gets the same ones.
);

/**
 * The agent's words in a bubble, as OpenBot draws them (2026-12-13): #212121
 * on the left with 22px corners, so both sides of the chat read as turns.
 * Code inside drops to the canvas grey, or it would vanish into the bubble.
 */
export const AGENT_REPLY = cn(
  REPLY_TEXT,
  "w-fit max-w-full rounded-[22px] bg-secondary px-3 py-2",
  "[&_code]:bg-background [&_pre]:bg-background",
);

/** "1 update", "3 updates". */
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export interface RuleTarget {
  /** Where the rule goes, as the person reads it: a project's name, or "every project". */
  name: string;
  /** "in harbor-cloud", or "in every project". */
  where: string;
  busy: boolean;
  save: (text: string) => Promise<boolean>;
}

/** What Harbor did, as its divider says it: one short line, no full stop. */
function eventSentence(kind: ThreadEvent["kind"], count: number): string {
  if (kind === "start") return "sent your rules with the first prompt";
  if (kind === "update") {
    return `sent ${plural(count, "update", "updates")} as the work moved`;
  }
  return count > 1
    ? `sent the rules again after ${count} compactions`
    : "sent the rules again after compaction";
}

type DrawnLine =
  | ChatLine
  | HandoffLine
  | { kind: "date"; at: string; label: string };

/** When a line happened: a handoff by its own time. */
function drawnAt(line: ChatLine | HandoffLine): string | null {
  return line.kind === "handoff" ? line.mark.at : lineAt(line);
}

/** A kept compaction reads as the quiet line its `/compact` showed while it ran. */
const COMPACTED = quietCommand("claude", "/compact") ?? {
  doing: "Compacting the chat",
  done: "Compacted the chat",
};

/** The chat's column, shared by the messages and the box under them: 46rem wide. */
/** The chat while it reads (a skeleton), or when its read failed (a line with Retry). */
export type ChatReading =
  | { state: "reading"; waited: boolean }
  | {
      state: "failed";
      reason: string;
      onRetry: () => void;
      retrying: boolean;
    };

export const CHAT_COLUMN = "mx-auto w-full max-w-[calc(46rem+3rem)] px-6";

function isUser(line: DrawnLine | undefined): boolean {
  return line?.kind === "message" && line.message.role === "user";
}

/** The lines with a centred date over the first message and over each new day. */
function withDates(
  lines: readonly (ChatLine | HandoffLine)[],
  now: Date,
): DrawnLine[] {
  const drawn: DrawnLine[] = [];
  let lastDay: string | null = null;
  for (const line of lines) {
    const at = drawnAt(line);
    if (at) {
      const day = new Date(at).toDateString();
      if (day !== lastDay) {
        drawn.push({
          kind: "date",
          at,
          label: `${dayLabel(at, now)} ${timeLabel(at)}`,
        });
        lastDay = day;
      }
    }
    drawn.push(line);
  }
  return drawn;
}

/** Who a line is, for telling a chat that grew from one that was replaced. */
export function lineKey(line: DrawnLine): string {
  if (line.kind === "date") return `date ${line.at}`;
  if (line.kind === "event") {
    return `event ${line.event.kind} ${line.event.at ?? ""} ${line.count}`;
  }
  if (line.kind === "learned") return `learned ${line.learning.id}`;
  if (line.kind === "handoff") {
    return `handoff ${line.mark.role} ${line.mark.handoff.id} ${line.mark.state}`;
  }
  if (line.kind === "howto")
    return `howto ${line.howTo.at} ${line.howTo.title}`;
  if (line.kind === "stopped")
    return `stopped ${line.block.at} ${line.block.subject.slice(0, 32)}`;
  if (line.kind === "sent-back")
    return `sent-back ${line.sentBack.at} ${line.sentBack.ruleId}`;
  if (line.kind === "peer")
    return `peer ${line.peer.at ?? ""} ${line.peer.from} ${line.peer.text.length}`;
  // One turn's block keeps its key while its agents work and finish.
  if (line.kind === "agents") return `agents ${line.agents[0]?.id ?? ""}`;
  const { role, at, text } = line.message;
  return `${role} ${at ?? ""} ${text.length} ${text.slice(0, 32)}`;
}

/**
 * Where the lines that just arrived start, or null when none did. Only a
 * chat that grew at its foot has new lines: the first draw, another thread,
 * or the whole transcript replacing Harbor's short copy all count as none, so
 * opening a chat never animates.
 */
export function arrivedFrom(
  before: readonly string[] | null,
  now: readonly string[],
): number | null {
  if (!before || now.length <= before.length) return null;
  // A chat that mounted empty and was then read in full (each switch between
  // chats) is a chat appearing, not lines arriving: it shows in place. Only a
  // new chat's first line or two still arrive.
  if (before.length === 0 && now.length > 2) return null;
  // The last line before may change as it grows (a count rising), so the
  // lines before it must match and it must still be there.
  for (let index = 0; index < before.length - 1; index += 1) {
    if (before[index] !== now[index]) return null;
  }
  const last = before.length - 1;
  if (last >= 0 && before[last].split(" ")[0] !== now[last].split(" ")[0]) {
    return null;
  }
  return before.length;
}

/**
 * In a chat that moved between agents, the agent each reply's turn is from,
 * on the first reply of the turn; null elsewhere. A chat on one agent has none.
 */
export function agentMarks(lines: readonly DrawnLine[]): (string | null)[] {
  const vendors = new Set(
    lines.flatMap((line) =>
      line.kind === "message" && line.message.vendor
        ? [line.message.vendor]
        : [],
    ),
  );
  if (vendors.size < 2) return lines.map(() => null);
  let last: ThreadMessage | null = null;
  return lines.map((line) => {
    if (line.kind !== "message") return null;
    const before = last;
    last = line.message;
    if (line.message.role !== "agent" || !line.message.vendor) return null;
    return before?.role === "agent" && before.vendor === line.message.vendor
      ? null
      : line.message.vendor;
  });
}

/**
 * How a line comes in: not at all (it was there, or it takes the place of
 * the live answer, drawn the same), or rising.
 */
type Entrance = "none" | "rise";

function ChatRowView({
  line,
  joinsAbove,
  joinsBelow,
  entrance,
  reduced,
  onSaveRule,
  onSaveHowTo,
  onUndoLearning,
  onEdit,
  onFork,
  agentMark = null,
  chatVendor,
  sentScope,
  latest = false,
  opinion = null,
}: {
  line: DrawnLine;
  joinsAbove: boolean;
  joinsBelow: boolean;
  entrance: Entrance;
  reduced: boolean;
  onSaveRule?: (text: string) => void;
  /** Open "Save as how-to" with a message's words; the line's key says where to show it saved. */
  onSaveHowTo?: (text: string, key: string) => void;
  onUndoLearning?: (learning: ThreadLearning) => Promise<boolean>;
  onEdit?: (text: string) => void;
  onFork?: (message: ThreadMessage) => void;
  /** In a chat that moved between agents: the agent whose turn this reply starts. */
  agentMark?: string | null;
  /** The chat's own agent, for a switch line whose message does not say. */
  chatVendor: string;
  /** The chat's "sent your rules" times, so each line opens to its rules (`sent-rules.tsx`). */
  sentScope?: SentRulesScope;
  /** The newest reply: its actions always show. */
  latest?: boolean;
  /** The second opinion's ask, on the newest reply only. */
  opinion?: OpinionAction | null;
}): React.ReactElement {
  // A fork's first message: the chat it carried shows as one line, not as words.
  const forked =
    line.kind === "message" && line.message.role === "user"
      ? splitForked(line.message.text)
      : null;
  // A switch's first message: one quiet line says what Harbor carried (switches.ts).
  const switched =
    line.kind === "message" && line.message.role === "user"
      ? splitSwitched(line.message.text)
      : null;
  // A combine's first message: the chats it took in, as a card (combine.ts).
  const combined =
    line.kind === "message" && line.message.role === "user"
      ? splitCombined(line.message.text)
      : null;
  // A move to the agent's other account: one quiet line, not your words (limit-relay.ts).
  const accountMove =
    line.kind === "message" && line.message.role === "user" && !switched
      ? accountMoveFrom(line.message.text)
      : null;
  const markId = agentMark ? logoIdOf(agentMark) : null;
  const saveHowTo = onSaveHowTo
    ? (text: string) => onSaveHowTo(text, lineKey(line))
    : undefined;
  const content =
    line.kind === "date" ? (
      <ChatDate at={line.at}>{line.label}</ChatDate>
    ) : line.kind === "event" && line.event.kind === "compacted" ? (
      <>
        <QuietCommandLine
          quiet={COMPACTED}
          typed={line.event.command ?? ""}
          running={false}
          failed={false}
          said={line.event.said ?? ""}
        />
        <CompactionKeptCard
          kept={line.event.kept}
          agent={agentName(chatVendor)}
        />
      </>
    ) : line.kind === "event" ? (
      <SentRulesLine
        at={line.event.at ?? null}
        scope={sentScope}
        kind={line.event.kind}
      >
        {eventSentence(line.event.kind, line.count)}
      </SentRulesLine>
    ) : line.kind === "learned" ? (
      <ChatLearned learning={line.learning} onUndo={onUndoLearning} />
    ) : line.kind === "handoff" ? (
      <ChatHandoff mark={line.mark} />
    ) : line.kind === "stopped" ? (
      <ChatStopped block={line.block} />
    ) : line.kind === "sent-back" ? (
      <ChatSentBack sentBack={line.sentBack} />
    ) : line.kind === "howto" ? (
      <ChatHowToSaved howTo={line.howTo} />
    ) : line.kind === "peer" ? (
      <ChatPeerMessage peer={line.peer} />
    ) : line.kind === "agents" ? (
      <ChatSubagents agents={line.agents} />
    ) : line.message.role === "user" ? (
      <>
        {forked && (
          <ChatEvent>Carried on from &ldquo;{forked.title}&rdquo;</ChatEvent>
        )}
        {switched && (
          <SwitchCard
            text={line.message.text}
            agent={agentName(line.message.vendor ?? chatVendor)}
            vendor={line.message.vendor ?? chatVendor}
            at={line.message.at}
          />
        )}
        {combined && (
          <CombineCard
            text={line.message.text}
            agent={agentName(line.message.vendor ?? chatVendor)}
          />
        )}
        {accountMove && (
          <AccountMoveEvent move={accountMove} at={line.message.at} />
        )}
        {!accountMove &&
          (!switched ||
            (switched.rest.trim() !== "" && !relayFrom(switched.rest)) ||
            (line.message.images?.length ?? 0) > 0) && (
            <ChatBubble
              text={
                switched
                  ? switched.rest
                  : forked
                    ? forked.rest
                    : combined
                      ? combined.rest
                      : (steeredWords(line.message.text) ??
                        shownPickWords(line.message.text) ??
                        line.message.text)
              }
              at={line.message.at}
              joinsAbove={joinsAbove}
              joinsBelow={joinsBelow}
              onSaveRule={onSaveRule}
              onSaveHowTo={saveHowTo}
              onEdit={onEdit}
              onFork={onFork ? () => onFork(line.message) : undefined}
              images={line.message.images}
            />
          )}
        {line.message.steered && (
          <p className="mt-1 pe-1 text-right text-xs text-text-tertiary">
            Sent while working
          </p>
        )}
        {steeredWords(line.message.text) !== null && (
          <p className="mt-1 pe-1 text-right text-xs text-text-tertiary">
            Sent as a new turn: Harbor stopped the answer before it.
          </p>
        )}
      </>
    ) : (
      <ChatAgentMessage
        text={line.message.text}
        at={line.message.at}
        onSaveHowTo={saveHowTo}
        latest={latest}
        opinion={opinion}
      >
        {agentMark && (
          <p
            data-agent-mark={agentMark}
            className="flex items-center gap-1.5 text-xs leading-5 text-text-tertiary"
          >
            {markId && <AgentLogo id={markId} size={14} />}
            {agentName(agentMark)}
          </p>
        )}
        <ReplyWithSteps
          text={line.message.text}
          steps={line.message.steps}
          className={AGENT_REPLY}
        />
      </ChatAgentMessage>
    );
  if (entrance === "none") return content;
  const from: TargetAndTransition = reduced
    ? { opacity: 0 }
    : { opacity: 0, y: RISE, scale: 0.97 };
  return (
    <motion.div
      className="origin-bottom-left"
      initial={from}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reduced ? CROSSFADE : MESSAGE}
    >
      {content}
    </motion.div>
  );
}

type ChatRowProps = React.ComponentProps<typeof ChatRowView>;

/**
 * Whether a row may skip drawing again. A chat read anew (after every answer)
 * brings new objects with the same words, so the line and the "sent your
 * rules" times are compared by what they say; everything else by identity.
 * Without this, each finished answer in a long chat drew every row again.
 */
export function sameRowProps(a: ChatRowProps, b: ChatRowProps): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (key === "line" || key === "sentScope") continue;
    if (a[key as keyof ChatRowProps] !== b[key as keyof ChatRowProps]) {
      return false;
    }
  }
  const scopeA = a.sentScope;
  const scopeB = b.sentScope;
  const sameScope =
    scopeA === scopeB ||
    (scopeA !== undefined &&
      scopeB !== undefined &&
      scopeA.threadId === scopeB.threadId &&
      scopeA.sends.length === scopeB.sends.length &&
      scopeA.sends.every((at, index) => at === scopeB.sends[index]));
  return (
    sameScope &&
    (a.line === b.line || JSON.stringify(a.line) === JSON.stringify(b.line))
  );
}

const ChatRow = memo(ChatRowView, sameRowProps);

/** The newest lines a long chat draws when it opens; "Show earlier" draws the rest. */
export const FIRST_DRAW_LINES = 300;

/** The button over a long chat's first drawn line: how many messages wait above. */
function earlierLabel(hidden: readonly DrawnLine[]): string {
  const messages = hidden.filter((line) => line.kind === "message").length;
  return messages === 1
    ? "Show 1 earlier message"
    : `Show ${messages.toLocaleString("en-US")} earlier messages`;
}

/** What the box under the chat does for this thread. */
export interface ComposerTarget {
  /** Why nothing can be sent from here, shown in the box; null when it can. */
  disabledReason: string | null;
  hint: React.ReactNode;
  send: (text: string, images?: DraftImage[]) => Promise<boolean>;
  /** "Send now and steer" while the agent answers; absent where it cannot. */
  steer?: (text: string, images?: DraftImage[]) => Promise<boolean>;
  stop?: () => void;
  /** Small controls in the box's footer, such as what the agent may do. */
  controls?: readonly ToolbarItem[];
  /** The chat's waiting messages; absent where nothing can queue. */
  queue?: QueueView | null;
  /** How this agent gets images, when it is not as files of its own. */
  imageNote?: string | null;
  /** The agent the box writes to, when not the thread's own (a switch, `switches.ts`). */
  vendor?: string;
  /** The chat the next answer runs in, when not the thread's own id (a switch). */
  runThreadId?: string;
}

/** Leeway for clocks: the agent stamps the message a little after Harbor sent it. */
const SENT_SLACK_MS = 5000;

/**
 * Where the live answer's turn starts in the chat as read: your newest message
 * with the words sent, or -1 when the read does not hold it yet. Words you
 * sent into that turn while it worked (`steered`) come after it and are passed
 * over. A message stamped before the send is the same words sent earlier
 * ("continue" again), never this one: taken for it, the earlier turn was hidden
 * while the answer ran, and the new answer gave way to the old reply.
 */
export function liveTurnStart(
  lines: readonly ChatLine[],
  live: Pick<LiveRun, "prompt" | "sentText" | "sentAt">,
): number {
  const words = (live.sentText ?? live.prompt).trim();
  const promptWords = live.prompt.trim();
  const sent = Date.parse(live.sentAt);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line.kind !== "message" || line.message.role !== "user") continue;
    if (line.message.steered) continue;
    const at =
      line.message.at === null ? Number.NaN : Date.parse(line.message.at);
    if (Number.isFinite(sent) && at < sent - SENT_SLACK_MS) return -1;
    const text = line.message.text.trim();
    if (text === words || (promptWords !== "" && text === promptWords)) {
      return index;
    }
    // Keep scanning backward when a newer queued turn sits after `live.previous`.
    if (!Number.isFinite(at)) return -1;
  }
  return -1;
}

/**
 * The live answer has become part of the chat: it finished, and the chat as
 * read holds its message and a reply after it (a quiet command: the line it
 * left, stamped after the send). The live copy then steps aside in the same
 * frame, so the two are never drawn at once. A read with the message and no
 * reply yet (Copilot and Cursor write theirs late) is not enough: taken, the
 * answer vanished until the next read.
 */
export function handedOver(
  live: LiveRun | null,
  lines: readonly ChatLine[],
): boolean {
  if (!live || live.running || live.error) return false;
  if (live.quiet) return compactedSince(lines, live.sentAt);
  const start = liveTurnStart(lines, live);
  return (
    start !== -1 &&
    lines
      .slice(start + 1)
      .some((line) => line.kind === "message" && line.message.role === "agent")
  );
}

/** Whether the chat as read holds a compaction stamped after `sentAt`. */
function compactedSince(lines: readonly ChatLine[], sentAt: string): boolean {
  const sent = Date.parse(sentAt);
  return lines.some((line) => {
    if (line.kind !== "event" || line.event.kind !== "compacted") return false;
    const at = line.event.at ? Date.parse(line.event.at) : Number.NaN;
    return Number.isFinite(at) && at >= sent - SENT_SLACK_MS;
  });
}

/**
 * The chat without the turn the live answer shows: from its message to the
 * end. The chat is read again while the answer runs, and after it stopped or
 * failed, so the read holds that message and the reply so far; drawn beside
 * the live answer it showed twice.
 */
export function beforeLive(
  lines: readonly ChatLine[],
  live: LiveRun | null,
): readonly ChatLine[] {
  if (live === null) return lines;
  const start = liveTurnStart(lines, live);
  return start === -1 ? lines : lines.slice(0, start);
}

/**
 * Words of yours made ready to send again: the "[Image #2]" marks an agent
 * put in stay behind, since the images do not come with them.
 */
export function editableText(text: string): string {
  return (steeredWords(text) ?? text)
    .replace(/\[Image #\d+\][ \t]?/g, "")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

/** Your last message in the chat (the one being answered, when there is one), or null. */
export function lastPrompt(
  lines: readonly ChatLine[],
  live: LiveRun | null,
): string | null {
  const fromLive = live ? editableText(live.prompt) : "";
  if (fromLive !== "") return fromLive;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line.kind === "message" && line.message.role === "user") {
      const text = editableText(line.message.text);
      if (text !== "") return text;
    }
  }
  return null;
}

export function ThreadView({
  thread,
  title,
  lines,
  note,
  live,
  composer,
  onSaveRule,
  onUndoLearning,
  denialActions,
  tally,
  onFork,
  onCopyUnsent,
  banner,
  context,
  limitMeter,
  limitCard,
  modelRetry = null,
  handoffs,
  actions,
  afterReply,
  opinionFor,
  reading = null,
  workingIn = null,
  background = [],
}: {
  thread: AgentThread;
  /**
   * Where the agent works now when it moved its work out of the chat's folder
   * (a worktree, a second clone): the header shows that branch, and "open
   * folder" opens it. Null when it works where it started.
   */
  workingIn?: ThreadWorkingIn | null;
  /** Work the agent left running in the background, drawn at the chat's foot while it runs. */
  background?: readonly ThreadBackgroundTask[];
  /** The whole chat still being read, or its read failed; null once it is in. */
  reading?: ChatReading | null;
  /**
   * What shows under one of the agent's replies (a second opinion, its Ask
   * button under the newest reply). `last` is the newest reply, with no answer coming in.
   */
  afterReply?: (reply: {
    key: string;
    message: ThreadMessage;
    last: boolean;
  }) => React.ReactNode;
  /** The second opinion's ask for a reply's action row, or null where none applies. */
  opinionFor?: (reply: { key: string; last: boolean }) => OpinionAction | null;
  /** The handoffs this chat left or picked up, drawn where they happened. */
  handoffs?: readonly HandoffMark[];
  /** Small actions in the header, before the folder button ("Hand off"). */
  actions?: React.ReactNode;
  /** What Harbor did in this chat, in a few words for the header (`chatTally`), or null. */
  tally?: string | null;
  /** The name to show; the thread's first words when left out. */
  title?: string;
  /** The chat to draw: the whole chat when it was read, else what Harbor kept. */
  lines: readonly ChatLine[];
  /** A small line over the chat saying what it shows, or null. */
  note: string | null;
  /** The answer coming in now, or the last one until the chat is read again. */
  live: LiveRun | null;
  composer: ComposerTarget;
  /** Keep one of your messages as a rule; absent where none can be saved. */
  onSaveRule?: (text: string) => void;
  /** Undo a "Harbor learned" line; resolves true when it was taken back. Absent where Harbor cannot be asked. */
  onUndoLearning?: (learning: ThreadLearning) => Promise<boolean>;
  /** After a no with a reason: keep the reason as a rule. Absent where none can be saved. */
  denialActions?: DenialActions;
  /** "Fork from here" on your messages: a new chat carrying this one up to it. Absent where none can start. */
  onFork?: (message: ThreadMessage) => void;
  /**
   * "Continue in a copy" on a message the chat never got, because it runs in
   * another window: a new chat with this one's history gets it. Absent where none can start.
   */
  onCopyUnsent?: () => void;
  /** A quiet strip under the header: where a fork came from, a question to confirm. */
  banner?: React.ReactNode;
  /** How full the chat's context was at its last model call; the box shows it when known. */
  context?: ThreadContext | null;
  /** How much of its plan the box's agent has used, beside the context meter (`limit-meter.tsx`). */
  limitMeter?: React.ReactNode;
  /** A limit relay card at the chat's foot: the 90% warning, or what to do when the agent ran out. */
  limitCard?: React.ReactNode;
  /** The agent refused the model the live answer was sent with: the way on, under its error. */
  modelRetry?: ModelRetry | null;
}): React.ReactElement {
  const agent = agentName(thread.vendor);
  const agentId = logoIdOf(thread.vendor);
  // The agent the box writes to and the live answer comes from: another one after a switch.
  const boxAgent = agentName(composer.vendor ?? thread.vendor);
  const boxAgentId = logoIdOf(composer.vendor ?? thread.vendor);
  const reduced = useReducedMotion() ?? false;
  const { scrollerRef, contentRef, away, jumpToFoot } = useFollowFoot(reduced);

  // While the live answer shows, its copy in the chat as read (the chat is
  // read again as it works, and when it stops) stays out: the live answer
  // shows those words already.
  const passedOn = handedOver(live, lines);
  // The answer before this one, until the chat as read holds it: the next
  // queued message started before the read came in.
  const previous =
    !passedOn && live?.previous && !handedOver(live.previous, lines)
      ? live.previous
      : null;
  const settled = useMemo(
    () => (passedOn ? lines : beforeLive(lines, previous ?? live)),
    [lines, live, passedOn, previous],
  );
  const drawn = useMemo(
    () => withDates(withHandoffLines(settled, handoffs ?? []), new Date()),
    [settled, handoffs],
  );
  const turnAgents = useMemo(() => agentMarks(drawn), [drawn]);
  // Turns Harbor ran here, each with its changes and a way back (checkpoints).
  const running = live?.running ?? false;
  // A chat that moved between agents ran turns in each of its sessions.
  const switchGroups = useSwitchGroups();
  const sessionIds = useMemo(
    () =>
      groupOf(switchGroups, thread.id)?.segments.map(
        (segment) => segment.sessionId,
      ) ?? [thread.id],
    [switchGroups, thread.id],
  );
  const checkpoints = useTurnCheckpoints(sessionIds, thread.cwd, running);
  const marks = useMemo(
    () =>
      placeMarks(
        drawn.map((line) =>
          line.kind === "date"
            ? { kind: "date", at: line.at }
            : line.kind === "message"
              ? {
                  kind: "message",
                  role: line.message.role,
                  text: line.message.text,
                  at: line.message.at,
                }
              : { kind: line.kind, at: drawnAt(line) },
        ),
        checkpoints.data?.turns ?? [],
        checkpoints.data?.reverts ?? [],
      ),
    [drawn, checkpoints.data],
  );
  const markOf = (mark: TurnMark): React.ReactElement | null =>
    !thread.cwd ? null : mark.kind === "turn" ? (
      <TurnChanges
        key={`turn ${turnKey(mark.checkpoint)}`}
        threadId={mark.checkpoint.threadId ?? thread.id}
        cwd={thread.cwd}
        checkpoint={mark.checkpoint}
        chatTurn={mark.chatTurn}
        busy={running}
        chatId={thread.id}
      />
    ) : (
      <RevertedLine
        key={`revert ${mark.revert.id}`}
        threadId={mark.revert.threadId ?? thread.id}
        cwd={thread.cwd}
        revert={mark.revert}
        chatTurn={mark.chatTurn}
        busy={running}
      />
    );
  const keys = useMemo(() => drawn.map(lineKey), [drawn]);

  // Which lines just arrived: worked out once per change of the chat, and
  // kept for the renders after it (a streamed chunk), so a line's entrance
  // is decided on the render it mounts in.
  // While the chat is read its skeleton shows, not `lines` (Harbor's short
  // copy): the whole chat landing after it appears in place, never arrives.
  const readingNow = reading?.state === "reading";
  const [seen, setSeen] = useState<{
    keys: readonly string[];
    from: number | null;
    hadLive: boolean;
    reading: boolean;
  }>({ keys, from: null, hadLive: live !== null, reading: readingNow });
  let arrival = seen;
  if (seen.keys !== keys || seen.reading !== readingNow) {
    arrival = {
      keys,
      from: seen.reading || readingNow ? null : arrivedFrom(seen.keys, keys),
      hadLive: live !== null,
      reading: readingNow,
    };
    setSeen(arrival);
  }
  const showLive = live !== null && !passedOn;
  // What still runs, for the strip over the box: the answer, subagents, background work.
  const subagents = useMemo(
    () => lines.flatMap((line) => (line.kind === "agents" ? line.agents : [])),
    [lines],
  );
  // A part's place in the chat, else the live answer, else the chat's foot.
  const jumpTo = useCallback(
    (target: RunningTarget) => {
      const root = contentRef.current;
      const found = root
        ? (targetIn(root, target, subagents) ??
          targetIn(root, "answer", subagents))
        : null;
      if (!found) {
        jumpToFoot();
        return;
      }
      // A running chat stays pinned to its foot; a jump is the person's own
      // scroll, so it unpins first, else the chat snaps straight back down.
      scrollerRef.current?.dispatchEvent(new Event(CHAT_SCROLL_INTENT));
      spotlight(found, reduced);
    },
    [contentRef, scrollerRef, subagents, reduced, jumpToFoot],
  );
  // The newest reply, for `afterReply`; none while an answer is coming in.
  let lastReply = -1;
  for (let at = drawn.length - 1; !showLive && at >= 0; at -= 1) {
    const line = drawn[at];
    if (line?.kind === "message" && line.message.role === "agent") {
      lastReply = at;
      break;
    }
  }

  // Save as rule through a steady function, so the rows above stay memoised
  // while the page re-renders under a streaming answer.
  const saveRule = useRef(onSaveRule);
  useLayoutEffect(() => {
    saveRule.current = onSaveRule;
  });
  const save = useCallback((text: string) => saveRule.current?.(text), []);
  const undoRef = useRef(onUndoLearning);
  useLayoutEffect(() => {
    undoRef.current = onUndoLearning;
  });
  const undoLearning = useCallback(
    (learning: ThreadLearning) =>
      undoRef.current?.(learning) ?? Promise.resolve(false),
    [],
  );
  // Save as how-to: the form opens with a message's words, and once saved
  // the chat says so under that message ("Harbor saved how-to").
  const [howToDraft, setHowToDraft] = useState<{
    draft: HowToDraft;
    key: string;
  } | null>(null);
  const [savedHowTos, setSavedHowTos] = useState<
    ReadonlyMap<string, ThreadHowTo>
  >(new Map());
  const openHowTo = useCallback(
    (text: string, key: string) =>
      setHowToDraft({ draft: howToDraftFrom(text), key }),
    [],
  );
  useEffect(() => {
    setHowToDraft(null);
    setSavedHowTos(new Map());
  }, [thread.id]);
  // A long chat draws its newest lines first, so it opens at once; the rest
  // draw on "Show earlier", or when find opens, since find reads what is drawn.
  const [allShown, setAllShown] = useState(false);
  const from = allShown ? 0 : Math.max(0, drawn.length - FIRST_DRAW_LINES);
  const keptFromFoot = useRef<number | null>(null);
  const showEarlier = useCallback(() => {
    const el = scrollerRef.current;
    keptFromFoot.current = el ? el.scrollHeight - el.scrollTop : null;
    setAllShown(true);
  }, [scrollerRef]);
  useLayoutEffect(() => {
    // The lines drawn above keep what you were reading where it was.
    const el = scrollerRef.current;
    if (!allShown || !el || keptFromFoot.current === null) return;
    el.scrollTop = el.scrollHeight - keptFromFoot.current;
    keptFromFoot.current = null;
  }, [allShown, scrollerRef]);
  useEffect(() => {
    if (from === 0) return;
    const onFind = (): void => setAllShown(true);
    window.addEventListener(FIND_EVENT, onFind);
    return () => window.removeEventListener(FIND_EVENT, onFind);
  }, [from]);
  // Edit and resend: the words go back in the box, a new object each time.
  const [draft, setDraft] = useState<{ text: string } | null>(null);
  const canSend = composer.disabledReason === null;
  // Words another part of the page adds to this chat's box (the Scripts tab's
  // "Send output to chat"): after what is typed there, never sent. Taking
  // them cancels the event, so the sender knows; a locked box leaves it be.
  useEffect(() => {
    const onInsert = (event: Event): void => {
      const detail = (event as CustomEvent<InsertDetail>).detail;
      if (detail?.threadId !== thread.id || !canSend) return;
      event.preventDefault();
      setDraft({ text: withInserted(readDraft(thread.id), detail.text) });
    };
    window.addEventListener(INSERT_EVENT, onInsert);
    return () => window.removeEventListener(INSERT_EVENT, onInsert);
  }, [thread.id, canSend]);
  const edit = useCallback(
    (text: string) => setDraft({ text: editableText(text) }),
    [],
  );
  const recall = canSend ? lastPrompt(lines, live) : null;
  const name = title ?? threadTitle(thread);
  const branch = headerBranch(thread, workingIn);
  // The "sent your rules" lines open to the rules each one sent (`sent-rules.tsx`).
  const sentScope = useMemo(
    () => ({
      threadId: thread.id,
      vendor: thread.vendor,
      sends: lines.flatMap((line) =>
        line.kind === "event" &&
        line.event.kind !== "compacted" &&
        line.event.at
          ? [line.event.at]
          : [],
      ),
    }),
    [thread.id, thread.vendor, lines],
  );

  return (
    <article aria-label={name} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Only the title truncates; the branch and the tally drop out whole
          when there is no room, and the "..." menu always has them
          (`chat-header-meta.tsx`). */}
      <header className="flex h-11 min-w-0 flex-none items-center gap-2 overflow-hidden border-b border-border px-5">
        <ChatHeaderMeta
          agentId={agentId}
          name={name}
          branch={branch}
          tally={tally ?? null}
          project={thread.repo ?? null}
        />
        {actions && (
          <div className="flex flex-none items-center">{actions}</div>
        )}
        {/* The folder the chat works in, in the editor chosen under Settings, Chats. */}
        <OpenFolderButton
          folder={movedTo(thread, workingIn)?.cwd ?? thread.cwd}
        />
        <ChatHeaderMore branch={branch} tally={tally ?? null} />
      </header>
      {banner}

      {/* The chat and its reply box, and along their right edge the memory
          rail (`memory-rail.tsx`): full height, so the messages and the box
          share one centre whatever the rail's width. */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              ref={scrollerRef}
              tabIndex={-1}
              data-find-scroller
              className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto outline-none data-[region-focus]:ring-1 data-[region-focus]:ring-inset data-[region-focus]:ring-ring/50 [mask-image:linear-gradient(to_bottom,black_calc(100%-1.5rem),transparent)] [overflow-anchor:none]"
            >
              <div
                ref={contentRef}
                className={cn(CHAT_COLUMN, "flex flex-col pb-10 pt-6")}
              >
                {reading?.state === "failed" ? (
                  <ChatReadError
                    reason={reading.reason}
                    onRetry={reading.onRetry}
                    retrying={reading.retrying}
                  />
                ) : (
                  note &&
                  reading === null && (
                    <p className="mb-5 text-center text-xs text-text-tertiary">
                      {note}
                    </p>
                  )
                )}
                {reading?.state === "reading" ? (
                  <ChatSkeleton waited={reading.waited} />
                ) : (
                  // The chat fades in over the skeleton's place, or over the
                  // chat it replaces (`held-view.ts`), in 150ms.
                  <div
                    data-chat-lines
                    className="flex flex-col duration-fast ease-standard animate-in fade-in-0"
                  >
                    {from > 0 && (
                      <button
                        type="button"
                        onClick={showEarlier}
                        className={cn(
                          "mx-auto mb-4 rounded-md px-2 py-1 text-xs text-text-tertiary hover:bg-muted hover:text-text-primary",
                          KM_FOCUS,
                        )}
                      >
                        {earlierLabel(drawn.slice(0, from))}
                      </button>
                    )}
                    {drawn.slice(from).map((line, at) => {
                      const index = from + at;
                      const joinsAbove =
                        isUser(drawn[index - 1]) && isUser(line);
                      const joinsBelow =
                        isUser(line) && isUser(drawn[index + 1]);
                      const entrance: Entrance =
                        arrival.from === null || index < arrival.from
                          ? "none"
                          : arrival.hadLive
                            ? "none"
                            : "rise";
                      return (
                        <div
                          key={index}
                          className={cn(
                            "group/row",
                            index === from ? "" : joinsAbove ? "mt-1" : "mt-4",
                          )}
                        >
                          <ChatRow
                            line={line}
                            joinsAbove={joinsAbove}
                            joinsBelow={joinsBelow}
                            entrance={entrance}
                            reduced={reduced}
                            onSaveRule={onSaveRule ? save : undefined}
                            onSaveHowTo={
                              line.kind === "message" ? openHowTo : undefined
                            }
                            onUndoLearning={
                              onUndoLearning ? undoLearning : undefined
                            }
                            onEdit={canSend ? edit : undefined}
                            onFork={onFork}
                            agentMark={turnAgents[index] ?? null}
                            chatVendor={thread.vendor}
                            sentScope={sentScope}
                            latest={index === lastReply}
                            opinion={
                              opinionFor &&
                              line.kind === "message" &&
                              line.message.role === "agent"
                                ? opinionFor({
                                    key: lineKey(line),
                                    last: index === lastReply,
                                  })
                                : null
                            }
                          />
                          {savedHowTos.has(lineKey(line)) && (
                            <div className="mt-2">
                              <ChatHowToSaved
                                howTo={savedHowTos.get(lineKey(line))!}
                              />
                            </div>
                          )}
                          {afterReply &&
                            line.kind === "message" &&
                            line.message.role === "agent" &&
                            afterReply({
                              key: lineKey(line),
                              message: line.message,
                              last: index === lastReply,
                            })}
                          {marks.get(index)?.map(markOf)}
                        </div>
                      );
                    })}
                    {!showLive &&
                      reading?.state !== "failed" &&
                      !lines.some(
                        (line) =>
                          line.kind === "message" &&
                          line.message.role === "agent",
                      ) && (
                        <p className="mt-4 pt-1 text-[14.5px] leading-[1.6] text-text-tertiary">
                          No reply kept yet. {agent} may still be working.
                        </p>
                      )}
                    {showLive && live && (
                      // One box for the live answer, so the running strip can take you to it.
                      <div data-live-answer className="flex flex-col">
                        {previous && (
                          <LiveAnswer
                            run={previous}
                            agent={boxAgent}
                            agentId={boxAgentId}
                            onUndoLearning={
                              onUndoLearning ? undoLearning : undefined
                            }
                          />
                        )}
                        <LiveAnswer
                          run={live}
                          agent={boxAgent}
                          agentId={boxAgentId}
                          threadId={composer.runThreadId ?? thread.id}
                          onUndoLearning={
                            onUndoLearning ? undoLearning : undefined
                          }
                          onCopyUnsent={onCopyUnsent}
                          modelRetry={modelRetry}
                        />
                      </div>
                    )}
                    {/* Once the live answer hands over, its "Harbor allowed" lines stay at the foot. */}
                    {!showLive && <HarborAllowedLines threadId={thread.id} />}
                    {!showLive && <BackgroundWork tasks={background} />}
                    {denialActions && (
                      <DeniedOffers
                        threadId={thread.id}
                        actions={denialActions}
                      />
                    )}
                    <PlanCard threadId={thread.id} />
                    {limitCard}
                  </div>
                )}
              </div>
            </div>
            <BackToNewest show={away} onJump={jumpToFoot} />
            <ThreadFind rootRef={contentRef} />
          </div>
          <div
            data-reply-row
            className={cn(CHAT_COLUMN, "w-full flex-none pb-5 pt-2")}
          >
            <RunningStrip
              now={{ agents: subagents, background }}
              onJump={jumpTo}
            />
            <ReplyBox
              key={thread.id}
              placeholder={
                composer.disabledReason ??
                (thread.repo
                  ? `Message ${boxAgent} in ${thread.repo}…`
                  : `Message ${boxAgent}…`)
              }
              label={`Send to ${boxAgent}`}
              hint={composer.hint}
              busy={live?.running ?? false}
              disabled={composer.disabledReason !== null}
              controls={composer.controls}
              meter={
                <>
                  {limitMeter}
                  <ContextMeter context={context} />
                </>
              }
              onSubmit={composer.send}
              onSteer={composer.steer}
              steersLive={steersLive(composer.vendor ?? thread.vendor)}
              onStop={composer.stop}
              queue={composer.queue}
              agent={boxAgent}
              imageNote={composer.imageNote}
              recall={recall}
              draft={draft}
            />
          </div>
        </div>
        <MemoryRail
          thread={thread}
          lines={lines}
          vendor={composer.vendor ?? thread.vendor}
        />
      </div>
      {howToDraft && (
        <SaveHowToSheet
          draft={howToDraft.draft}
          place={{ originUrl: thread.originUrl }}
          onClose={() => setHowToDraft(null)}
          onSaved={(saved) => {
            const key = howToDraft.key;
            setSavedHowTos((current) =>
              new Map(current).set(key, {
                at: new Date().toISOString(),
                title: saved.title,
                state: saved.live ? "live" : "waiting",
                messageIndex: null,
              }),
            );
          }}
        />
      )}
      {/* Last in the article, so the chat's own status lines come first. */}
      <ChatAnnouncer lines={lines} live={live} agent={agent} />
    </article>
  );
}

/** A run sent this long ago or less is new: your words lift in from the box. */
const JUST_SENT_MS = 1500;

/**
 * A command about the chat itself (`/compact`), as one quiet line in the
 * chat's own words instead of a message of yours: what it is doing or did,
 * the command as typed, and what the agent said back under it.
 */
export function QuietCommandLine({
  quiet,
  typed,
  running,
  failed,
  said,
}: {
  quiet: { doing: string; done: string };
  typed: string;
  running: boolean;
  failed: boolean;
  /** What the agent said back; empty when it said nothing. */
  said: string;
}): React.ReactElement {
  const words = running ? `${quiet.doing}…` : failed ? quiet.doing : quiet.done;
  return (
    <div
      role="status"
      className="flex flex-col gap-0.5 py-0.5 text-xs leading-5 text-text-tertiary"
    >
      <p className="flex min-w-0 items-center gap-2">
        <SquareSlash aria-hidden className="size-3 flex-none" />
        <span className="text-text-secondary">{words}</span>
        {/* The agent compacting on its own has no command to show. */}
        {typed.trim() !== "" && (
          <code
            dir="auto"
            className="min-w-0 truncate rounded-sm bg-muted px-1 font-mono text-2xs text-text-secondary"
          >
            {typed.trim()}
          </code>
        )}
      </p>
      {said !== "" && (
        <p
          dir="auto"
          className="whitespace-pre-wrap ps-5 [unicode-bidi:plaintext]"
        >
          {said}
        </p>
      )}
    </div>
  );
}

/** A live answer's words and tools between your steers and its saves: one reply each, as read back. */
type LiveBlock =
  | {
      kind: "reply";
      index: number;
      text: string;
      segments: Extract<StreamSegment, { kind: "text" | "tools" }>[];
    }
  | Extract<StreamSegment, { kind: "said" | "saved" }>;

/** The segments grouped the way the chat read back draws them. */
export function liveBlocks(segments: readonly StreamSegment[]): LiveBlock[] {
  const blocks: LiveBlock[] = [];
  for (const segment of segments) {
    if (segment.kind === "said" || segment.kind === "saved") {
      blocks.push(segment);
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last?.kind === "reply") {
      last.segments.push(segment);
      if (segment.kind === "text") {
        last.text = last.text
          ? `${last.text}\n\n${segment.text}`
          : segment.text;
      }
      continue;
    }
    blocks.push({
      kind: "reply",
      index: segment.index,
      text: segment.kind === "text" ? segment.text : "",
      segments: [segment],
    });
  }
  return blocks;
}

/**
 * The answer coming in now: your words lifting in from the box, then the
 * agent's words streaming under them and its tools on a rail between, and
 * under it all, while it works, the agent's mark and what it is doing.
 */
export function LiveAnswer({
  run,
  agent,
  agentId,
  threadId,
  onUndoLearning,
  onCopyUnsent,
  modelRetry = null,
}: {
  run: LiveRun;
  agent: string;
  /** The agent's logo for its working state; found from its name when left out. */
  agentId?: LogoId | null;
  /** The chat, for the approval cards waiting in it; none without it. */
  threadId?: string;
  /** Undo on what the agent saved to Harbor in this answer; absent where Harbor cannot be asked. */
  onUndoLearning?: (learning: ThreadLearning) => Promise<boolean>;
  /** "Continue in a copy" on a message the chat never got (it runs in another window). */
  onCopyUnsent?: () => void;
  /** The agent refused the model this answer was sent with: the way on, under the error. */
  modelRetry?: ModelRetry | null;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const waiting = usePendingApprovals(threadId ?? null).length > 0;
  const started = run.parts.length > 0;
  // A move to the agent's other account shows as one quiet line (limit-relay.ts).
  const runMove = accountMoveFrom(run.prompt);
  const segments = segmentsOf(run.parts);
  const lastSegment = segments[segments.length - 1];
  // A save's card comes after the tools it was saved in: those tools are still the newest.
  const lastTools =
    lastSegment?.kind === "saved" ? segments[segments.length - 2] : lastSegment;
  // Decided once, when the answer first draws: only a fresh send lifts in.
  const [justSent] = useState(
    () => Date.now() - Date.parse(run.sentAt) < JUST_SENT_MS,
  );
  // Never sent: your words stay on the card, not as a sent bubble.
  if (run.unsent) {
    return (
      <motion.div
        className="mt-4"
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduced ? CROSSFADE : MESSAGE}
      >
        <BusyElsewhereCard
          text={run.prompt}
          images={run.images ?? []}
          onCopy={onCopyUnsent}
          onRetry={() => {
            if (threadId) tryUnsentAgain(threadId);
          }}
        />
      </motion.div>
    );
  }
  return (
    <>
      <motion.div
        className="mt-4 origin-bottom-right"
        initial={
          !justSent ? false : reduced ? { opacity: 0 } : { opacity: 0, y: 12 }
        }
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={reduced ? CROSSFADE : SEND}
      >
        {run.quiet ? (
          <QuietCommandLine
            quiet={run.quiet}
            typed={run.prompt}
            running={run.running}
            failed={run.error !== null}
            said={run.parts
              .flatMap((part) => (part.kind === "text" ? [part.text] : []))
              .join("\n\n")
              .trim()}
          />
        ) : run.own ? (
          // A turn the agent took by itself: no message of yours started it.
          <p className="pe-1 text-right text-xs text-text-tertiary">
            {`${agent} went on by itself: something it started in the background finished.`}
          </p>
        ) : (
          <>
            {/* A switch's first message: what Harbor carried, as the chat will keep it. */}
            {run.sentText !== undefined && (
              <SwitchCard
                text={run.sentText}
                agent={agent}
                vendor={agentId ?? null}
                at={run.sentAt}
              />
            )}
            {/* A combine's first message: the chats it took in, as the chat will keep it. */}
            {run.sentText !== undefined && (
              <CombineCard text={run.sentText} agent={agent} />
            )}
            <SentImages urls={run.images ?? []} />
            {/* A relay's own words show as its card, not as a message of yours. */}
            {runMove && <AccountMoveEvent move={runMove} at={run.sentAt} />}
            {!runMove &&
              (run.sentText === undefined || !relayFrom(run.prompt)) && (
                <ChatBubble
                  text={run.prompt}
                  at={run.sentAt}
                  sending={!started && run.running}
                />
              )}
          </>
        )}
        {run.steer && (
          <p className="mt-1 pe-1 text-right text-xs text-text-tertiary">
            {run.steer === "restarted"
              ? `Harbor stopped the answer and sent this as a new turn, telling ${agent} its last answer was cut short.`
              : "The answer had already finished, so this went as the next turn."}
          </p>
        )}
      </motion.div>
      {/* A quiet command's words are in its line, not under it. */}
      {(run.quiet ? [] : liveBlocks(segments)).map((block, at, blocks) => {
        if (block.kind === "saved") {
          // What the agent saved to Harbor, said where it happened, with Undo once Harbor gave it an id.
          const learning = liveLearning(block.save);
          return (
            <div key={`saved ${block.index}`} className="mt-3">
              <ChatLearned
                learning={learning}
                saving={block.save.answer === undefined}
                onUndo={learning.shortId ? onUndoLearning : undefined}
              />
            </div>
          );
        }
        if (block.kind === "said") {
          // Your words, sent while it worked: it reads them after its current step.
          return (
            <motion.div
              key={block.index}
              className="mt-4 origin-bottom-right"
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={reduced ? CROSSFADE : SEND}
            >
              <ChatBubble text={block.text} at={block.at} />
              <p className="mt-1 pe-1 text-right text-xs text-text-tertiary">
                Sent while working. {agent} reads it after its current step.
              </p>
            </motion.div>
          );
        }
        // The reply as the chat read back will draw it (`ReplyWithSteps` in a
        // `ChatAgentMessage`), so the hand-over to it moves nothing.
        const done = !run.running && run.error === null;
        return (
          <div key={`reply ${block.index}`} className="mt-4">
            <ChatAgentMessage
              text={block.text}
              at={run.heardAt ? new Date(run.heardAt).toISOString() : null}
              latest
              actions={done && at === blocks.length - 1}
            >
              <div className="flex flex-col gap-2">
                {block.segments.map((segment) => {
                  // The tool the agent is in now is said by its working line below.
                  const running =
                    run.running &&
                    segment === lastTools &&
                    segment.kind === "tools"
                      ? (segment.steps[segment.steps.length - 1] ?? null)
                      : null;
                  if (
                    segment.kind === "tools" &&
                    running &&
                    segment.steps.length === 1
                  ) {
                    return null;
                  }
                  return (
                    <motion.div
                      key={segment.index}
                      initial={
                        segment.kind === "tools"
                          ? reduced
                            ? { opacity: 0 }
                            : { opacity: 0, y: 4 }
                          : false
                      }
                      animate={{ opacity: 1, y: 0 }}
                      transition={reduced ? CROSSFADE : MESSAGE}
                    >
                      {segment.kind === "tools" ? (
                        <ToolGroup steps={segment.steps} running={running} />
                      ) : (
                        <StreamingMarkdown
                          text={segment.text}
                          caret={run.running && segment === lastSegment}
                          className={AGENT_REPLY}
                        />
                      )}
                    </motion.div>
                  );
                })}
              </div>
            </ChatAgentMessage>
          </div>
        );
      })}
      {/* What Harbor answered for you this run, above anything still asking. */}
      {threadId && <HarborAllowedLines threadId={threadId} />}
      {threadId && (
        <div data-approvals={threadId} className={waiting ? "mt-4" : undefined}>
          <ApprovalStack
            threadId={threadId}
            agent={agent}
            agentId={agentId ?? null}
          />
        </div>
      )}
      <AnimatePresence initial={false}>
        {run.running && (
          <motion.div
            key="working"
            className="mt-4"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            // Gone in the frame the reply's actions come in, so the foot moves once.
            exit={{ opacity: 0, transition: { duration: 0 } }}
            transition={reduced ? CROSSFADE : MESSAGE}
          >
            <ChatTyping
              agent={agent}
              agentId={agentId}
              label={
                waiting
                  ? "Waiting for you"
                  : run.compacting
                    ? "Compacting the chat"
                    : activityLabel(run.parts)
              }
              since={run.sentAt}
            />
          </motion.div>
        )}
      </AnimatePresence>
      {threadId && (
        <StallLine
          key={run.sentAt}
          run={run}
          threadId={threadId}
          waitingOnYou={waiting}
        />
      )}
      {/* A limit end is told by the relay's card (relay-cards.tsx), not as an error. */}
      {run.error && !run.limit && (
        <motion.div
          className="mt-4"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduced ? CROSSFADE : MESSAGE}
        >
          <ChatError>{run.error}</ChatError>
          {modelRetry && <ModelRefusedLine retry={modelRetry} />}
        </motion.div>
      )}
    </>
  );
}
