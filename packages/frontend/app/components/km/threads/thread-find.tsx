/**
 * Find in thread: Cmd+F in an open chat opens a small bar over its top right
 * corner. Every match in the chat is washed in teal and the one you are on is
 * filled; Enter goes to the next, Shift+Enter to the one before, Esc closes it
 * and puts the highlights away. "3 of 12" says where you are.
 *
 * Matches are drawn with the CSS highlight API, so the chat's text is never
 * split or rewrapped (React keeps owning it). A chat that grows while the bar
 * is open, a streaming answer, is searched again as it changes. A match that
 * spans two pieces of text (a word half in bold) is not found.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { ChevronDown, ChevronUp, X } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { isOverlayOpen, isTypingTarget } from "@/lib/keyboard";
import { cn } from "@/lib/utils";

import "./thread-find.css";

/** Asks the open chat to show its find bar (Cmd+F, from use-thread-keys.ts). */
export const FIND_EVENT = "harbor:threads:find";

/** The highlight names thread-find.css draws. */
const ALL = "harbor-find";
const CURRENT = "harbor-find-current";

/** Elements whose text is never searched: the bar itself, and anything marked out. */
const SKIP = "[data-find-skip], script, style";

/** Every place `query` appears in the text under `root`, in reading order, case ignored. */
export function findMatches(root: Node, query: string): Range[] {
  const needle = query.toLowerCase();
  if (needle.trim() === "") return [];
  const owner = root.ownerDocument ?? document;
  const walker = owner.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(SKIP)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const found: Range[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").toLowerCase();
    let at = text.indexOf(needle);
    while (at !== -1) {
      const range = owner.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      found.push(range);
      at = text.indexOf(needle, at + needle.length);
    }
  }
  return found;
}

/** "3 of 12", "No matches", or nothing before you type. */
export function findCount(query: string, total: number, at: number): string {
  if (query.trim() === "") return "";
  if (total === 0) return "No matches";
  return `${(at + 1).toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`;
}

/** The next place after a step, going round at either end. */
export function stepIndex(at: number, total: number, step: 1 | -1): number {
  if (total === 0) return 0;
  return (at + step + total) % total;
}

/** The highlight registry, where this app has one (Chromium does; jsdom does not). */
function highlights(): HighlightRegistry | null {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return null;
  if (typeof Highlight === "undefined") return null;
  return CSS.highlights;
}

function paint(matches: readonly Range[], at: number): void {
  const registry = highlights();
  if (!registry) return;
  registry.set(ALL, new Highlight(...matches));
  const current = matches[at];
  if (current) registry.set(CURRENT, new Highlight(current));
  else registry.delete(CURRENT);
}

function clearPaint(): void {
  const registry = highlights();
  registry?.delete(ALL);
  registry?.delete(CURRENT);
}

/** Brings a match to the middle of the chat, unless it is already in view. */
function reveal(range: Range | undefined): void {
  const element = range?.startContainer.parentElement;
  if (!range || !element) return;
  const scroller = element.closest<HTMLElement>("[data-find-scroller]");
  // Where layout is known (not in a test page), a match in view stays put.
  if (scroller && typeof range.getBoundingClientRect === "function") {
    const box = range.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    if (box.top >= view.top + 24 && box.bottom <= view.bottom - 24) return;
  }
  element.scrollIntoView({ block: "center" });
}

/**
 * The find bar for one chat. `rootRef` is the chat's text; the bar listens
 * for FIND_EVENT and opens itself, so the page only has to say "find".
 */
export function ThreadFind({
  rootRef,
}: {
  rootRef: React.RefObject<HTMLElement | null>;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<readonly Range[]>([]);
  const [at, setAt] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  // Where the cursor was when the bar opened; Esc puts it back there.
  const opener = useRef<HTMLElement | null>(null);

  // Cmd+F opens the bar, or selects its words again when it is open.
  useEffect(() => {
    const onFind = (): void => {
      const from = document.activeElement;
      if (from instanceof HTMLElement && from !== field.current) {
        opener.current = from;
      }
      setOpen(true);
      requestAnimationFrame(() => {
        field.current?.focus();
        field.current?.select();
      });
    };
    window.addEventListener(FIND_EVENT, onFind);
    return () => window.removeEventListener(FIND_EVENT, onFind);
  }, []);

  // Search on each change of the words, and again as the chat changes.
  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    if (!root) return;
    const search = (fresh: boolean): void => {
      const found = findMatches(root, query);
      setMatches(found);
      setAt((now) => (now < found.length ? now : 0));
      // New words go to their first match; a growing chat stays where it is.
      if (fresh) reveal(found[0]);
    };
    search(true);
    let frame: number | null = null;
    const observer = new MutationObserver(() => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        search(false);
      });
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [open, query, rootRef]);

  useEffect(() => {
    if (!open) {
      clearPaint();
      return;
    }
    paint(matches, at);
  }, [open, matches, at]);

  // Leaving the chat puts its highlights away.
  useEffect(() => clearPaint, []);

  const go = useCallback(
    (step: 1 | -1) => {
      if (matches.length === 0) return;
      const next = stepIndex(at, matches.length, step);
      setAt(next);
      reveal(matches[next]);
    },
    [at, matches],
  );

  const close = useCallback((): void => {
    setOpen(false);
    setQuery("");
    setMatches([]);
    setAt(0);
    const back = opener.current;
    opener.current = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  }, []);

  // Esc closes the bar even after the cursor left it (a click in the chat,
  // F6): before, it stayed open and Esc did nothing. A field or a menu with
  // the cursor keeps its own Esc.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isTypingTarget(event) || isOverlayOpen()) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  if (!open) return null;
  const count = findCount(query, matches.length, at);
  return (
    <div
      role="search"
      aria-label="Find in this chat"
      data-find-skip
      className="absolute right-4 top-2 z-20 flex h-8 items-center gap-1 rounded-lg border border-[hsl(var(--edge))] bg-card pl-2.5 pr-1"
    >
      <input
        ref={field}
        type="text"
        aria-label="Find in this chat"
        placeholder="Find in chat"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setAt(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            go(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
        className="h-full w-44 min-w-0 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary"
      />
      <span
        aria-live="polite"
        className="min-w-[4.5rem] flex-none text-right text-xs tabular-nums text-text-tertiary"
      >
        {count}
      </span>
      <FindButton
        label="Previous match (Shift+Enter)"
        onClick={() => go(-1)}
        disabled={matches.length === 0}
      >
        <ChevronUp />
      </FindButton>
      <FindButton
        label="Next match (Enter)"
        onClick={() => go(1)}
        disabled={matches.length === 0}
      >
        <ChevronDown />
      </FindButton>
      <FindButton label="Close (Esc)" onClick={close}>
        <X />
      </FindButton>
    </div>
  );
}

function FindButton({
  label,
  onClick,
  disabled = false,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
        KM_FOCUS,
      )}
    >
      {children}
    </Button>
  );
}
