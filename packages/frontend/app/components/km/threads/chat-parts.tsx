/**
 * The pieces a chat in Harbor is built from. Sizes come off Linear's own
 * agent chat (read from its live page, 2026-12-10): grouped bubbles, actions
 * on hover, Harbor's moments as dividers, a 46rem column.
 *
 * - `ChatDate`: the centred date over a chat and over each new day.
 * - `ChatBubble`: your words, right-aligned, 16px corners, tighter where
 *   messages sent in a row meet; time and Copy under it on hover.
 * - `ChatAgentMessage`: the agent's words as plain text, with the same actions.
 * - `ChatEvent`: one of Harbor's moments, a divider with its mark and a label.
 * - `ReplyBox`: the 44px pill at the foot, 22px corners, a round 28px
 *   button; it grows with the words up to five lines.
 */
import { useEffect, useState } from "react";

import { motion, useReducedMotion } from "framer-motion";
import {
  BookmarkPlus,
  Bot,
  Check,
  Copy,
  FilePenLine,
  FileText,
  GitFork,
  Globe,
  ListOrdered,
  LoaderCircle,
  type LucideIcon,
  PencilLine,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react";

import { timeLabel } from "@/components/km/model";
import { HarbourMark, KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

import { commandToGuard, GuardCommandMenu } from "./chat-guardrails";
import { CROSSFADE, MARK } from "./chat-motion";
import { ImageChip, MessageImages } from "./message-images";
import type { ThreadImage } from "./model";
import { editablePath, OpenInEditorButton } from "./open-in-editor";
import { type OpinionAction, ReplyActions } from "./reply-actions";
import {
  notSaved,
  shortPath,
  type ToolKind,
  toolKind,
  toolVerb,
} from "./stream-model";
import { agentIdByName, Thinking } from "./thinking";
import type { LiveSave } from "./use-thread-run";

/** The text every message is set in. */
// OpenBot's chat text (2026-12-13): 15px on a 20px line, a hair tight.
export const CHAT_TEXT =
  "text-[15px] font-normal leading-5 tracking-[-0.15px] text-text-primary";

export function ChatDate({
  at,
  children,
}: {
  at: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <time
      dateTime={at}
      className="block text-center text-2xs font-medium text-text-tertiary"
    >
      {children}
    </time>
  );
}

/**
 * Words with each "[Image #2]" an agent CLI put in shown as a quiet chip: for a
 * message whose images were not listed (an older app, or a chat Harbor only
 * kept the prompts of).
 */
function WithImages({ text }: { text: string }): React.ReactElement {
  const parts = text.split(/(\[Image #\d+\])/g).filter((part) => part !== "");
  return (
    <>
      {parts.map((part, index) =>
        /^\[Image #\d+\]$/.test(part) ? (
          <ImageChip key={index} />
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  );
}

/** The words with the "[Image #1]" marks taken out: the images show themselves. */
export function withoutImageMarks(text: string): string {
  return text.replace(/\[Image #\d+\][ \t]?/g, "").trim();
}

/** Copy: a quiet icon that turns to a tick for a moment once the words are on the clipboard. */
function CopyButton({ text }: { text: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : "Copy"}
      title={copied ? "Copied" : "Copy"}
      onClick={() => {
        void copyText(text).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
      className={cn(
        "grid size-6 place-items-center rounded-md text-text-tertiary transition-colors hover:bg-accent hover:text-text-primary",
        KM_FOCUS,
      )}
    >
      {copied ? (
        <Check aria-hidden className="size-3" />
      ) : (
        <Copy aria-hidden className="size-3" />
      )}
    </button>
  );
}

/**
 * The time and actions under your message. Hidden until the pointer is over
 * the message (or a key lands on one), so the chat reads as words alone. An
 * agent's reply has its own row (`reply-actions.tsx`).
 */
function MessageActions({
  text,
  at,
  onSaveRule,
  onSaveHowTo,
  onEdit,
  onFork,
}: {
  text: string;
  at: string | null;
  /** Keep these words as a rule; absent where a rule cannot be saved. */
  onSaveRule?: (text: string) => void;
  /** Write these words down as a how-to, in a form that opens with them; absent where none can be saved. */
  onSaveHowTo?: (text: string) => void;
  /** Put these words back in the box to change and send again. */
  onEdit?: (text: string) => void;
  /** Start a new chat that carries the chat up to here; absent where none can start. */
  onFork?: () => void;
}): React.ReactElement {
  return (
    <div
      className={cn(
        // One line whatever the message's width: under a short message ("ok")
        // the row was squeezed to the bubble and every label broke in two.
        "flex h-6 items-center justify-end gap-1 whitespace-nowrap pe-1 text-xs tabular-nums text-text-tertiary opacity-0 transition-opacity duration-base focus-within:opacity-100 group-hover/message:opacity-100 [&>*]:shrink-0",
      )}
    >
      {at && <time dateTime={at}>{timeLabel(at)}</time>}
      {onEdit && (
        <button
          type="button"
          title="Put these words back in the box to change and send again"
          onClick={() => onEdit(text)}
          className={cn(
            "flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-text-tertiary transition-colors hover:bg-accent hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          <PencilLine aria-hidden className="size-3" />
          Edit and resend
        </button>
      )}
      {onFork && (
        <button
          type="button"
          title="Start a new chat with the same agent and folder that carries this chat up to here"
          onClick={onFork}
          className={cn(
            "flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-text-tertiary transition-colors hover:bg-accent hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          <GitFork aria-hidden className="size-3" />
          Fork from here
        </button>
      )}
      {onSaveRule && (
        <button
          type="button"
          onClick={() => onSaveRule(text)}
          className={cn(
            "flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-text-tertiary transition-colors hover:bg-accent hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          <BookmarkPlus aria-hidden className="size-3" />
          Save as rule
        </button>
      )}
      {onSaveHowTo && (
        <button
          type="button"
          title="Write these steps down as a how-to every agent can open"
          onClick={() => onSaveHowTo(text)}
          className={cn(
            "flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-text-tertiary transition-colors hover:bg-accent hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          <ListOrdered aria-hidden className="size-3" />
          Save as how-to
        </button>
      )}
      <CopyButton text={text} />
    </div>
  );
}

/**
 * Your words. Messages sent one after another group as one stack: the
 * corners where they meet tighten, as in a phone's messages. A message still
 * on its way to the agent shows faded.
 */
export function ChatBubble({
  text,
  at,
  joinsAbove = false,
  joinsBelow = false,
  sending = false,
  onSaveRule,
  onSaveHowTo,
  onEdit,
  onFork,
  images,
}: {
  text: string;
  at: string | null;
  joinsAbove?: boolean;
  joinsBelow?: boolean;
  sending?: boolean;
  onSaveRule?: (text: string) => void;
  /** Open "Save as how-to" with these words; absent where none can be saved. */
  onSaveHowTo?: (text: string) => void;
  /** Put the words back in the box; absent where nothing can be sent. */
  onEdit?: (text: string) => void;
  /** A new chat carrying this one up to here ("Fork from here"); absent where none can start. */
  onFork?: () => void;
  /** The images the person put in it, shown over the words; their "[Image #1]" marks go. */
  images?: readonly ThreadImage[];
}): React.ReactElement {
  const hasImages = images !== undefined && images.length > 0;
  const words = hasImages ? withoutImageMarks(text) : text;
  return (
    <div
      className={cn(
        "group/message flex flex-col items-end gap-0.5 transition-opacity",
        sending && "opacity-80",
      )}
    >
      {hasImages && <MessageImages images={images} />}
      {words !== "" && (
        <div
          dir="auto"
          className={cn(
            // The person's words on their own grey, with the reply's own ink. In
            // Night it is #2e2e2e against the reply's #212121, so whose words are
            // whose shows at a glance (OpenBot's 3-step gap read as one colour);
            // the off-white text stays near 12:1 on it.
            "max-w-[80%] whitespace-pre-wrap break-words rounded-[22px] bg-neutral-100 px-3 py-2 dark:bg-neutral-300",
            // Each line the person wrote takes its own direction, so Hebrew
            // and English lines in one message both read the right way.
            "text-start [unicode-bidi:plaintext]",
            joinsAbove && "rounded-tr-lg",
            joinsBelow && "rounded-br-lg",
            CHAT_TEXT,
          )}
        >
          <WithImages text={words} />
        </div>
      )}
      {!joinsBelow && !sending && (
        <MessageActions
          text={text}
          at={at}
          onSaveRule={onSaveRule}
          onSaveHowTo={onSaveHowTo}
          onEdit={onEdit}
          onFork={onFork}
        />
      )}
    </div>
  );
}

const TOOL_ICONS: Record<ToolKind, LucideIcon> = {
  harbor: BookmarkPlus,
  shell: SquareTerminal,
  read: FileText,
  edit: FilePenLine,
  search: Search,
  "web-search": Globe,
  "web-fetch": Globe,
  agent: Bot,
  other: Wrench,
};

/**
 * The agent using a tool while it answers: one quiet line on the rail. An icon for the kind of tool, what it did ("Ran",
 * "Read"), what it touched in monospace, and at the end a spinner while it
 * is the tool running now, a tick once it is done.
 */
export function ChatToolLine({
  name,
  detail,
  state = "done",
  saved,
}: {
  name: string;
  detail: string;
  /** "running" while it is the newest thing the agent is doing. */
  state?: "running" | "done";
  /** Harbor's save tool: what it saved, said in words ("Saved to Harbor: ..."). */
  saved?: LiveSave;
}): React.ReactElement {
  const Icon = TOOL_ICONS[toolKind(name)];
  const running = state === "running";
  // A save says what it saved, in plain words, never the tool's name.
  const kind = toolKind(name);
  const shown = kind === "harbor" ? (saved?.text ?? "") : shortPath(detail);
  const verb =
    kind === "harbor" && notSaved(saved)
      ? "Not saved to Harbor"
      : toolVerb(name, running);
  const fileToOpen =
    kind === "read" || kind === "edit" ? editablePath(detail) : null;
  // A command it ran can be made one Harbor asks about or stops.
  const toGuard =
    kind === "shell" && name.toLowerCase() !== "bashoutput"
      ? commandToGuard(detail)
      : null;
  return (
    <div
      className="group/tool flex h-7 min-w-0 items-center gap-2 text-xs leading-5"
      title={(kind === "harbor" ? shown : detail) || undefined}
    >
      <span
        aria-hidden
        className={cn(
          "relative z-[1] grid size-5 flex-none place-items-center rounded-md bg-background transition-colors duration-300",
          running ? "text-text-primary" : "text-text-tertiary",
        )}
      >
        <Icon className="size-3.5" strokeWidth={1.75} />
      </span>
      <span
        className={cn(
          "flex-none transition-colors duration-300",
          running ? "text-text-primary" : "text-text-secondary",
        )}
      >
        {kind === "harbor" && shown ? `${verb}:` : verb}
      </span>
      {shown && shown !== name && (
        <span
          dir={kind === "harbor" ? "auto" : undefined}
          className={cn(
            "min-w-0 truncate text-xs text-text-tertiary",
            kind !== "harbor" && "font-mono",
          )}
        >
          {shown}
        </span>
      )}
      {fileToOpen && (
        <OpenInEditorButton
          path={fileToOpen}
          className="opacity-0 transition-opacity duration-fast focus-visible:opacity-100 group-hover/tool:opacity-100"
        />
      )}
      {toGuard && !running && (
        <GuardCommandMenu
          command={toGuard}
          className="opacity-0 transition-opacity duration-fast focus-visible:opacity-100 group-hover/tool:opacity-100 data-[state=open]:opacity-100"
        />
      )}
      <span className="grid size-4 flex-none place-items-center">
        {running ? (
          <LoaderCircle
            aria-label="Running"
            className="stream-spin size-3 text-text-tertiary"
          />
        ) : (
          <Check aria-label="Done" className="size-3 text-text-tertiary/70" />
        )}
      </span>
    </div>
  );
}

/**
 * The agent is answering: its mark, breathing, what it is doing now under a
 * passing light, and a clock. Without a label it says "Thinking".
 */
export function ChatTyping({
  agent,
  agentId,
  label = "Thinking",
  since = null,
}: {
  agent: string;
  /** The agent's logo; worked out from its name when left out. */
  agentId?: AgentId | null;
  label?: string;
  /** When the work started, for the clock. */
  since?: string | null;
}): React.ReactElement {
  return (
    <Thinking
      agent={agent}
      agentId={agentId === undefined ? agentIdByName(agent) : agentId}
      label={label}
      since={since}
    />
  );
}

/** Something went wrong with a run, said in the chat where it happened. */
export function ChatError({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <p
      role="alert"
      className="rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs leading-5 text-text-primary"
    >
      {children}
    </p>
  );
}

/** What the chat offers when the agent refused the model an answer was sent with. */
export interface ModelRetry {
  /** The agent, as a person calls it ("Codex"). */
  agent: string;
  /** The model it refused. */
  model: string;
  /** The first other model the account lists, or null when there is none. */
  to: { id: string; label: string } | null;
  /** Send the same message again on `to`, which the chat then keeps. */
  onRetry: () => void;
}

/**
 * Under the error, after the agent refused its model (its plan does not
 * include it): one plain line, and one click to send it again on a model
 * the account lists.
 */
export function ModelRefusedLine({
  retry,
}: {
  retry: ModelRetry;
}): React.ReactElement {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 px-1">
      <p className="text-xs leading-5 text-text-secondary">
        {retry.agent} can&apos;t use {retry.model} on this account.
        {!retry.to && " Pick another model in the box."}
      </p>
      {retry.to && (
        <Button variant="outline" size="sm" onClick={retry.onRetry}>
          Try again with {retry.to.label}
        </Button>
      )}
    </div>
  );
}

/** The agent's words across the column, and the one action row under them (`reply-actions.tsx`). */
export function ChatAgentMessage({
  text,
  at,
  onSaveHowTo,
  latest = false,
  opinion = null,
  actions = true,
  children,
}: {
  text: string;
  at: string | null;
  /** Open "Save as how-to" with the reply as its steps; absent where none can be saved. */
  onSaveHowTo?: (text: string) => void;
  /** The newest reply: its actions always show. */
  latest?: boolean;
  /** The second opinion's ask, on the newest reply only. */
  opinion?: OpinionAction | null;
  /** False while the live answer is still coming in: no Copy on half a reply. */
  actions?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="group/message flex flex-col gap-1">
      {children}
      {actions && (
        <ReplyActions
          text={text}
          at={at}
          latest={latest}
          onSaveHowTo={onSaveHowTo}
          opinion={opinion}
        />
      )}
    </div>
  );
}

/**
 * A hairline beside a Harbor divider, fading out toward the chat's edge. The
 * first time the divider comes into view a light runs along it, outward from
 * Harbor's mark, once: a moment of "Harbor did this", then still.
 */
function Hairline({
  side,
  reduced,
}: {
  side: "start" | "end";
  reduced: boolean;
}): React.ReactElement {
  // The light is 40% of the line; it starts beside the mark and leaves at the far end.
  const fromMark = side === "start" ? "250%" : "-100%";
  const toEdge = side === "start" ? "-100%" : "250%";
  return (
    <span
      aria-hidden
      className={cn(
        "relative h-px min-w-6 flex-1 overflow-hidden bg-neutral-300",
        side === "start"
          ? "[mask-image:linear-gradient(to_left,black_55%,transparent)]"
          : "[mask-image:linear-gradient(to_right,black_55%,transparent)]",
      )}
    >
      {!reduced && (
        <motion.span
          className="absolute inset-y-0 left-0 w-2/5 bg-[linear-gradient(90deg,transparent,hsl(var(--text-primary)/0.9),transparent)]"
          variants={{
            rest: { x: fromMark, opacity: 0 },
            seen: {
              x: toEdge,
              opacity: [0, 1, 1, 0],
              transition: {
                duration: 1.15,
                delay: 0.12,
                ease: [0.25, 0.1, 0.25, 1],
                opacity: {
                  duration: 1.15,
                  delay: 0.12,
                  times: [0, 0.15, 0.7, 1],
                },
              },
            },
          }}
        />
      )}
    </span>
  );
}

/**
 * One of Harbor's moments in the chat, drawn as a divider: Harbor's mark on
 * its own small tile, what it did, and a hairline either side. It reads as
 * "this happened here" without taking a message's place. The first time it
 * comes into view the mark settles in and a light runs out along the lines.
 */
export function ChatEvent({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  return (
    <motion.div
      initial="rest"
      whileInView="seen"
      viewport={{ once: true, amount: 0.9 }}
      className="flex min-w-0 items-center gap-3 py-1.5"
    >
      <Hairline side="start" reduced={reduced} />
      <p className="flex min-w-0 max-w-[85%] items-center gap-2 text-xs leading-5 text-text-tertiary">
        <motion.span
          aria-hidden
          variants={{
            rest: reduced ? { opacity: 0 } : { opacity: 0, scale: 0.7 },
            seen: {
              opacity: 1,
              scale: 1,
              transition: reduced ? CROSSFADE : MARK,
            },
          }}
          className="grid size-5 flex-none place-items-center rounded-md bg-neutral-200 ring-1 ring-inset ring-border"
        >
          <HarbourMark className="size-3 text-text-primary" />
        </motion.span>
        <span className="min-w-0">
          <span className="font-medium text-text-primary">Harbor</span>{" "}
          {children}
        </span>
      </p>
      <Hairline side="end" reduced={reduced} />
    </motion.div>
  );
}
