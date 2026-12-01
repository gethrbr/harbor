/**
 * The card the impact charts are drawn in.
 *
 * Text never wears a chart colour. The accent is 3.98:1 on the light card,
 * so it draws marks only; labels and numbers stay in the text tokens.
 */
import { motion, useReducedMotion } from "framer-motion";

import { SPRING, springOrFade } from "@/lib/motion";
import { sectionTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";

/**
 * The rise every surface on the page shares, staggered by `delay` so a section
 * resolves top-down in reading order. Under reduced motion the travel goes and
 * the fade stays.
 */
function useRise(delay: number) {
  const reduced = useReducedMotion();
  return {
    initial: { opacity: 0, y: reduced ? 0 : 4 },
    animate: { opacity: 1, y: 0 },
    transition: {
      ...springOrFade(SPRING, reduced),
      delay: reduced ? 0 : delay,
    },
  };
}

/**
 * A card: a title and, on the same line, `meta` (the range or a total, in
 * grey), then the body, then an optional footer for the caveat that qualifies
 * it. There is no (i) on the title: an (i) belongs on a number or column head
 * whose meaning is not in its label.
 */
export function ChartCard({
  title,
  meta,
  footer,
  delay = 0,
  className,
  bodyClassName,
  children,
}: {
  title: string;
  /** Beside the title, right-aligned: `last 30 days`, `523 lookups`. */
  meta?: React.ReactNode;
  footer?: React.ReactNode;
  delay?: number;
  className?: string;
  /** For a body that bleeds to the card's edges (the week chart's tabs). */
  bodyClassName?: string;
  children: React.ReactNode;
}) {
  const rise = useRise(delay);
  return (
    <motion.section
      {...rise}
      aria-label={title}
      className={cn(
        "flex min-w-0 flex-col overflow-clip rounded-2xl border border-border bg-card",
        className,
      )}
    >
      <div className="flex items-baseline justify-between gap-3 px-5 pt-4">
        <h3 className={cn("min-w-0 truncate", sectionTitleClass)}>{title}</h3>
        {meta ? (
          <span className="shrink-0 text-xs tabular-nums text-text-tertiary">
            {meta}
          </span>
        ) : null}
      </div>
      {/* A column, so a body shorter than its row-mate can centre itself
          (`my-auto`) instead of floating at the top of an empty card. */}
      <div className={cn("flex flex-1 flex-col px-5 pb-5 pt-3", bodyClassName)}>
        {children}
      </div>
      {footer ? (
        <div className="border-t border-border px-5 py-3 text-xs leading-normal text-text-tertiary">
          {footer}
        </div>
      ) : null}
    </motion.section>
  );
}
