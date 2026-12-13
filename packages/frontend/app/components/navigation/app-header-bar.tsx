import { Fragment, useState } from "react";

import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Link, useLocation } from "react-router";

import { withProject } from "@/components/km/picked-project";
import { useScrollEdge } from "@/hooks/use-scroll-edge";
import { SPRING_FAST, springOrFade } from "@/lib/motion";
import { resolveTrail, type Crumb } from "@/lib/navigation/breadcrumb-trail";
import { cn } from "@/lib/utils";
import { useBreadcrumbStore } from "@/stores/breadcrumb";

import { useHeaderSlotRefs } from "./header-slots";
import { placeAt, type PlaceAt } from "./places";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "../ui/breadcrumb";
import { SidebarTrigger, useSidebarOptional } from "../ui/sidebar";

/**
 * The shell's toolbar: where you are, and the two doors that are always open.
 * Large-title collapse: while the page's big `<h1>` is on screen this bar
 * shows only the ancestors; once the title scrolls away, the bar shows it too,
 * so the page name is never doubled. See `stores/breadcrumb.ts`.
 * The bar is `sticky`; its hairline appears only once something is scrolled
 * under it (`.material-bar[data-scrolled]`). The left gutter matches the page's; the trigger hangs into it on a negative
 * margin so the glyph aligns with the edge. On a phone the toggle is needed
 * because `SidebarRail` is `hidden md:flex`.
 */
export function AppHeaderBar(): React.ReactElement {
  const { pathname, search } = useLocation();
  const trail = resolveTrail(pathname);
  // A page of a place with tabs (Needs you, Knowledge): the bar names the
  // place and shows its tabs, the same on every one of its pages.
  const place = placeAt(pathname, search);
  // Only read by crumbs the trail marked `dynamic` (a connector, a repo) -
  // everything else is named by the table, so this can never rename a page.
  const pageLabel = useBreadcrumbStore((state) => state.pageLabel);
  const hasLargeTitle = useBreadcrumbStore((state) => state.hasLargeTitle);
  const largeTitleVisible = useBreadcrumbStore(
    (state) => state.largeTitleVisible,
  );

  // Null-safe, so the bar renders without a SidebarProvider.
  const sidebar = useSidebarOptional();
  // The rail's own header holds the toggle. This copy shows only while the
  // rail is out of view (collapsed offcanvas, or a closed sheet on a phone).
  const railOutOfView =
    !sidebar || sidebar.isMobile || sidebar.state === "collapsed";

  const reduced = useReducedMotion();
  // The two portal targets a page can render into, so its controls join this
  // row. See `header-slots.tsx` for why they are per-bar.
  const { crumbRef, actionsRef } = useHeaderSlotRefs();

  const [scrolled, setScrolled] = useState(false);
  const sentinelRef = useScrollEdge(setScrolled);

  const labelFor = (crumb: Crumb): string =>
    crumb.dynamic && pageLabel ? pageLabel : crumb.label;

  // The page's own `<h1>` is on screen, so this bar shows only how you got
  // here. A page with no large title at all (`/ask`, a canvas) keeps the full
  // trail - there is nothing to hand off to.
  const suppressTail = hasLargeTitle && largeTitleVisible;
  const ancestors = place ? [] : trail.slice(0, -1);
  // A sidebar page opens the same way on every page: its name (Rules, Notes,
  // To fix, Changes) in one compact line, the page's action on the right.
  const tail = place || suppressTail ? null : trail[trail.length - 1];

  return (
    <>
      {/* 1px of nothing, above the sticky bar and inside the same scroll box.
          When it leaves the viewport we are scrolled - which is a fact about
          the container, observed without a scroll listener firing per frame. */}
      <div ref={sentinelRef} aria-hidden className="h-px shrink-0" />
      <Breadcrumb
        data-scrolled={scrolled}
        // With the rail closed this bar is the window's top-left corner, so
        // on the Mac app it starts after the traffic lights (app.css).
        data-rail-out={railOutOfView || undefined}
        className={cn(
          "material-bar sticky top-0 z-40 shrink-0",
          // Cancels the sentinel above, so the bar still starts at the very top
          // of the content and nothing shifts by a pixel.
          "-mt-px",
        )}
      >
        {/* The landing mock's title bar (AppShot `as__bar`): 48px, a rule
            under it, 24px in from the window's edge. */}
        <BreadcrumbList
          className={cn(
            "w-full flex-nowrap justify-between gap-2 border-b border-border px-6",
            // A page's head: its name large enough to read as the title, one
            // line under it, and its actions centred on the right, all on
            // the page's 32px gutter.
            "h-[--app-header-h] items-center",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center overflow-hidden">
            {railOutOfView && <SidebarTrigger className="-ml-1.5 shrink-0" />}
            {ancestors.map((crumb, index) => (
              <Fragment key={`${crumb.label}-${index}`}>
                {index > 0 && (
                  <BreadcrumbSeparator className="mx-1 shrink-0 text-muted-foreground/60" />
                )}
                <BreadcrumbItem className="min-w-0 overflow-hidden">
                  {crumb.to ? (
                    <BreadcrumbLink asChild>
                      <Link
                        to={crumb.to}
                        className="truncate text-xs text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {labelFor(crumb)}
                      </Link>
                    </BreadcrumbLink>
                  ) : (
                    // A sidebar heading - "Connections", "Workspace". No page
                    // sits behind it, so it is text, not a dead link.
                    <span className="truncate text-xs text-muted-foreground">
                      {labelFor(crumb)}
                    </span>
                  )}
                </BreadcrumbItem>
              </Fragment>
            ))}
            {/* The handoff: the compact title rises into place on the same
                axis the large heading leaves on, so the two read as one object
                changing size rather than two labels swapping. */}
            <AnimatePresence initial={false}>
              {tail && (
                <motion.span
                  key="page-title"
                  className="flex min-w-0 items-center overflow-hidden"
                  initial={reduced ? { opacity: 0 } : { opacity: 0, y: 7 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, y: 7 }}
                  transition={springOrFade(SPRING_FAST, reduced)}
                >
                  {ancestors.length > 0 && (
                    <BreadcrumbSeparator className="mx-1 shrink-0 text-muted-foreground/60" />
                  )}
                  <BreadcrumbItem className="min-w-0 overflow-hidden">
                    <BreadcrumbPage className="truncate text-xs font-semibold text-text-primary">
                      {labelFor(tail)}
                    </BreadcrumbPage>
                  </BreadcrumbItem>
                </motion.span>
              )}
            </AnimatePresence>
            {place && <PlaceTitle place={place} />}
            {/* Page-supplied content that continues the trail - `/ask`'s
                conversation switcher. `min-w-0` so a long conversation title
                truncates instead of shoving the actions off the row. */}
            <div ref={crumbRef} className="flex min-w-0 items-center" />
          </div>
          {/* Right side actions */}
          <div className="flex shrink-0 items-center gap-0.5">
            {/* Page-supplied actions. */}
            <div
              ref={actionsRef}
              className="flex shrink-0 items-center gap-2"
            />
          </div>
        </BreadcrumbList>
      </Breadcrumb>
    </>
  );
}

/**
 * The open page's name: one compact line in the bar, nothing under it, in
 * the Threads bar's 13px semibold (2026-12-12 page pass; it was 16px, so a
 * place opened louder than Threads beside it). A
 * place that holds several pages (Memory, Projects) names itself and shows
 * its pages as tabs, the open one lit; each tab keeps the picked project.
 */
function PlaceTitle({ place }: { place: PlaceAt }): React.ReactElement {
  const { search } = useLocation();
  if (place.place.tabs.length < 2) {
    return (
      <BreadcrumbItem className="min-w-0">
        <BreadcrumbPage className="truncate text-xs font-semibold text-text-primary">
          {place.tab.label}
        </BreadcrumbPage>
      </BreadcrumbItem>
    );
  }
  return (
    <BreadcrumbItem className="min-w-0 gap-3">
      <BreadcrumbPage className="flex-none text-xs font-semibold text-text-primary">
        {place.place.label}
      </BreadcrumbPage>
      <nav
        aria-label={`${place.place.label} pages`}
        className="quiet-scrollbar flex min-w-0 items-center gap-0.5 overflow-x-auto"
      >
        {place.place.tabs.map((tab) => {
          const on = tab.id === place.tab.id;
          return (
            <Link
              key={tab.id}
              to={withProject(tab.to, search)}
              title={tab.line}
              aria-current={on ? "page" : undefined}
              className={cn(
                "flex h-7 flex-none items-center rounded-md px-2 text-xs transition-colors duration-fast ease-apple",
                on
                  ? "bg-sidebar-accent text-text-primary"
                  : "text-text-tertiary hover:bg-sidebar-accent/60 hover:text-text-secondary",
              )}
            >
              {tab.label}
            </Link>
          );
        })}
      </nav>
    </BreadcrumbItem>
  );
}
