/**
 * The Threads page's regions, for the keyboard: F6 and Shift+F6 move between
 * the thread list, the chat, the box, the terminal and the side panel
 * (VS Code's F6), and
 * the chat scrolls from the box (PageUp, PageDown, Cmd+Up, Cmd+Down) without
 * the cursor leaving it.
 *
 * Each region is found by what it already draws, so no column has to know
 * about the others. A region that is not on screen (the side panel hidden,
 * the box on the New chat page) is skipped.
 */
import { CHAT_SCROLL_INTENT } from "./follow";

export type PageRegion = "list" | "chat" | "box" | "terminal" | "side";

/** The regions in the order F6 visits them, left to right. */
export const REGION_ORDER: readonly PageRegion[] = [
  "list",
  "chat",
  "box",
  "terminal",
  "side",
];

interface RegionParts {
  /** The element the region holds focus in. */
  root: () => Element | null;
  /** Where focus lands when F6 brings you in. */
  target: () => HTMLElement | null;
}

const REGIONS: Record<PageRegion, RegionParts> = {
  list: {
    root: () => document.querySelector('section[aria-label="Threads"]'),
    target: () =>
      document.querySelector<HTMLElement>(
        '[data-thread-list] [tabindex="0"]',
      ) ??
      document.querySelector<HTMLElement>('input[aria-label="Search threads"]'),
  },
  chat: {
    root: () => document.querySelector("[data-find-scroller]"),
    target: () => document.querySelector<HTMLElement>("[data-find-scroller]"),
  },
  box: {
    root: () =>
      document.querySelector("textarea[data-reply-box]")?.closest("form") ??
      null,
    target: () =>
      document.querySelector<HTMLElement>(
        "textarea[data-reply-box]:not(:disabled)",
      ),
  },
  terminal: {
    root: () => document.querySelector("[data-terminal-thread]"),
    target: () =>
      document.querySelector<HTMLElement>(
        "[data-terminal-thread] .xterm-helper-textarea",
      ),
  },
  side: {
    root: () => document.querySelector("[data-side-panel]"),
    target: () =>
      document.querySelector<HTMLElement>(
        '[data-side-panel] [role="tab"][aria-selected="true"]',
      ),
  },
};

/** Is the element drawn: in the page, with a size, not hidden. */
function shown(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  const box = el.getBoundingClientRect();
  return box.width > 0 && box.height > 0;
}

/** The region focus is in now, or null (the header, the app's sidebar). */
export function regionOf(el: Element | null): PageRegion | null {
  if (!el) return null;
  return (
    REGION_ORDER.find((region) => REGIONS[region].root()?.contains(el)) ?? null
  );
}

/**
 * Moves focus to the next region (`by` 1) or the previous one (-1), skipping
 * any not on screen. From outside every region, forward starts at the list
 * and back at the side panel. Returns false when no region is drawn.
 */
export function focusRegion(by: 1 | -1): boolean {
  const here = regionOf(document.activeElement);
  const count = REGION_ORDER.length;
  const start =
    here === null ? (by === 1 ? -1 : count) : REGION_ORDER.indexOf(here);
  for (let step = 1; step <= count; step += 1) {
    const region = REGION_ORDER[(start + by * step + count * 2) % count];
    if (!region || region === here) continue;
    const target = REGIONS[region].target();
    if (!target || !shown(target)) continue;
    target.focus({ preventScroll: region !== "list" });
    // Marks a region reached by F6, so its outline shows only then: a click
    // into the chat focuses the same element and must not draw a frame.
    target.setAttribute("data-region-focus", "");
    target.addEventListener(
      "blur",
      () => target.removeAttribute("data-region-focus"),
      { once: true },
    );
    return true;
  }
  return false;
}

/** How the chat is moved from the box. */
export type ChatScroll = "page-up" | "page-down" | "top" | "foot";

/** One page is most of the chat's height, so a line stays in view across the jump. */
const PAGE_SHARE = 0.85;

/**
 * Scrolls the open chat without moving the cursor. Tells the chat it was the
 * person (follow.ts), so a page up unpins it from the foot instead of being
 * pulled back down by the next streamed word. False when no chat is open.
 */
export function scrollChat(how: ChatScroll): boolean {
  const el = document.querySelector<HTMLElement>("[data-find-scroller]");
  if (!el) return false;
  el.dispatchEvent(new Event(CHAT_SCROLL_INTENT));
  const page = Math.round(el.clientHeight * PAGE_SHARE);
  if (how === "top") el.scrollTop = 0;
  else if (how === "foot") el.scrollTop = el.scrollHeight;
  else el.scrollTop += how === "page-down" ? page : -page;
  return true;
}

/** The parts of a key press `chatScrollOf` reads. */
export interface ScrollPress {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * What a key pressed in the box does to the chat, or null when it is the
 * box's own: PageUp and PageDown page the chat (a box this short has no page
 * to move); Cmd+Up and Cmd+Down go to the chat's top and foot while the
 * words are one line, as in more lines they move the cursor.
 */
export function chatScrollOf(
  press: ScrollPress,
  words: string,
): ChatScroll | null {
  if (press.altKey || press.shiftKey) return null;
  const command = press.metaKey || press.ctrlKey;
  if (!command && press.key === "PageUp") return "page-up";
  if (!command && press.key === "PageDown") return "page-down";
  if (!command || words.includes("\n")) return null;
  if (press.key === "ArrowUp") return "top";
  if (press.key === "ArrowDown") return "foot";
  return null;
}
