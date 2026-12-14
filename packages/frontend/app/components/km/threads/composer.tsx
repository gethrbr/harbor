/**
 * The box under a chat: the words, then a row of properties (agent and
 * model, folder, what the agent may do) the way Linear lays out an issue's
 * properties, and one labelled key on the right that reads Send, Sending or
 * Stop. Plus the picker for what the agent may do.
 *
 * Motion: the card grows a line at a time on a spring; the key's fills and
 * words crossfade in place and it sinks to 0.97 on pointer-down. Only
 * transform and opacity move, except the box's height.
 */
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowUp,
  ChevronDown,
  Eye,
  FilePenLine,
  ListChecks,
  LoaderCircle,
  type LucideIcon,
  Square,
  SquareTerminal,
} from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import {
  type BuiltinRun,
  builtinUse,
  usageAnswer,
} from "@/components/km/threads/agent-builtins";
import {
  type DraftImage,
  dragHasFiles,
  dropImages,
  filesOf,
  takeImages,
} from "@/components/km/threads/attachments";
import { CHAT_TEXT } from "@/components/km/threads/chat-parts";
import {
  ComposerHelpContext,
  ComposerMenu,
  filterFiles,
  harborCommand,
  howToItems,
  type MenuItem,
  menuQuery,
  recallEmpty,
  recallItems,
  slashItems,
  useAgentCommands,
  useFolderFiles,
} from "@/components/km/threads/composer-help";
import {
  FADE,
  GROW,
  MarkScope,
  PopoverSurface,
  PRESS,
  SLIDE,
  SWAP,
  useCalm,
} from "@/components/km/threads/composer-motion";
import { canPlan } from "@/components/km/threads/composer-options";
import { openComposerPicker } from "@/components/km/threads/composer-pickers";
import {
  ComposerToolbar,
  type ToolbarItem,
} from "@/components/km/threads/composer-toolbar";
import {
  DictationButton,
  DictationLines,
} from "@/components/km/threads/dictation-button";
import { insertDictation } from "@/components/km/threads/dictation-model";
import {
  readDraft,
  readDraftImages,
  writeDraft,
  writeDraftImages,
} from "@/components/km/threads/drafts";
import { AttachButton, ImageTray } from "@/components/km/threads/image-tray";
import { listMove } from "@/components/km/threads/list-keys";
import {
  type MemorySearch,
  MemorySearchProbe,
} from "@/components/km/threads/memory-search";
import type { RunMode } from "@/components/km/threads/model";
import { chatScrollOf, scrollChat } from "@/components/km/threads/page-regions";
import { QueueStack } from "@/components/km/threads/queue-stack";
import {
  restoredText,
  StashButton,
  stashWords,
} from "@/components/km/threads/stash";
import { SEND_LIMIT } from "@/components/km/threads/switches";
import { useDictation } from "@/components/km/threads/use-dictation";
import type { QueueView } from "@/components/km/threads/use-thread-run";
import { cn } from "@/lib/utils";

/** No how-tos: one steady list, so `/recall` does not search again on every render. */
const NO_HOWTOS: readonly never[] = [];
/** `/recall` before anything is asked. */
const IDLE: MemorySearch = { state: "idle" };

/** The words' padding, top and bottom (pt-3 and pb-1.5). */
const WORDS_PAD_PX = 18;
/** Eight lines of words, then the box scrolls. */
const WORDS_MAX_PX = 8 * 24 + WORDS_PAD_PX;
/** Two lines' room when empty, so the box reads as a place to write. */
const WORDS_MIN_PX = 2 * 24 + WORDS_PAD_PX;

/**
 * A property in the box's row: an icon and a value, no frame until hovered,
 * the way Linear shows an issue's properties.
 */
export const COMPOSER_CONTROL = cn(
  "inline-flex h-[26px] min-w-0 flex-none select-none items-center gap-[5px] rounded-md pl-1.5 pr-1 text-xs font-medium text-text-secondary",
  "outline-none transition-[background-color,color,transform] duration-press ease-out motion-safe:active:scale-[0.97]",
  "hover:bg-text-primary/[0.06] hover:text-text-primary data-[state=open]:bg-text-primary/[0.08] data-[state=open]:text-text-primary",
  "disabled:pointer-events-none disabled:opacity-50 [&>svg]:size-[14px] [&>svg]:flex-none [&>svg]:text-text-tertiary",
  KM_FOCUS,
);

/** The small down mark after a property's value. */
export function ControlCaret(): React.ReactElement {
  return (
    <ChevronDown
      aria-hidden
      strokeWidth={2.25}
      className="!size-[11px] opacity-60"
    />
  );
}

/** How Harbor names each way of letting the agent work, in its own words. */
interface ModeWords {
  name: string;
  line: string;
  icon: LucideIcon;
  /** The key that picks it while the picker is open. */
  key: string;
}

export const MODE_WORDS: Record<RunMode, ModeWords> = {
  ask: {
    name: "Look only",
    line: "Reads and answers. Stops at anything that needs your OK.",
    icon: Eye,
    key: "1",
  },
  plan: {
    name: "Plan first",
    line: "Looks around and proposes a plan. Builds only when you say so.",
    icon: ListChecks,
    key: "2",
  },
  edits: {
    name: "Edit here",
    line: "Changes files in this folder without asking.",
    icon: FilePenLine,
    key: "3",
  },
  full: {
    name: "Run anything",
    line: "Any command, no questions. Harbor still blocks what your rules forbid.",
    icon: SquareTerminal,
    key: "4",
  },
};

const MODE_ORDER: readonly RunMode[] = ["ask", "plan", "edits", "full"];

/** The modes an agent offers: plan only where Harbor can run it in one. */
export function modesFor(vendor: string | null | undefined): RunMode[] {
  if (vendor === undefined) return [...MODE_ORDER];
  return MODE_ORDER.filter((mode) => mode !== "plan" || canPlan(vendor));
}

/** How long a picked mode's mark is seen sliding before the list closes. */
const SETTLE_MS = 160;

/**
 * What the agent may do on its own: a property in the box's row opening a
 * short list. The mark slides to the mode you move to (arrows, 1 to 4, or a
 * click); Enter or a click closes it. Run anything tints only its icon with the
 * warning colour: the words stay neutral, so a chat left on it is marked, not
 * shouting.
 * Plan first shows only for an agent Harbor can run in plan mode (`vendor`);
 * with it picked on one that cannot, the picker shows Look only, which is
 * what the run gets.
 */
export function ModePicker({
  mode: picked,
  onMode,
  disabled = false,
  vendor,
}: {
  mode: RunMode;
  onMode: (mode: RunMode) => void;
  disabled?: boolean;
  /** The chat's agent; left out, every mode shows. */
  vendor?: string | null;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const calm = useCalm();
  const list = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  const order = modesFor(vendor);
  const mode = order.includes(picked) ? picked : "ask";
  const words = MODE_WORDS[mode];
  const Icon = words.icon;

  useEffect(
    () => () => {
      if (closing.current) clearTimeout(closing.current);
    },
    [],
  );

  const step = (by: number): void => {
    const at = order.indexOf(mode);
    const next = order[(at + by + order.length) % order.length];
    if (next) onMode(next);
  };

  const choose = (next: RunMode): void => {
    onMode(next);
    if (closing.current) clearTimeout(closing.current);
    closing.current = setTimeout(() => setOpen(false), calm ? 0 : SETTLE_MS);
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        disabled={disabled}
        // Cmd+. opens it (composer-pickers.ts).
        data-composer-picker="mode"
        aria-label={`What the agent may do: ${words.name}`}
        title="What the agent may do (Cmd+.)"
        // Grey like the other controls: the words say what it allows.
        className={COMPOSER_CONTROL}
      >
        <Icon aria-hidden />
        {words.name}
        <ControlCaret />
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        side="bottom"
        className="w-[20rem] py-1"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          list.current?.focus();
        }}
      >
        <MarkScope>
          <div
            ref={list}
            role="radiogroup"
            aria-label="What the agent may do"
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                step(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                step(-1);
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setOpen(false);
              } else {
                const byKey = order.find(
                  (m) => MODE_WORDS[m].key === event.key,
                );
                if (byKey) {
                  event.preventDefault();
                  choose(byKey);
                }
              }
            }}
            className="flex flex-col px-1 outline-none"
          >
            {order.map((option) => {
              const { name, line, icon: OptionIcon, key } = MODE_WORDS[option];
              const on = option === mode;
              return (
                <div
                  key={option}
                  role="radio"
                  aria-checked={on}
                  aria-label={name}
                  tabIndex={-1}
                  onClick={() => choose(option)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") choose(option);
                  }}
                  className="relative flex cursor-default select-none gap-2.5 rounded-lg px-2 py-2 transition-transform duration-press motion-safe:active:scale-[0.985]"
                >
                  {on && (
                    <motion.span
                      layoutId="mode-mark"
                      aria-hidden
                      transition={calm ? { duration: 0 } : SLIDE}
                      className="absolute inset-0 rounded-lg bg-highlight"
                    />
                  )}
                  <span
                    aria-hidden
                    className={cn(
                      "relative mt-px grid size-6 flex-none place-items-center rounded-md border border-border bg-background text-text-secondary",
                    )}
                  >
                    <OptionIcon className="size-[13px]" />
                  </span>
                  <span className="relative min-w-0 flex-1">
                    <span className="block text-xs font-medium leading-5 text-text-primary">
                      {name}
                    </span>
                    <span className="block text-xs leading-4 text-text-tertiary">
                      {line}
                    </span>
                  </span>
                  <kbd
                    aria-hidden
                    className="relative mt-0.5 h-[18px] min-w-[18px] flex-none rounded-md text-center font-sans text-2xs leading-[18px] text-text-tertiary"
                  >
                    {key}
                  </kbd>
                </div>
              );
            })}
          </div>
        </MarkScope>
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}

/** What the key on the right is now. */
type KeyState = "idle" | "ready" | "queue" | "sending" | "stop";

/**
 * One round white key for the box's whole cycle, as OpenBot draws it
 * (2026-12-13): an arrow to send or queue, a square to stop, a spinner while
 * sending, and the whole key at 42% while there is nothing to send. Its glyph
 * swaps on a short rise and it sinks on pointer-down; one size, so it never
 * jumps. The words live in its label and tooltip.
 */
function SendKey({
  state,
  label,
  onStop,
}: {
  state: KeyState;
  label: string;
  onStop?: () => void;
}): React.ReactElement {
  const calm = useCalm();
  const stop = state === "stop";
  const queue = state === "queue";
  const live = state === "ready" || queue || stop;
  return (
    <motion.button
      type={stop ? "button" : "submit"}
      disabled={!live}
      aria-label={stop ? "Stop" : queue ? "Queue" : label}
      aria-busy={state === "sending" || undefined}
      title={
        stop
          ? "Stop the agent (Esc)"
          : queue
            ? "Send when the agent is done (Enter). Esc stops it."
            : `${label} (Enter)`
      }
      onClick={stop ? onStop : undefined}
      whileTap={live && !calm ? { scale: PRESS } : undefined}
      transition={{ type: "spring", visualDuration: 0.14, bounce: 0 }}
      className={cn(
        "relative grid size-7 flex-none select-none place-items-center overflow-hidden rounded-full bg-white text-[#1a1a1a] outline-none hover:bg-[#dadada] disabled:cursor-default disabled:opacity-[0.42] disabled:hover:bg-white",
        KM_FOCUS,
      )}
    >
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={state === "ready" || state === "idle" || queue ? "send" : state}
          aria-hidden
          initial={calm ? { opacity: 0 } : { opacity: 0, y: 7 }}
          animate={{ opacity: 1, y: 0, transition: calm ? FADE : SWAP }}
          exit={
            calm
              ? { opacity: 0, transition: FADE }
              : { opacity: 0, y: -7, transition: { duration: 0.1 } }
          }
          className="grid place-items-center"
        >
          {state === "sending" ? (
            <LoaderCircle className="size-4 animate-spin" />
          ) : stop ? (
            <Square className="size-3 fill-current" strokeWidth={0} />
          ) : (
            <ArrowUp className="size-4" strokeWidth={2.25} />
          )}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  );
}

/**
 * The box under a chat: the words on top, the properties (`controls`) under
 * them on the left, the Send key on the right. While the agent answers the
 * key is a red Stop; with `queue` given, words typed meanwhile wait in an
 * "Up next" tray over the box and the key reads Queue.
 *
 * Images come in by paste, by dropping files anywhere on the page, or by the
 * paperclip, and show as thumbnails over the words.
 *
 * Keys: Enter or Cmd/Ctrl+Enter sends (or queues), Shift+Enter is a new
 * line, Escape stops the agent while it answers. Up in an empty box brings
 * back your last message (`recall`) to change and send again.
 */
export function ReplyBox({
  placeholder,
  label,
  hint,
  busy,
  disabled = false,
  controls,
  meter,
  focusOnOpen = false,
  onSubmit,
  onSteer,
  steersLive = false,
  onStop,
  queue,
  agent = "the agent",
  imageNote = null,
  acceptImages = true,
  recall = null,
  draft = null,
}: {
  placeholder: string;
  /** What the key does, for a screen reader and its tooltip. */
  label: string;
  /** A short line under the card saying where the words go. */
  hint: React.ReactNode;
  /** The agent is answering: the key becomes Stop when `onStop` is given. */
  busy: boolean;
  /** Nothing can be sent from here: the box shows why in its placeholder. */
  disabled?: boolean;
  /**
   * The properties in the box's row, left of the Send key; the lowest
   * priority fold into "..." when the row is narrow (composer-toolbar.tsx).
   */
  controls?: readonly ToolbarItem[];
  /** A quiet reading at the row's right end, before the Send key: how full the context is. */
  meter?: React.ReactNode;
  /** Put the cursor in the box when it appears (a new chat). */
  focusOnOpen?: boolean;
  /**
   * Resolves true when the words were taken (sent, or queued while the agent
   * answers), so the box empties. Images come second, only when there are any.
   */
  onSubmit: (text: string, images?: DraftImage[]) => Promise<boolean>;
  /**
   * "Send now and steer" while the agent answers (Cmd/Ctrl+Shift+Enter):
   * stops the answer and sends the words as the next turn at once; with
   * `steersLive`, "Send now" puts them into the running answer instead.
   */
  onSteer?: (text: string, images?: DraftImage[]) => Promise<boolean>;
  /**
   * The agent takes words into its running answer (Claude Code): the button
   * says "Send now", and words without images go in without a stop.
   */
  steersLive?: boolean;
  onStop?: () => void;
  /**
   * The chat's waiting messages. Given (even null), the box stays open while
   * the agent answers and what you send waits in line; null shows no tray.
   */
  queue?: QueueView | null;
  /** The agent's name, for the waiting line. */
  agent?: string;
  /** A small line under the thumbnails when the agent gets images as paths. */
  imageNote?: string | null;
  /** Images may be pasted, dropped or picked. */
  acceptImages?: boolean;
  /** Your last message here, which Up in the empty box brings back. */
  recall?: string | null;
  /**
   * Words put in the box from outside (Edit on one of your messages). A new
   * object each time, so the same words can be put in twice.
   */
  draft?: { readonly text: string } | null;
}): React.ReactElement {
  const calm = useCalm();
  // What the page gives this box: its draft's key, the agent and folder for
  // `/` and `@`, and Harbor's own commands. None in a box outside Threads.
  const help = useContext(ComposerHelpContext);
  const draftKey = help?.draftKey ?? null;
  const [text, setText] = useState(() => readDraft(draftKey));
  const [caret, setCaret] = useState(0);
  // The menu the words open, unless Escape closed it for this word.
  const [closedAt, setClosedAt] = useState<string | null>(null);
  // The menu belongs to the words: it shows only while they have the cursor,
  // so a click elsewhere closes it and Escape (which the words handle) always
  // reaches it. A press inside the menu keeps the focus (composer-help.tsx).
  const [inBox, setInBox] = useState(false);
  const [active, setActive] = useState(0);
  const [commandNote, setCommandNote] = useState<string | null>(null);
  const menuId = useId();
  const [images, setImages] = useState<DraftImage[]>(() =>
    readDraftImages(draftKey),
  );
  const [imageError, setImageError] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const [sending, setSending] = useState(false);
  const [height, setHeight] = useState(WORDS_MIN_PX);
  const words = useRef<HTMLTextAreaElement>(null);
  // Dictation (use-dictation.ts): its words go in where the cursor was when it
  // started, and Enter while listening sends once they are in.
  const textNow = useRef(text);
  textNow.current = text;
  const dictatedAt = useRef({ start: 0, end: 0 });
  // Set once the person types while dictating: the box is theirs again, and
  // words still on their way no longer replace what they wrote.
  const dictationLetGo = useRef(false);
  const [sendDictated, setSendDictated] = useState(false);
  const dictation = useDictation({
    enabled: !disabled,
    onStart: () => {
      const el = words.current;
      const end = textNow.current.length;
      dictatedAt.current = {
        start: el?.selectionStart ?? end,
        end: el?.selectionEnd ?? end,
      };
      dictationLetGo.current = false;
    },
    onWords: (said, send, live) => {
      if (dictationLetGo.current) return;
      const { start, end } = dictatedAt.current;
      const next = insertDictation(textNow.current, start, end, said);
      // The next words replace these: from where they started to where they end.
      dictatedAt.current = { start, end: next.caret };
      textNow.current = next.text;
      setText(next.text);
      setCaret(next.caret);
      const el = words.current;
      if (el && document.activeElement === el) {
        window.requestAnimationFrame(() =>
          el.setSelectionRange(next.caret, next.caret),
        );
      }
      if (send && !live) setSendDictated(true);
    },
    field: words,
  });
  const queueable = queue !== undefined;
  const stoppable = busy && onStop !== undefined;
  const filled = text.trim() !== "" || images.length > 0;
  const ready = filled && !disabled && !sending && (!busy || queueable);
  const takesImages = acceptImages && !disabled;
  const state: KeyState =
    busy && queueable && filled && !sending
      ? "queue"
      : stoppable
        ? "stop"
        : sending || busy
          ? "sending"
          : ready
            ? "ready"
            : "idle";

  // The words' own box takes its new height at once; the card around it
  // follows on a spring, so a new line opens instead of popping.
  useLayoutEffect(() => {
    const el = words.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.max(
      WORDS_MIN_PX,
      Math.min(el.scrollHeight, WORDS_MAX_PX),
    );
    el.style.height = `${next}px`;
    setHeight(next);
  }, [text]);

  useEffect(() => {
    if (focusOnOpen) words.current?.focus();
  }, [focusOnOpen]);

  // Unsent words stay with the chat, on this computer.
  useEffect(() => {
    writeDraft(draftKey, text);
  }, [draftKey, text]);
  // Empty the box and forget its kept draft at once: a send can swap the box
  // for a new one before the effect above runs, and the new box would read
  // the sent words back from the kept draft.
  const clearBox = (): void => {
    setText("");
    writeDraft(draftKey, "");
  };

  // `/` at the start, or an `@` word at the cursor, opens a menu.
  const query = help && !disabled ? menuQuery(text, caret) : null;
  const queryKey = query
    ? `${query.kind}:${query.kind === "mention" ? query.start : 0}:${query.query}`
    : null;
  const menuOpen = query !== null && inBox && closedAt !== queryKey;
  const commands = useAgentCommands(
    help?.vendor ?? null,
    help?.cwd ?? null,
    menuOpen && query?.kind === "slash",
  );
  const files = useFolderFiles(
    help?.cwd ?? null,
    menuOpen && query?.kind === "mention",
  );
  // `/recall <words>`: Harbor's memory, asked as an agent's prompt asks it.
  // Asked by `MemorySearchProbe`, mounted only while the search is open.
  const searching = menuOpen && query?.kind === "recall";
  const [searched, setFound] = useState<MemorySearch>(IDLE);
  const found = searching ? searched : IDLE;
  const items = useMemo((): MenuItem[] => {
    if (!menuOpen || !query || !help) return [];
    if (query.kind === "slash") return slashItems(help, commands, query.query);
    if (query.kind === "howto")
      return howToItems(help.howTos ?? [], query.query);
    if (query.kind === "recall") {
      return found.state === "ready" ? recallItems(found.hits) : [];
    }
    if (files?.state !== "ready") return [];
    return filterFiles(files.files, query.query).map((path) => ({
      key: `file:${path}`,
      label: path,
      hint: "",
      kind: "file" as const,
      insert: `@${path} `,
    }));
  }, [menuOpen, query, help, commands, files, found]);
  const menuEmpty =
    query?.kind === "slash"
      ? "No command by that name."
      : query?.kind === "howto"
        ? (help?.howTos?.length ?? 0) === 0
          ? "No how-tos reach this folder yet."
          : "No how-to by that name."
        : query?.kind === "recall"
          ? recallEmpty(found)
          : files?.state === "loading"
            ? "Reading the folder's files…"
            : files?.state === "none"
              ? files.why
              : "No file matches.";
  // A new word starts at the top of its list.
  useEffect(() => setActive(0), [queryKey]);
  const shownActive = Math.min(active, Math.max(0, items.length - 1));

  /** Put words in at the cursor's place, and the cursor after them. */
  const place = (next: string, at: number): void => {
    setText(next);
    setCaret(at);
    const el = words.current;
    if (!el) return;
    el.focus();
    window.requestAnimationFrame(() => el.setSelectionRange(at, at));
  };

  /**
   * A built-in Harbor does itself instead of sending: says what the chat
   * used, or opens the box's own model or effort picker.
   */
  const form = useRef<HTMLFormElement>(null);
  const runHere = (runs: Exclude<BuiltinRun, "agent">): void => {
    place("", 0);
    if (runs === "usage" || runs === "context") {
      setCommandNote(usageAnswer(runs, help?.usage));
      return;
    }
    if (openComposerPicker(runs, form.current)) return;
    setCommandNote(
      runs === "model"
        ? "Pick the model when the chat is open."
        : "This agent takes no effort level.",
    );
  };
  /** The built-in the words name that Harbor does itself, unless a command of the person's own has its name. */
  const hereRun = (words: string): Exclude<BuiltinRun, "agent"> | null => {
    if (!help) return null;
    const use = builtinUse(help.vendor, words);
    if (!use || use.command.runs === "agent") return null;
    const name = use.command.name;
    if (commands.some((command) => command.name.toLowerCase() === name)) {
      return null;
    }
    return use.command.runs;
  };

  const pick = (item: MenuItem): void => {
    setCommandNote(null);
    if (!query) return;
    const here = item.kind === "builtin" ? hereRun(item.label) : null;
    if (here) {
      runHere(here);
      return;
    }
    if (item.insert === null) {
      // /clear acts at once. The chat closes in the same render, before the box
      // saves its draft, so the draft is emptied here, or "/clear" came back.
      place("", 0);
      clearBox();
      help?.onClear?.();
      return;
    }
    if (query.kind === "howto") {
      // The ask replaces `/howto` and the words typed after it.
      place(item.insert, item.insert.length);
      return;
    }
    if (query.kind === "recall") {
      // The line naming it replaces `/recall` and the words searched for.
      const added = `${item.insert} `;
      place(added + text.slice(caret).replace(/^\s+/, ""), added.length);
      return;
    }
    if (query.kind === "slash") {
      const rest = text.slice(caret).replace(/^\S*/, "");
      const next = item.insert + rest.replace(/^\s+/, "");
      place(next, item.insert.length);
      return;
    }
    const before = text.slice(0, query.start);
    const after = text.slice(caret).replace(/^\s+/, "");
    place(before + item.insert + after, (before + item.insert).length);
  };

  // Words handed in replace what is in the box, with the cursor at their end.
  useEffect(() => {
    if (!draft || disabled) return;
    setText(draft.text);
    const el = words.current;
    if (!el) return;
    el.focus();
    // After React has put the words in.
    window.requestAnimationFrame(() =>
      el.setSelectionRange(el.value.length, el.value.length),
    );
  }, [draft, disabled]);

  // A line about a left-out image goes after a few seconds.
  useEffect(() => {
    if (!imageError) return;
    const timer = window.setTimeout(() => setImageError(null), 4000);
    return () => window.clearTimeout(timer);
  }, [imageError]);

  // The thumbnails still in the box are let go with it.
  const held = useRef(images);
  held.current = images;
  // In a chat's box they stay with the chat (drafts.ts), like its words; a box
  // with no chat lets them go with it.
  useEffect(() => {
    writeDraftImages(draftKey, images);
  }, [draftKey, images]);
  const keptFor = useRef(draftKey);
  keptFor.current = draftKey;
  useEffect(
    () => () => {
      if (keptFor.current === null) dropImages(held.current);
    },
    [],
  );

  const addFiles = (files: readonly File[]): void => {
    if (!takesImages || files.length === 0) return;
    const { images: taken, error } = takeImages(held.current.length, files);
    setImageError(error);
    if (taken.length > 0) setImages((have) => [...have, ...taken]);
  };
  const removeImage = (id: string): void => {
    const gone = images.find((image) => image.id === id);
    if (gone) dropImages([gone]);
    setImages((have) => have.filter((image) => image.id !== id));
    words.current?.focus();
  };

  // Files dropped anywhere on the page land in the box.
  const adding = useRef(addFiles);
  adding.current = addFiles;
  useEffect(() => {
    if (!takesImages) return;
    let depth = 0;
    const over = (event: DragEvent): void => {
      if (!dragHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const enter = (event: DragEvent): void => {
      if (!dragHasFiles(event.dataTransfer)) return;
      depth += 1;
      setDropping(true);
    };
    const leave = (event: DragEvent): void => {
      if (!dragHasFiles(event.dataTransfer)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropping(false);
    };
    const drop = (event: DragEvent): void => {
      depth = 0;
      setDropping(false);
      if (!dragHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      adding.current(filesOf(event.dataTransfer));
      words.current?.focus();
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [takesImages]);

  const submit = async (via: "send" | "steer" = "send"): Promise<void> => {
    if (!ready) return;
    // Sent: the words in the box are what goes. A recording still running
    // would write everything it heard back into the emptied box.
    if (dictation.active) {
      dictationLetGo.current = true;
      dictation.cancel();
    }
    // Harbor's own commands are done here; anything else goes to the agent.
    const command = help ? harborCommand(text) : null;
    setCommandNote(null);
    if (command?.kind === "clear" && help?.onClear) {
      place("", 0);
      clearBox();
      help.onClear();
      return;
    }
    if (command?.kind === "second" && help?.onSecond) {
      // Never sent to the chat's agent: the other agent answers beside its reply.
      const why = help.onSecond(command.text);
      if (why === null) place("", 0);
      else setCommandNote(why);
      return;
    }
    if (command?.kind === "recall" && help?.cwd) {
      // Never sent to the agent: the best match goes in the box, or a line says why not.
      const best =
        command.text !== "" && found.state === "ready"
          ? found.hits[0]
          : undefined;
      if (!best) {
        setCommandNote(
          command.text === ""
            ? "Write what to look for after /recall."
            : recallEmpty(found),
        );
        return;
      }
      const added = `${best.reference} `;
      place(added, added.length);
      return;
    }
    if (command?.kind === "howto" && help?.howTos !== undefined) {
      // Sent without a pick: the best match's ask goes in the box to read first.
      const ask =
        command.text === ""
          ? null
          : (howToItems(help.howTos, command.text)[0]?.insert ?? null);
      if (ask === null) {
        setCommandNote(
          command.text === ""
            ? "Pick a how-to after /howto, then send."
            : "No how-to by that name reaches this folder.",
        );
        return;
      }
      place(ask, ask.length);
      return;
    }
    if (command?.kind === "rule" && help?.onRule) {
      if (command.text === "") {
        setCommandNote("Write the rule after /rule, then send.");
        return;
      }
      setSending(true);
      try {
        if (await help.onRule(command.text)) clearBox();
      } finally {
        setSending(false);
      }
      return;
    }
    const here = command === null ? hereRun(text) : null;
    if (here) {
      runHere(here);
      return;
    }
    const words = command?.kind === "handoff" ? command.text : text.trim();
    // The app refuses a longer message: said here, with the words kept, before
    // "Send now" stops a running answer for a message that then never goes.
    if (words.length > SEND_LIMIT) {
      setCommandNote(
        `This message is ${words.length.toLocaleString("en-US")} characters, and one message takes at most ${SEND_LIMIT.toLocaleString("en-US")}. Shorten it or send it in parts.`,
      );
      return;
    }
    const sent = images;
    const go = via === "steer" && onSteer ? onSteer : onSubmit;
    // The box empties the moment you send, not once the agent has started
    // (a new chat can take seconds); a send that is refused gives the words
    // and images back, unless you have typed something new meanwhile.
    const typed = text;
    clearBox();
    // The images belong to the message now: the box lets go, not frees.
    setImages((have) => have.filter((image) => !sent.includes(image)));
    setSending(true);
    let taken = false;
    try {
      taken = sent.length > 0 ? await go(words, sent) : await go(words);
    } finally {
      setSending(false);
      if (!taken) {
        setText((now) => (now === "" ? typed : now));
        setImages((have) => [
          ...sent.filter((image) => !have.includes(image)),
          ...have,
        ]);
      }
    }
  };

  // Enter while dictating: the words are in the box now, so send them, with
  // this render's `submit`, which has them.
  const submitNow = useRef(submit);
  submitNow.current = submit;
  useEffect(() => {
    if (!sendDictated) return;
    setSendDictated(false);
    void submitNow.current();
  }, [sendDictated]);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-col">
        <AnimatePresence initial={false}>
          {queue && <QueueStack key="queue" queue={queue} agent={agent} />}
        </AnimatePresence>
        <form
          ref={form}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onPointerDown={(event) => {
            // Pressing the card's bare edge writes, it does not blur the words.
            if (event.target === event.currentTarget) {
              event.preventDefault();
              words.current?.focus();
            }
          }}
          className={cn(
            "group/box relative flex cursor-text flex-col rounded-[14px] border border-white/[0.045] bg-secondary",
            disabled && "opacity-80",
          )}
        >
          {/* Focus: a second, brighter edge fades in. No colour, no glow wash. */}
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute -inset-px rounded-[14px] border border-[#6a6a6a] opacity-0 transition-opacity duration-base ease-out group-focus-within/box:opacity-100",
              dropping && "opacity-100",
            )}
          />
          {searching && query?.kind === "recall" && (
            <MemorySearchProbe
              words={query.query}
              cwd={help?.cwd ?? null}
              vendor={help?.vendor ?? null}
              howTos={help?.howTos ?? NO_HOWTOS}
              onChange={setFound}
            />
          )}
          {menuOpen && query && (
            <ComposerMenu
              id={menuId}
              kind={query.kind}
              items={items}
              active={shownActive}
              empty={menuEmpty}
              onPick={pick}
              onHover={setActive}
            />
          )}
          <AnimatePresence initial={false}>
            {dropping && (
              <motion.div
                key="drop"
                aria-hidden
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={FADE}
                className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[14px] bg-secondary/90 text-xs font-medium text-text-secondary"
              >
                Drop images to attach them
              </motion.div>
            )}
          </AnimatePresence>
          {images.length > 0 && (
            <ImageTray images={images} onRemove={removeImage} />
          )}
          <motion.div
            initial={false}
            animate={{ height }}
            transition={calm ? { duration: 0 } : GROW}
            className="relative overflow-hidden"
          >
            <textarea
              ref={words}
              rows={2}
              dir="auto"
              value={text}
              disabled={disabled}
              aria-label={placeholder}
              data-reply-box=""
              aria-keyshortcuts="Enter Meta+Enter Control+Enter Escape ArrowUp Meta+S Control+S"
              role={help ? "combobox" : undefined}
              aria-expanded={help ? menuOpen && items.length > 0 : undefined}
              aria-controls={menuOpen && items.length > 0 ? menuId : undefined}
              aria-activedescendant={
                menuOpen && items.length > 0
                  ? `${menuId}-${shownActive}`
                  : undefined
              }
              aria-autocomplete={help ? "list" : undefined}
              onChange={(event) => {
                setText(event.target.value);
                setCaret(
                  event.target.selectionStart ?? event.target.value.length,
                );
                setCommandNote(null);
              }}
              onSelect={(event) =>
                setCaret(event.currentTarget.selectionStart ?? 0)
              }
              onFocus={() => setInBox(true)}
              onBlur={() => setInBox(false)}
              onPaste={(event) => {
                if (!takesImages) return;
                const files = filesOf(event.clipboardData);
                if (files.length === 0) return;
                event.preventDefault();
                addFiles(files);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                // While dictating, Enter finishes and sends; Esc is the hook's.
                // Any other key that writes stops it, keeping the words, and
                // then does what it does: the words are there to edit.
                if (dictation.active) {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    dictation.stop(true);
                    return;
                  }
                  const writes =
                    !event.metaKey &&
                    !event.ctrlKey &&
                    (event.key.length === 1 ||
                      event.key === "Backspace" ||
                      event.key === "Delete");
                  if (writes) {
                    dictationLetGo.current = true;
                    dictation.stop();
                  }
                  return;
                }
                if (menuOpen) {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setClosedAt(queryKey);
                    return;
                  }
                  if (items.length > 0) {
                    // Arrows wrap; PageUp and PageDown go a page. Home and
                    // End stay the box's, as the words are in it.
                    const to = /^(Home|End)$/.test(event.key)
                      ? null
                      : listMove(event.key, shownActive, items.length, {
                          wrap: true,
                        });
                    if (to !== null) {
                      event.preventDefault();
                      setActive(to);
                      return;
                    }
                    // Cmd+Enter sends even with the menu open, as the box says.
                    if (
                      (event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.metaKey &&
                        !event.ctrlKey) ||
                      event.key === "Tab"
                    ) {
                      const item = items[shownActive];
                      // A command typed out in full sends as it is.
                      const whole =
                        event.key === "Enter" &&
                        item?.insert !== null &&
                        item?.insert.trim() === text.trim();
                      if (item && !whole) {
                        event.preventDefault();
                        pick(item);
                        return;
                      }
                    }
                  }
                }
                if (event.key === "Escape" && stoppable) {
                  event.preventDefault();
                  onStop?.();
                  return;
                }
                // The chat scrolls from here: PageUp and PageDown a page, and
                // Cmd+Up and Cmd+Down to its top and foot while the words are
                // one line (in more, they move the cursor, as in any field).
                const scroll = chatScrollOf(event, text);
                if (scroll && scrollChat(scroll)) {
                  event.preventDefault();
                  return;
                }
                // Cmd+S puts the words aside (stash.tsx); the box's Stashed menu brings them back.
                if (
                  event.key.toLowerCase() === "s" &&
                  (event.metaKey || event.ctrlKey) &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  if (stashWords(text)) {
                    clearBox();
                    setCommandNote(
                      "Stashed. Bring it back from the stash button under the box.",
                    );
                  }
                  return;
                }
                // Not while an answer runs: the words it would bring back are
                // the ones being answered, and they read as sent twice.
                if (
                  event.key === "ArrowUp" &&
                  recall &&
                  !busy &&
                  text === "" &&
                  images.length === 0 &&
                  !event.shiftKey &&
                  !event.altKey &&
                  !event.metaKey &&
                  !event.ctrlKey
                ) {
                  event.preventDefault();
                  setText(recall);
                  const el = event.currentTarget;
                  window.requestAnimationFrame(() =>
                    el.setSelectionRange(el.value.length, el.value.length),
                  );
                  return;
                }
                if (
                  event.key === "Enter" &&
                  event.shiftKey &&
                  (event.metaKey || event.ctrlKey) &&
                  state === "queue" &&
                  onSteer
                ) {
                  event.preventDefault();
                  void submit("steer");
                  return;
                }
                // The same keys with nothing typed: the first message waiting goes now.
                const waiting = queue?.items[0];
                if (
                  event.key === "Enter" &&
                  event.shiftKey &&
                  (event.metaKey || event.ctrlKey) &&
                  !filled &&
                  waiting
                ) {
                  event.preventDefault();
                  queue?.sendNow(waiting.id);
                  return;
                }
                if (event.key !== "Enter" || event.shiftKey) return;
                event.preventDefault();
                void submit();
              }}
              className={cn(
                "quiet-scrollbar block w-full resize-none bg-transparent px-3.5 pb-1.5 pt-3 outline-none disabled:cursor-not-allowed",
                CHAT_TEXT,
              )}
            />
            {/* Drawn by hand, so a new agent's words crossfade in. */}
            <motion.div
              aria-hidden
              initial={false}
              animate={{ opacity: text === "" ? 1 : 0 }}
              transition={{ duration: text === "" ? 0.14 : 0 }}
              className="pointer-events-none absolute inset-x-3.5 top-3"
            >
              <AnimatePresence initial={false}>
                <motion.span
                  key={placeholder}
                  initial={calm ? { opacity: 0 } : { opacity: 0, x: 6 }}
                  animate={{
                    opacity: 1,
                    x: 0,
                    transition: calm ? FADE : SWAP,
                  }}
                  exit={{ opacity: 0, transition: { duration: 0.1 } }}
                  className={cn(
                    CHAT_TEXT,
                    "absolute inset-x-0 top-0 truncate text-text-tertiary",
                  )}
                >
                  {images.length > 0 && text === ""
                    ? "Add a message, or send the images as they are"
                    : placeholder}
                </motion.span>
              </AnimatePresence>
            </motion.div>
          </motion.div>
          <DictationLines dictation={dictation} />
          {commandNote && (
            <p role="alert" className="px-3.5 pb-1 text-xs text-text-secondary">
              {commandNote}
            </p>
          )}
          {(imageError || (imageNote && images.length > 0)) && (
            <p
              role={imageError ? "alert" : undefined}
              className={cn(
                "px-3.5 pb-1 text-xs",
                imageError ? "text-destructive" : "text-text-tertiary",
              )}
            >
              {imageError ?? imageNote}
            </p>
          )}
          {/* Same inset under the row as over the words (pt-3). */}
          <div className="flex min-w-0 items-center gap-1 pb-3 pl-2 pr-3 pt-0.5">
            <ComposerToolbar
              items={[
                ...(acceptImages
                  ? [
                      {
                        key: "attach",
                        priority: 110,
                        pinned: true,
                        node: (
                          <AttachButton
                            count={images.length}
                            disabled={disabled}
                            onFiles={addFiles}
                            className={cn(
                              COMPOSER_CONTROL,
                              "h-7 min-w-7 justify-center rounded-full bg-text-primary/[0.06] hover:bg-text-primary/[0.035]",
                            )}
                          />
                        ),
                      },
                    ]
                  : []),
                {
                  key: "stash",
                  priority: 10,
                  node: (
                    <StashButton
                      disabled={disabled}
                      className={COMPOSER_CONTROL}
                      onRestore={(stashed) => {
                        setText((box) => restoredText(box, stashed));
                        setCommandNote(null);
                        window.requestAnimationFrame(() => {
                          const el = words.current;
                          if (!el) return;
                          el.focus();
                          el.setSelectionRange(
                            el.value.length,
                            el.value.length,
                          );
                        });
                      }}
                    />
                  ),
                },
                ...(controls ?? []),
              ]}
            />
            {meter}
            {state === "queue" && onSteer && (
              <button
                type="button"
                onClick={() => void submit("steer")}
                title={
                  steersLive && images.length === 0
                    ? `Send this to ${agent} now, while it works: it reads it after its current step, without stopping (Cmd+Shift+Enter)`
                    : `Stop ${agent}'s answer and send this now as the next turn (Cmd+Shift+Enter)`
                }
                className={cn(
                  "h-7 flex-none rounded-lg px-2 text-xs text-text-secondary transition-colors duration-press hover:bg-highlight hover:text-text-primary",
                  KM_FOCUS,
                )}
              >
                {steersLive && images.length === 0
                  ? "Send now"
                  : "Send now and steer"}
              </button>
            )}
            <DictationButton dictation={dictation} />
            <SendKey state={state} label={label} onStop={onStop} />
          </div>
        </form>
      </div>
      {hint && (
        // empty:hidden: a hint that has nothing to say draws no row.
        <p className="px-3.5 text-xs text-text-tertiary empty:hidden">{hint}</p>
      )}
    </div>
  );
}
