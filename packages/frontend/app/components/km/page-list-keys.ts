import { useEffect } from "react";

import { pageListStep } from "@/components/km/threads/list-keys";
import { isOverlayOpen, isPlainKeyContext } from "@/lib/keyboard";

/**
 * J, K and the arrows for the Memory lists that are not Learnings (Skills,
 * Tools, Changes, Blocked commands, Handoffs), on the same rule as Threads
 * (`pageListStep`): J and K from anywhere, the arrows when focus is on the
 * page or on a row.
 *
 * A page marks each row's focus target with `data-list-row`, and the open row
 * with `aria-current="true"`. The rows are read from the page in order, so a
 * folded group or a filter needs no list of ids kept in step.
 */

/** The attribute a row's focus target carries. */
export const LIST_ROW_ATTR = "data-list-row";

/**
 * A row with no pane to open (Tools, Changes) takes focus for J and K; it
 * shows it with the open look, not a ring.
 */
export const LIST_ROW_FOCUS = "outline-none focus-visible:bg-accent";

/** The rows in page order, leaving out any inside a folded group. */
function shownRows(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(`[${LIST_ROW_ATTR}]`),
  ].filter((row) => !row.closest("[hidden], [data-state='closed']"));
}

function rowOf(node: EventTarget | null): HTMLElement | null {
  return node instanceof Element
    ? node.closest<HTMLElement>(`[${LIST_ROW_ATTR}]`)
    : null;
}

/**
 * Wires the keys while the page is mounted.
 *
 * @param opens - Rows open a pane: J opens the next row, as on Learnings.
 *   Without it, J and K only move focus between rows.
 */
export function usePageListKeys({ opens }: { opens: boolean }): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !isPlainKeyContext(event)) return;
      if (isOverlayOpen()) return;
      const rows = shownRows();
      const open =
        rows.find((row) => row.getAttribute("aria-current") === "true") ?? null;
      if (event.key === "Escape") {
        // The page's own pane closes on Esc; focus goes back to its row,
        // so the next J starts from there.
        if (!open) return;
        window.setTimeout(() => {
          if (open.isConnected) open.focus({ preventScroll: true });
        }, 0);
        return;
      }
      // On a row the arrows are the list's: a row button has no use for them.
      const target = rowOf(event.target) ? null : event.target;
      const step = pageListStep(event.key, target);
      if (step === 0 || rows.length === 0) return;
      const from = open ?? rowOf(document.activeElement);
      const at = from ? rows.indexOf(from) : -1;
      const next = rows[Math.min(rows.length - 1, Math.max(0, at + step))];
      if (!next) return;
      event.preventDefault();
      next.focus({ preventScroll: true });
      next.scrollIntoView?.({ block: "nearest" });
      if (opens && next !== open) next.click();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [opens]);
}
