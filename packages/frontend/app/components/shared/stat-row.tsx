/**
 * A row of headline numbers: one instrument, divided, not N floating cards.
 *
 * Label, then value, then the qualifier (the window, or an admission that
 * there is none). One divided surface that wraps on width alone (`min-w`, no
 * breakpoints).
 *
 * Proportional figures, deliberately no `tabular-nums`: tabular digits gap
 * visibly in a large standalone value.
 */
import { motion, useReducedMotion } from "framer-motion";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";

import { SPRING_FAST, springOrFade } from "@/lib/motion";
import {
  statValueClass,
  statValueSize,
  type StatValueSize,
} from "@/lib/type-roles";
import { cn } from "@/lib/utils";

import { MetricInfo } from "./metric-info";

export interface Stat {
  label: string;
  value: React.ReactNode;
  /**
   * The source line under the value: the window it was measured over, what it
   * counts, or the admission that it was not measured at all.
   *
   * Required, so `tsc` checks every call site: a number without a source line
   * does not ship. Where the surface already states the window once, this line
   * says what the number counts instead.
   */
  detail: string;
  /** "What does this number actually count?" */
  info?: string;
  /**
   * The way out of the number, on the tile it belongs to.
   *
   * Optional, and most stats should stay without one: a row where every tile
   * links is a navigation menu. The label must not restate the value (no
   * "See all 131"): the tiles count over the whole corpus and the destination
   * is a filtered list, so it states its own total.
   */
  action?: { label: string; to: string };
}

/**
 * A metric's number, the one style every stat in the app uses
 * (`lib/type-roles.ts`). `hero` is for the lead row of a page that is about its
 * numbers (/insights); it stops at the page title's size.
 */
export function StatValue({
  size = "default",
  as: Tag = "div",
  className,
  children,
}: {
  size?: StatValueSize;
  /** `span` inside running text (a `<p>` cannot hold a `<div>`). */
  as?: "div" | "span";
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Tag
      data-stat-value=""
      className={cn(statValueClass, statValueSize[size], className)}
    >
      {children}
    </Tag>
  );
}

export function StatRow({
  stats,
  className,
}: {
  stats: readonly Stat[];
  className?: string;
}) {
  const reduced = useReducedMotion();

  if (stats.length === 0) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: reduced ? 0 : 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={springOrFade(SPRING_FAST, reduced)}
      className={cn(
        // `overflow-clip`, not `overflow-hidden` - `hidden` establishes a
        // scroll container, and a surface that clips its corners should not
        // also start intercepting scroll.
        "flex flex-wrap divide-x divide-border overflow-clip rounded-2xl border border-border bg-card",
        className,
      )}
    >
      {stats.map((stat) => (
        <div key={stat.label} className="min-w-[136px] flex-1 px-4 py-3.5">
          {/* No wrapper element when there is no `info` button to sit beside
              the label. A `<div>` that exists only to be a flex container for
              one child is markup with no job - and it also puts a level between
              the label and its tile, which is the level a reader (and a test
              walking up from the label) expects to be the tile itself. */}
          {stat.info ? (
            <div className="flex items-center gap-1 text-xs text-text-tertiary">
              <span className="truncate">{stat.label}</span>
              <MetricInfo
                tooltip={stat.info}
                label={`What ${stat.label} counts`}
              />
            </div>
          ) : (
            <div className="truncate text-xs text-text-tertiary">
              {stat.label}
            </div>
          )}
          {/* 20px against a 12px label, so the number reads first.
              `leading-none` because a number has no descenders. Inter, like
              the page title: Urbanist's round digits read heavy beside Inter
              labels. See `StatValue` for the number style. */}
          <StatValue className="mt-1.5 truncate">{stat.value}</StatValue>
          {/* Unconditional, because `detail` is required. */}
          <div className="mt-1.5 truncate text-xs text-text-tertiary">
            {stat.detail}
          </div>
          {/* No `truncate` here, unlike the three lines above it. A clipped
              label is readable as a number's caption and unreadable as a
              control: "See which one…" is a link a reader cannot tell the
              destination of. It wraps instead, and one taller tile in a
              `flex` row costs nothing but whitespace under its neighbours. */}
          {stat.action && (
            <Link
              to={stat.action.to}
              className="mt-2 inline-flex items-center gap-1 text-xs text-text-secondary transition-colors duration-fast ease-apple hover:text-text-primary"
            >
              {stat.action.label}
              <ArrowRight className="size-3 shrink-0" />
            </Link>
          )}
        </div>
      ))}
    </motion.div>
  );
}
