/**
 * The chats picked in the list for one action on all of them, as in Finder:
 * Cmd+click adds or takes out one, Shift+click takes the rows between the last
 * one clicked and this one. Rows in every section (Needs you, the days, Done)
 * share it, so it lives here rather than in one section's state.
 */
import { useSyncExternalStore } from "react";

let picked: ReadonlySet<string> = new Set();
/** The row a Shift+click counts from: the last one clicked. */
let anchor: string | null = null;
const listeners = new Set<() => void>();

function set(next: ReadonlySet<string>): void {
  picked = next;
  for (const listener of listeners) listener();
}

function watch(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The picked chats; a new set each time it changes. */
export function useSelection(): ReadonlySet<string> {
  return useSyncExternalStore(
    watch,
    () => picked,
    () => picked,
  );
}

/** Whether this one row is picked: a row draws again only when its own state changes. */
export function useSelected(id: string): boolean {
  return useSyncExternalStore(
    watch,
    () => picked.has(id),
    () => false,
  );
}

/** The row opened with a plain click: the next Shift+click counts from it. */
export function noteAnchor(id: string): void {
  anchor = id;
}

/** Cmd+click: in if it was out, out if it was in. */
export function toggleSelected(id: string, openId: string | null): void {
  const next = new Set(picked);
  // The first Cmd+click takes the open chat along, as Finder keeps the row
  // that was selected: you picked it first by opening it.
  if (next.size === 0 && openId !== null && openId !== id) next.add(openId);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  anchor = id;
  set(next);
}

/**
 * Shift+click: every row from the anchor to this one, in the order the list
 * shows them (`order`), added to what is picked.
 */
export function selectRange(
  id: string,
  order: readonly string[],
  openId: string | null,
): void {
  const from = order.indexOf(anchor ?? openId ?? id);
  const to = order.indexOf(id);
  if (from === -1 || to === -1) {
    toggleSelected(id, openId);
    return;
  }
  const next = new Set(picked);
  const [start, end] = from <= to ? [from, to] : [to, from];
  for (const rowId of order.slice(start, end + 1)) next.add(rowId);
  set(next);
}

/** Nothing picked. */
export function clearSelection(): void {
  if (picked.size === 0) return;
  set(new Set());
}

/** For tests: nothing picked and no anchor. */
export function resetSelection(): void {
  anchor = null;
  set(new Set());
}
