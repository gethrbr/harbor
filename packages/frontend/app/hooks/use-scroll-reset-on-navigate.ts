/**
 * Send a scroll container to the top when the route changes, and back to where
 * the reader left it on Back or Forward.
 *
 * `<ScrollRestoration />` cannot do this: the page scrolls inside a layout div
 * that survives navigation. A new entry goes to the top; a `POP` goes to the
 * offset saved for that entry (`location.key`, in `sessionStorage`).
 *
 * Keyed on `pathname` only: search params open drawers and tabs in place. A
 * layout effect, so nothing paints at the stale offset.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useLocation, useNavigationType } from "react-router";

// `ssr: true` (`react-router.config.ts`), and `useLayoutEffect` warns on the
// server. Same shim as `stores/breadcrumb.ts`.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const STORAGE_KEY = "harbor:scroll-positions";
/** History entries remembered; the oldest go first. */
const MAX_ENTRIES = 50;
/** How long a restore keeps waiting for a page to grow tall enough. */
const RESTORE_WINDOW_MS = 1000;

/** `location.key` → `scrollTop`, oldest first. */
type Positions = Map<string, number>;

/**
 * One store for the whole document, read once, so two instances write into
 * one map instead of over each other.
 */
let store: Positions | null = null;

/**
 * The entry the document opened on, until the first navigation moves off it;
 * `null` from then on. React Router reports the page load as a `POP`, but it
 * is not Back: a fresh tab's first entry is always keyed `"default"`, so a
 * stale offset under that key would open the landing halfway down.
 */
let openingEntry: string | null | undefined;

function isOpeningEntry(key: string): boolean {
  if (openingEntry === undefined) openingEntry = key;
  else if (openingEntry !== key) openingEntry = null;
  return openingEntry === key;
}

function isEntry(value: unknown): value is [string, number] {
  return (
    Array.isArray(value) &&
    typeof value[0] === "string" &&
    typeof value[1] === "number"
  );
}

function positions(): Positions {
  if (store) return store;
  store = new Map();
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) store = new Map(parsed.filter(isEntry));
  } catch {
    // An unreadable store costs Back its place, never the page.
  }
  return store;
}

function persist(): void {
  try {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      // Pairs, not an object: a key that happened to be all digits would be
      // reordered by `JSON.parse`, and the order is what the cap trims by.
      JSON.stringify([...positions()]),
    );
  } catch {
    // Private-mode quota errors are not worth a broken page.
  }
}

function remember(key: string, top: number): void {
  const saved = positions();
  // Delete first, so the entry moves to the end and the cap drops the
  // longest-unvisited one.
  saved.delete(key);
  saved.set(key, top);
  for (const oldest of saved.keys()) {
    if (saved.size <= MAX_ENTRIES) break;
    saved.delete(oldest);
  }
}

/** What says the reader has taken the scroll over: wheel, touch, a scrollbar drag. */
const READER_INPUT = ["wheel", "touchstart", "pointerdown"] as const;

/**
 * Scroll `box` to `top`, and keep scrolling it there while the page grows into
 * it: a page whose data arrives after it mounts is too short at first, and the
 * browser clamps the offset. It stops once the offset fits, after
 * `RESTORE_WINDOW_MS`, or as soon as the reader scrolls, clicks or types,
 * whichever comes first: their own move always wins.
 *
 * The content is watched rather than the box, which never changes size: every
 * child is observed, including one that replaces a loading state later.
 *
 * Returns the stop, for a navigation that leaves before it has finished.
 */
function restoreTo(box: HTMLElement, top: number): () => void {
  const scroll = () => box.scrollTo({ top, left: 0, behavior: "instant" });
  const fits = () => box.scrollHeight - box.clientHeight >= top;

  scroll();
  if (fits() || typeof ResizeObserver === "undefined") return () => {};

  const resize = new ResizeObserver(() => retry());
  const children = new MutationObserver(() => {
    observeChildren();
    retry();
  });
  const timer = window.setTimeout(() => stop(), RESTORE_WINDOW_MS);
  const stop = () => {
    resize.disconnect();
    children.disconnect();
    window.clearTimeout(timer);
    for (const type of READER_INPUT) box.removeEventListener(type, stop);
    window.removeEventListener("keydown", stop);
  };
  const retry = () => {
    scroll();
    if (fits()) stop();
  };
  const observeChildren = () => {
    for (const child of Array.from(box.children)) resize.observe(child);
  };

  observeChildren();
  children.observe(box, { childList: true });
  for (const type of READER_INPUT) {
    box.addEventListener(type, stop, { passive: true });
  }
  window.addEventListener("keydown", stop);
  return stop;
}

interface ShownEntry {
  key: string;
  pathname: string;
}

export function useScrollResetOnNavigate(): (node: HTMLElement | null) => void {
  const { pathname, key } = useLocation();
  const navigationType = useNavigationType();
  // The node goes through `useState` rather than a `useRef`, matching
  // `use-scroll-edge.ts`: it makes the effect re-run when the element attaches
  // instead of reading a ref that may still be null on the first pass.
  const [container, setContainer] = useState<HTMLElement | null>(null);
  // The history entry on screen: what a scroll is saved against, and what the
  // next navigation leaves.
  const shown = useRef<ShownEntry | null>(null);
  // In a ref, not the effect's cleanup: a page that rewrites its own query
  // string on arrival (the Knowledge drawer clears `?edit=`) re-runs the
  // effect, and must not cut the restore short.
  const stopRestore = useRef<() => void>(() => {});

  useEffect(() => {
    if (!container) return;
    const save = () => {
      if (shown.current) remember(shown.current.key, container.scrollTop);
    };
    container.addEventListener("scroll", save, { passive: true });
    // A reload or a closed tab, so the entry on screen survives it too.
    window.addEventListener("pagehide", persist);
    return () => {
      container.removeEventListener("scroll", save);
      window.removeEventListener("pagehide", persist);
      stopRestore.current();
      persist();
    };
  }, [container]);

  useIsomorphicLayoutEffect(() => {
    if (!container) return;
    const opening = isOpeningEntry(key);
    const left = shown.current;
    shown.current = { key, pathname };
    if (left?.key === key) return;
    if (left) persist();

    // The page load, or a query string moving: the reader stays where they
    // are, and that is where this entry starts. A box that mounts WITH a
    // navigation (the shell, on Back from a page outside it) is neither, and
    // takes the rules below.
    if (left ? left.pathname === pathname : opening) {
      remember(key, container.scrollTop);
      return;
    }

    stopRestore.current();
    stopRestore.current = () => {};
    const saved = navigationType === "POP" ? positions().get(key) : undefined;
    if (saved !== undefined) {
      stopRestore.current = restoreTo(container, saved);
      return;
    }
    container.scrollTo({ top: 0, left: 0, behavior: "instant" });
    remember(key, 0);
  }, [container, key, navigationType, pathname]);

  return setContainer;
}
