import { useRef } from "react";

/**
 * The anchor half of shift-click range selection.
 *
 * A list that supports "click row 3, shift-click row 7, get 3 through 7" needs
 * exactly one piece of state the selection itself does not carry: which row the
 * range is measured FROM. That is the anchor, and it lives here so the two
 * surfaces that offer the gesture (`/review` and `/knowledge`) cannot drift on
 * what it means.
 *
 * The hook owns the anchor, never the selection. Both pages already hold
 * a `Set` of keys with their own pruning, their own `Select all` and their own
 * bulk bar reading off it; handing that to a hook would mean two owners for one
 * set. So `extendTo` returns the keys a shift-click COVERS and the caller
 * unions them in, which also keeps the two `Set<string>` vs `ReadonlySet<string>`
 * shapes out of the hook's signature.
 *
 * `orderedKeys` must be the RENDERED, SELECTABLE rows in display order.
 *   • Rendered, because a range you cannot see is a range you did not mean:
 *     `/knowledge` is server-paged, so an anchor left on page 1 is simply gone
 *     when you shift-click on page 2, and the gesture degrades to selecting the
 *     one row you clicked.
 *   • Selectable, because a row that refuses a checkbox must also refuse to be
 *     swept up by a range. Filtering them out of the list here is what makes
 *     the range skip them instead of needing a second predicate.
 */
export interface RangeSelect {
  /**
   * Re-anchor here. Every selection gesture that is not a shift-click calls
   * this: the checkbox, and `/review`'s `x` key. A plain row click does not,
   * because on both pages that opens or expands the row rather than selecting
   * it, and an anchor is a memory of the last thing you SELECTED.
   */
  anchorAt: (key: string) => void;
  /**
   * The keys a shift-click on `key` covers, anchor and target inclusive.
   *
   * Falls back to `[key]` alone when there is no anchor or the anchor has left
   * the rendered list, and re-anchors on it so the next shift-click has a range
   * to draw. Otherwise the anchor stays put, which is what lets a second
   * shift-click redraw the range from the same origin rather than chaining off
   * wherever you last landed.
   */
  extendTo: (key: string) => readonly string[];
  /** Forget the anchor. A cleared selection has nothing left to extend from. */
  clearAnchor: () => void;
}

export function useRangeSelect(orderedKeys: readonly string[]): RangeSelect {
  const anchorRef = useRef<string | null>(null);
  // Through a ref, not a closure: the returned callbacks are handed to rows
  // that may hold them across a render, and a range drawn over last render's
  // row order would select rows that have since moved or left.
  const keysRef = useRef(orderedKeys);
  keysRef.current = orderedKeys;

  return {
    anchorAt: (key) => {
      anchorRef.current = key;
    },
    extendTo: (key) => {
      const keys = keysRef.current;
      const from =
        anchorRef.current === null ? -1 : keys.indexOf(anchorRef.current);
      const to = keys.indexOf(key);
      if (from === -1 || to === -1) {
        anchorRef.current = key;
        return [key];
      }
      return keys.slice(Math.min(from, to), Math.max(from, to) + 1);
    },
    clearAnchor: () => {
      anchorRef.current = null;
    },
  };
}
