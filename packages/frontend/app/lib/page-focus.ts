/**
 * Where keyboard focus goes when a page opens, and how it gets there.
 *
 * Two callers: the
 * shell's skip link (`components/navigation/skip-link.tsx`) and
 * `hooks/use-focus-on-navigate.ts`.
 */

/**
 * The id on the shell's one `<main>` (`routes/app/layout.tsx`). The skip link
 * jumps to it, and focus lands on it after a navigation to a page with no
 * `<h1>`.
 */
export const MAIN_CONTENT_ID = "main-content";

/**
 * Focus something that is not a control: a page's `<h1>` or the `<main>`.
 *
 * The `tabindex="-1"` lasts only as long as the focus. A permanent one on
 * the `<main>` would make every click on the page's background focus the
 * `<main>`, and the `<main>` sits OUTSIDE the shell's scroll box, so the arrow
 * keys and Page Down would stop scrolling the page. An element that already
 * has a `tabindex` (`AppPageTitle`'s `<h1>`) keeps it.
 *
 * `preventScroll`: the scroll position belongs to `useScrollResetOnNavigate`.
 */
export function focusWithoutTabStop(element: HTMLElement): void {
  if (!element.hasAttribute("tabindex")) {
    element.setAttribute("tabindex", "-1");
    element.addEventListener(
      "blur",
      () => element.removeAttribute("tabindex"),
      { once: true },
    );
  }
  element.focus({ preventScroll: true });
}

/** The page's `<h1>`, or the `<main>` when it has none. */
export function pageFocusTarget(): HTMLElement | null {
  const main = document.getElementById(MAIN_CONTENT_ID);
  return main?.querySelector<HTMLElement>("h1") ?? main;
}
