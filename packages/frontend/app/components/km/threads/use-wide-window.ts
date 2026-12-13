import { useSyncExternalStore } from "react";

/** Wide enough for the memory card to sit beside the chat. */
export const WIDE_QUERY = "(min-width: 1380px)";

function query(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return null;
  return window.matchMedia(WIDE_QUERY);
}

function subscribe(onChange: () => void): () => void {
  const list = query();
  if (!list) return () => undefined;
  list.addEventListener("change", onChange);
  return () => list.removeEventListener("change", onChange);
}

/** True while the window is wide enough for three columns. */
export function useWideWindow(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? true,
    () => true,
  );
}
