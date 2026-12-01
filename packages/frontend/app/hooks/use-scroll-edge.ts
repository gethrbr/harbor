/**
 * Watch a 1px sentinel to learn whether its scroll container has moved.
 *
 * Its own module because every `.material-bar` surface needs this boolean,
 * and a recipe many surfaces share cannot live inside one component's file.
 *
 * This is the driver for `.material-bar[data-scrolled]`. The hairline
 * under a floating bar is a *scroll edge*, not a border: at
 * rest there is nothing beneath the bar, so a rule there separates it from thin
 * air. It appears only once content is genuinely passing under.
 *
 * An `IntersectionObserver` rather than an `onScroll` handler: this drives one
 * boolean that flips twice in a session, and a scroll listener would wake React
 * on every frame of every scroll to recompute it. The observer fires exactly on
 * the two transitions.
 *
 * ```tsx
 * const [scrolled, setScrolled] = useState(false);
 * const sentinelRef = useScrollEdge(setScrolled);
 * // …inside the SAME scroll container, immediately above the bar:
 * <div ref={sentinelRef} aria-hidden className="h-px shrink-0" />
 * <header data-scrolled={scrolled} className="material-bar sticky top-0 -mt-px">
 * ```
 *
 * The `-mt-px` on the bar cancels the sentinel, so nothing shifts by a pixel.
 */
import { useEffect, useState } from "react";

export function useScrollEdge(
  onChange: (scrolled: boolean) => void,
): (node: HTMLElement | null) => void {
  // The node goes through `useState` and the observer through an effect, for
  // the same reason `usePageTitleSlot` does it (`stores/breadcrumb.ts`):
  // `StrictMode` re-runs effects on its simulated remount but does not
  // re-attach refs, so an observer built inside the ref callback and torn down
  // by an effect cleanup is gone for good in dev.
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      ([entry]) => onChange(!entry.isIntersecting),
      { threshold: 1 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, onChange]);

  return setSentinel;
}
