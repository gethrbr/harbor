/**
 * Move keyboard focus to the new page when the route changes.
 *
 * A client-side navigation leaves focus on the old link or on `<body>`. Focus
 * moves to the page's `<h1>`, or to `<main>` when there is no heading (see
 * `lib/page-focus.ts`).
 *
 * Keyed on `pathname`: search params change tabs and drawers in place, and the
 * first render is a page load. Focus is not taken from a field still on screen
 * (such as the agent composer) or from a control the navigation kept mounted.
 */
import { useEffect, useRef } from "react";

import { useLocation } from "react-router";

import {
  focusWithoutTabStop,
  MAIN_CONTENT_ID,
  pageFocusTarget,
} from "@/lib/page-focus";

function keepsFocus(active: Element | null): boolean {
  if (!(active instanceof HTMLElement) || !active.isConnected) return false;
  if (active === document.body) return false;
  if (active.isContentEditable || active.matches("input, textarea, select")) {
    return true;
  }
  const main = document.getElementById(MAIN_CONTENT_ID);
  return main !== null && active !== main && main.contains(active);
}

export function useFocusOnNavigate(): void {
  const { pathname } = useLocation();
  // The path the last effect saw. Seeded with the first one, so the page load
  // itself is not treated as a navigation.
  const shownPath = useRef(pathname);

  useEffect(() => {
    if (shownPath.current === pathname) return;
    shownPath.current = pathname;

    if (keepsFocus(document.activeElement)) return;
    const target = pageFocusTarget();
    if (target) focusWithoutTabStop(target);
  }, [pathname]);
}
