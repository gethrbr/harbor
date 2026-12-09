/**
 * The rail's Search row opens the same search as ⌘K: the command palette
 * (`search-palette.tsx`). The rail and the palette are separate parts of the
 * app shell, so they meet on one window event rather than a shared store.
 */
export const OPEN_SEARCH_EVENT = "harbor:open-search";

/** Opens the command palette, on any page. */
export function openSearch(): void {
  window.dispatchEvent(new Event(OPEN_SEARCH_EVENT));
}
