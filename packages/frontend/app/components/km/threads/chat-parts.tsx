/**
 * The pieces a chat in Harbor is built from. Sizes come off Linear's own
 * agent chat (read from its live page, 2026-12-10); the patterns (grouped
 * bubbles, actions on hover, system moments as dividers, a 46rem column)
 * follow T3 Code's timeline (github.com/pingdotgg/t3code, MIT).
 *
 * - `ChatDate`: the centred date over a chat and over each new day.
 * - `ChatBubble`: your words, right-aligned, 16px corners, tighter where
 *   messages sent in a row meet; time and Copy under it on hover.
 * - `ChatAgentMessage`: the agent's words as plain text, with the same actions.
 * - `ChatEvent`: one of Harbor's moments, a divider with its mark and a label.
 * - `ChatComposer`: the 44px pill at the foot, 22px corners, a round 28px
 *   button; it grows with the words up to five lines.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  ArrowUp,
  Check,
  Copy,
  Image as ImageIcon,
  LoaderCircle,
} from "lucide-react";

import { timeLabel } from "@/components/km/model";
import { HarbourMark, KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

/** The text every message is set in. */
export const CHAT_TEXT = "text-[15px] font-[450] leading-6 text-text-primary";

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
      className="block text-center text-xs font-medium text-neutral-500"
    >
      {children}
    </time>
  );
}

/** Words with each "[Image #2]" an agent CLI put in shown as a quiet chip. */
function WithImages({ text }: { text: string }): React.ReactElement {
  const parts = text.split(/(\[Image #\d+\])/g).filter((part) => part !== "");
  return (
    <>
      {parts.map((part, index) =>
        /^\[Image #\d+\]$/.test(part) ? (
          <span
            key={index}
            className="mx-0.5 inline-flex h-5 items-center gap-1 rounded-[5px] bg-background/50 px-1.5 align-[1px] text-xs text-text-tertiary"
          >
            <ImageIcon aria-hidden className="size-3" />
            Image
          </span>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  );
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
        void navigator.clipboard.writeText(text).then(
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
 * The time and Copy under a message. Hidden until the pointer is over the
 * message (or a key lands on Copy), so the chat reads as words alone.
 */
function MessageActions({
  text,
  at,
  align,
}: {
  text: string;
  at: string | null;
  align: "start" | "end";
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex h-6 items-center gap-1 text-xs tabular-nums text-text-tertiary opacity-0 transition-opacity duration-200 focus-within:opacity-100 group-hover/message:opacity-100",
        align === "end" ? "justify-end pe-1" : "ps-0",
      )}
    >
      {align === "end" && at && <time dateTime={at}>{timeLabel(at)}</time>}
      <CopyButton text={text} />
      {align === "start" && at && <time dateTime={at}>{timeLabel(at)}</time>}
    </div>
  );
}

/**
 * Your words. Messages sent one after another group as one stack: the
 * corners where they meet tighten, as in a phone's messages.
 */
export function ChatBubble({
  text,
  at,
  joinsAbove = false,
  joinsBelow = false,
}: {
  text: string;
  at: string | null;
  joinsAbove?: boolean;
  joinsBelow?: boolean;
}): React.ReactElement {
  return (
    <div className="group/message flex flex-col items-end gap-0.5">
      <div
        dir="auto"
        className={cn(
          "max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-neutral-300 px-3.5 py-2.5",
          joinsAbove && "rounded-tr-md",
          joinsBelow && "rounded-br-md",
          CHAT_TEXT,
        )}
      >
        <WithImages text={text} />
      </div>
      {!joinsBelow && <MessageActions text={text} at={at} align="end" />}
    </div>
  );
}

/** The agent's words: plain text across the column, its time and Copy under it on hover. */
export function ChatAgentMessage({
  text,
  at,
  children,
}: {
  text: string;
  at: string | null;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="group/message flex flex-col gap-1 px-1">
      {children}
      <MessageActions text={text} at={at} align="start" />
    </div>
  );
}

/**
 * One of Harbor's moments in the chat, drawn as a divider: a hairline either
 * side and, between them, Harbor's mark and what it did. A divider reads as
 * "this happened here" without taking a message's place.
 */
export function ChatEvent({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex min-w-0 items-center gap-3 py-1 text-xs text-text-tertiary">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <p className="flex min-w-0 max-w-[80%] items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1">
        <HarbourMark className="size-3 flex-none text-text-secondary" />
        <span className="min-w-0">
          <span className="font-medium text-text-secondary">Harbor</span>{" "}
          {children}
        </span>
      </p>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}

/** How tall the composer's words may grow before they scroll: five lines. */
const COMPOSER_MAX_PX = 5 * 24;

export function ChatComposer({
  placeholder,
  label,
  hint,
  busy,
  onSubmit,
}: {
  placeholder: string;
  /** What the button does, for a screen reader and its tooltip. */
  label: string;
  /** A short line under the pill saying where the words go. */
  hint: React.ReactNode;
  busy: boolean;
  /** Resolves true when the words were taken, so the box empties. */
  onSubmit: (text: string) => Promise<boolean>;
}): React.ReactElement {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const ready = text.trim() !== "" && !busy;

  // Grow with the words, as Linear's box does, up to five lines.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_PX)}px`;
  }, [text]);

  const submit = async (): Promise<void> => {
    if (!ready) return;
    if (await onSubmit(text.trim())) setText("");
  };

  return (
    <div className="flex flex-col gap-1.5">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        className={cn(
          "flex items-end gap-2 rounded-[22px] border border-border bg-muted py-2 pl-4 pr-2",
          "transition-colors focus-within:border-input",
        )}
      >
        <textarea
          ref={box}
          rows={1}
          dir="auto"
          value={text}
          aria-label={placeholder}
          placeholder={placeholder}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit();
          }}
          className={cn(
            "min-h-7 flex-1 resize-none bg-transparent py-0.5 outline-none placeholder:text-neutral-500",
            CHAT_TEXT,
          )}
        />
        <button
          type="submit"
          disabled={!ready}
          aria-label={label}
          title={label}
          className={cn(
            "grid size-7 flex-none place-items-center rounded-full transition-colors",
            ready
              ? "bg-text-primary text-background hover:bg-text-secondary"
              : "bg-neutral-300 text-text-tertiary",
            KM_FOCUS,
          )}
        >
          {busy ? (
            <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
          ) : (
            <ArrowUp aria-hidden className="size-3.5" />
          )}
        </button>
      </form>
      <p className="px-4 text-xs text-neutral-500">{hint}</p>
    </div>
  );
}
