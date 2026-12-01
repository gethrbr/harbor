import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { create } from "zustand";

/**
 * The toolbar's height in px - the twin of `--app-header-h` in `app.css`, which
 * is the value the CSS side uses. An `IntersectionObserver` rootMargin cannot
 * read a custom property, so this is the one place the number is duplicated;
 * change both or the large title hands off a bar's-height too late.
 */
const LARGE_TITLE_HANDOFF_PX = 44;

/**
 * What the shell's toolbar knows about the page under it.
 *
 * `pageLabel` names pages whose URL cannot (`/sources/github`); only `dynamic`
 * crumbs read it (`lib/navigation/breadcrumb-trail.ts`). `hasLargeTitle` and
 * `largeTitleVisible` keep the name from showing twice: the large `<h1>` owns it
 * while on screen, then the toolbar takes over.
 *
 * Writes are stamped with an owner because React flushes the outgoing page's
 * passive cleanups after the incoming page has written; a cleanup that only
 * fires while it owns the slot cannot wipe the new page's state.
 */
interface BreadcrumbState {
  /** The current page's own name, or null when the URL is self-describing. */
  pageLabel: string | null;
  /** Whether a page shell is rendering an in-flow `<h1>` for this route. */
  hasLargeTitle: boolean;
  /** Whether that `<h1>` is currently on screen. Meaningless if the above is false. */
  largeTitleVisible: boolean;
  /** Identity of the page shell that last wrote. */
  owner: symbol | null;
  publish: (
    owner: symbol,
    next: Partial<Pick<BreadcrumbState, "pageLabel" | "largeTitleVisible">> & {
      hasLargeTitle?: boolean;
    },
  ) => void;
  /** Hand the slot back, but only if this owner still holds it. */
  release: (owner: symbol) => void;
}

const EMPTY = {
  pageLabel: null,
  hasLargeTitle: false,
  largeTitleVisible: false,
  owner: null,
} as const;

export const useBreadcrumbStore = create<BreadcrumbState>((set) => ({
  ...EMPTY,
  publish: (owner, next) =>
    set((state) =>
      // A new owner takes the slot outright and inherits nothing from the
      // previous page.
      state.owner === owner
        ? { ...state, ...next }
        : { ...EMPTY, ...next, owner },
    ),
  release: (owner) =>
    set((state) => (state.owner === owner ? { ...EMPTY } : state)),
}));

/** A stable identity for one mounted page shell, for the owner guard above. */
function useOwner(): symbol {
  const ref = useRef<symbol | null>(null);
  if (ref.current === null) ref.current = Symbol("page-shell");
  return ref.current;
}

/**
 * A layout effect, so the slot is claimed before paint. A passive effect would
 * let one frame render with `hasLargeTitle: false` and flash the trail's tail.
 * It degrades to a passive effect on the server (`ssr: true`), where nothing
 * paints.
 */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Claim the toolbar's page slot for the duration of this mount: publish the
 * page's name, and, if the returned ref is attached to an `<h1>`, keep the
 * toolbar posted on whether that heading is still on screen.
 *
 * Call it once per page: two hooks in one shell are two owners competing for
 * one slot. The component that renders the heading claims both together
 * (`components/navigation/app-page-title.tsx`).
 *
 * Ignoring the ref is fine for a route with no heading, such as the `/graph`
 * canvas (see `usePublishBreadcrumbLabel`).
 */
export function usePageTitleSlot(
  label: string | null,
): (node: HTMLElement | null) => void {
  const owner = useOwner();
  const publish = useBreadcrumbStore((state) => state.publish);
  const release = useBreadcrumbStore((state) => state.release);

  // The heading lives in state and the observer in the effect, not the ref
  // callback: StrictMode re-runs effects on its simulated remount but does not
  // re-attach refs, so anything set from a ref callback would be lost.
  const [heading, setHeading] = useState<HTMLElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    publish(owner, {
      pageLabel: label,
      hasLargeTitle: heading !== null,
      largeTitleVisible: heading !== null,
    });

    if (!heading) return () => release(owner);

    // The root margin pulls the top of the observation box down by the toolbar
    // height, so the title stops counting as visible when it slides under the
    // bar and the compact title takes over at that point.
    const observer = new IntersectionObserver(
      ([entry]) =>
        publish(owner, {
          hasLargeTitle: true,
          largeTitleVisible: entry.isIntersecting,
        }),
      { rootMargin: `-${LARGE_TITLE_HANDOFF_PX}px 0px 0px 0px` },
    );
    observer.observe(heading);

    return () => {
      observer.disconnect();
      release(owner);
    };
  }, [heading, label, owner, publish, release]);

  // `useState`'s setter, handed straight back as a callback ref - permanently
  // stable, so React never detaches and re-attaches it on a re-render.
  return setHeading;
}

/**
 * Publish this page's name without claiming a heading - for a route that
 * renders no `<h1>` and wants the toolbar to keep naming it (`/graph`).
 */
export function usePublishBreadcrumbLabel(label: string | null): void {
  usePageTitleSlot(label);
}
