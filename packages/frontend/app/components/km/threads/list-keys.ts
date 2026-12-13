/**
 * The keys every long list in the Threads page shares, so a picker moves the
 * same way wherever it is: the arrows one line, PageUp and PageDown a page,
 * Home and End to the ends. In a picker with a search field, Home and End
 * stay the field's own (the cursor to the start or end of the words) once
 * something is typed, as in Linear's and VS Code's pickers.
 */

/** Lines in a page of a picker: about what one shows at once. */
export const LIST_PAGE = 8;

export interface ListMoveOptions {
  /** Wrap from the last line to the first and back (the box's menus). */
  wrap?: boolean;
  /** What is typed in the picker's search; Home and End move the light only while it is empty. */
  query?: string;
}

/**
 * Where a key moves the lit line in a list of `count` lines lit at `at`, or
 * null when the key is not a list key (or there is no line to light).
 */
export function listMove(
  key: string,
  at: number,
  count: number,
  { wrap = false, query = "" }: ListMoveOptions = {},
): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  const clamp = (to: number): number => Math.min(last, Math.max(0, to));
  switch (key) {
    case "ArrowDown":
      return wrap ? (at + 1) % count : clamp(at + 1);
    case "ArrowUp":
      return wrap ? (at - 1 + count) % count : clamp(at - 1);
    case "PageDown":
      return clamp(at + LIST_PAGE);
    case "PageUp":
      return clamp(at - LIST_PAGE);
    case "Home":
      return query === "" ? 0 : null;
    case "End":
      return query === "" ? last : null;
    default:
      return null;
  }
}

/** True when a key lands on the page itself, not on a control or a pane. */
export function onPageItself(target: EventTarget | null): boolean {
  if (typeof document === "undefined") return false;
  return (
    target === null ||
    target === document.body ||
    target === document.documentElement ||
    (target instanceof HTMLElement && target.id === "main-content")
  );
}

/**
 * How far a plain key (no modifier, not typed in a field) moves the Threads
 * list: J and K from anywhere, the arrows only when focus is on the page
 * itself. On a side tab, the chat, a menu or a reply button the arrows are
 * that control's: before, Down on the Changes tab opened the next thread.
 */
export function pageListStep(
  key: string,
  target: EventTarget | null,
): -1 | 0 | 1 {
  if (key === "j") return 1;
  if (key === "k") return -1;
  if (!onPageItself(target)) return 0;
  if (key === "ArrowDown") return 1;
  if (key === "ArrowUp") return -1;
  return 0;
}
