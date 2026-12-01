import { motion, useReducedMotion } from "framer-motion";

import { SPRING_FAST, springOrFade } from "@/lib/motion";
import { pageTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";
import { usePageTitleSlot } from "@/stores/breadcrumb";

/**
 * A page's large title - the one place its name is rendered.
 *
 * It scrolls with the content like a large navigation title and hands the name
 * up to `app-header-bar.tsx` (via `usePageTitleSlot`) as it leaves, so the
 * toolbar never says it at the same time.
 *
 * It claims the toolbar slot itself, so its shell must not: one page, one
 * owner (see `stores/breadcrumb.ts`). That is why `breadcrumbLabel` is a prop.
 * Callers place it inside their padded column so title, toolbar and body share
 * one left edge.
 */
export function AppPageTitle({
  title,
  icon,
  breadcrumbLabel,
  description,
  actions,
  className,
}: {
  title: string;
  /**
   * A mark rendered before the name, for a page that is a thing rather than a
   * place (`/sources/slack`).
   *
   * Sized by the caller, about a 24px box: anything larger competes with the
   * `<h1>`.
   */
  icon?: React.ReactNode;
  /**
   * What to publish for a `dynamic` breadcrumb tail, when it differs from the
   * `<h1>`. Defaults to `title`.
   *
   * `/sources` needs it: its heading always reads "Sources" while the URL
   * (`/sources/github`) names a selection, so the trail would otherwise render
   * `Sources › Sources`.
   */
  breadcrumbLabel?: string;
  description?: React.ReactNode;
  /** Right-aligned header controls (buttons, preview trigger). */
  actions?: React.ReactNode;
  className?: string;
}) {
  const titleRef = usePageTitleSlot(breadcrumbLabel ?? title);
  const reduced = useReducedMotion();

  return (
    // The page settles in rather than appearing. 4px is below the point where
    // it reads as a slide. Keyed on the title so it replays per route.
    <motion.header
      key={title}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={springOrFade(SPRING_FAST, reduced)}
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-4 gap-y-3",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        {/* The icon shares the title's row so the subtitle keeps the shell's
            left edge. */}
        <div className="flex min-w-0 items-center gap-2">
          {icon}
          <h1
            ref={titleRef}
            // Focus lands here after a navigation
            // (`hooks/use-focus-on-navigate.ts`) so a screen reader announces
            // the page. `-1` keeps it out of the tab order; no ring, since a
            // heading is not a control.
            tabIndex={-1}
            // The one title style every page shares (`lib/type-roles.ts`).
            className={cn(pageTitleClass, "outline-none")}
          >
            {title}
          </h1>
        </div>
        {description && (
          // `text-pretty` earns its place on a one-line subtitle: without it the
          // browser breaks wherever the box ends and strands a two-word orphan
          // under a 24px heading. The measure is generous because these are
          // sentences, not paragraphs - it exists to stop a 1400px window
          // stretching 13px text past the point the eye can track a line.
          <p className="max-w-[84ch] text-pretty text-sm leading-normal text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </motion.header>
  );
}
