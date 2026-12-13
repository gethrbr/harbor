/**
 * The Threads page's keys, beyond j and k (which walk the list, in threads.tsx):
 *
 * - Cmd/Ctrl+N starts a new chat, from anywhere on the page.
 * - Cmd/Ctrl+Shift+] and [ open the next and previous thread, even while you
 *   type in the box, so you can move between chats without the mouse.
 * - R puts the cursor in the box under the chat, / in the search.
 * - P pins or unpins the open thread, E archives it (with Undo), N renames it
 *   (not F2: on a Mac keyboard F2 is brightness unless fn is held).
 * - Cmd/Ctrl+F finds words in the open chat (thread-find.tsx).
 * - Cmd/Ctrl+1 to 9 open the first to ninth thread as the list shows them,
 *   pinned first.
 * - Cmd/Ctrl+L puts the cursor in the box from anywhere, even another field
 *   (Cursor's and VS Code's chat key).
 * - Cmd/Ctrl+/ opens the model picker, Cmd/Ctrl+. what the agent may do, and
 *   Cmd/Ctrl+Shift+. the effort, as Cursor does.
 * - Cmd/Ctrl+Alt+B shows or hides the side panel (VS Code's secondary bar);
 *   Ctrl+Tab and Ctrl+Shift+Tab switch its tab.
 * - F6 and Shift+F6 move between the list, the chat, the box and the side
 *   panel (page-regions.ts).
 *
 * Single keys stay quiet while you type in a field or a menu or dialog is
 * open, and any key the app already took (the G prefix) is left alone.
 */
import { useEffect, useRef } from "react";

import { isOverlayOpen } from "@/lib/keyboard";

export type ThreadKeyAction =
  | "new"
  | "next"
  | "previous"
  | "reply"
  | "search"
  | "pin"
  | "archive"
  | "rename"
  | "find"
  | "box"
  | "model"
  | "mode"
  | "effort"
  | "side"
  | "side-next"
  | "side-previous"
  | "region-next"
  | "region-previous"
  | `open-${ThreadSlot}`;

/** The list places Cmd+1 to Cmd+9 open. */
export type ThreadSlot = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/** The list place an `open-N` action asks for (1 is the top), or null. */
export function slotOf(action: ThreadKeyAction): ThreadSlot | null {
  const match = /^open-([1-9])$/.exec(action);
  return match ? (Number(match[1]) as ThreadSlot) : null;
}

/** The parts of a key press the page reads. */
export interface KeyPress {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** What a key press asks of the page, or null. `typing`: it landed in a field. */
export function threadKeyAction(
  press: KeyPress,
  typing: boolean,
): ThreadKeyAction | null {
  const command = press.metaKey || press.ctrlKey;
  // Keys that work while you type, as they move between places.
  if (press.key === "F6" && !command && !press.altKey) {
    return press.shiftKey ? "region-previous" : "region-next";
  }
  if (press.key === "Tab" && press.ctrlKey && !press.metaKey && !press.altKey) {
    return press.shiftKey ? "side-previous" : "side-next";
  }
  if (command && press.altKey && !press.shiftKey && press.code === "KeyB") {
    return "side";
  }
  if (command && !press.altKey) {
    if (!press.shiftKey && press.key.toLowerCase() === "n") return "new";
    if (press.shiftKey && press.code === "BracketRight") return "next";
    if (press.shiftKey && press.code === "BracketLeft") return "previous";
    if (press.code === "Period") return press.shiftKey ? "effort" : "mode";
    if (press.shiftKey) return null;
    if (press.key.toLowerCase() === "l") return "box";
    if (press.code === "Slash") return "model";
    if (press.key.toLowerCase() === "f") return "find";
    const digit = /^Digit([1-9])$/.exec(press.code)?.[1];
    if (digit) return `open-${Number(digit) as ThreadSlot}`;
    return null;
  }
  if (typing || command || press.altKey) return null;
  if (press.shiftKey) return null;
  switch (press.key) {
    case "r":
      return "reply";
    case "/":
      return "search";
    case "p":
      return "pin";
    case "e":
      return "archive";
    case "n":
      return "rename";
    default:
      return null;
  }
}

/** Actions that move focus or open a picker, held back while an overlay is open. */
const MOVES_FOCUS: ReadonlySet<ThreadKeyAction> = new Set<ThreadKeyAction>([
  "box",
  "model",
  "mode",
  "effort",
  "side-next",
  "side-previous",
  "region-next",
  "region-previous",
]);

/** True while a key press belongs to a field, not to the page. */
function inField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  );
}

/** Puts the cursor in the box under the open chat; false when there is none. */
export function focusReplyBox(): boolean {
  const box = document.querySelector<HTMLTextAreaElement>(
    "textarea[data-reply-box]:not(:disabled)",
  );
  if (!box) return false;
  box.focus();
  const end = box.value.length;
  box.setSelectionRange(end, end);
  return true;
}

/** Puts the cursor in the thread search. */
export function focusThreadSearch(): boolean {
  const search = document.querySelector<HTMLInputElement>(
    'input[aria-label="Search threads"]',
  );
  if (!search) return false;
  search.focus();
  search.select();
  return true;
}

/**
 * Listens for the page's keys while it is mounted. `run` answers whether it
 * did something; only then is the key kept from the rest of the app.
 */
export function useThreadKeys(run: (action: ThreadKeyAction) => boolean): void {
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  }, [run]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      const action = threadKeyAction(event, inField(event.target));
      if (action === null) return;
      const single = !(event.metaKey || event.ctrlKey);
      // A key that moves focus would put it behind an open menu or dialog.
      if ((single || MOVES_FOCUS.has(action)) && isOverlayOpen()) return;
      if (latest.current(action)) event.preventDefault();
    };
    // The terminal eats every key it can send to the shell (F6 among them)
    // before the page hears it, so the way out of it is heard first.
    const onShellKey = (event: KeyboardEvent): void => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest("[data-terminal-thread]")) return;
      const action = threadKeyAction(event, true);
      if (action !== "region-next" && action !== "region-previous") return;
      if (isOverlayOpen() || !latest.current(action)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keydown", onShellKey, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keydown", onShellKey, true);
    };
  }, []);
}
