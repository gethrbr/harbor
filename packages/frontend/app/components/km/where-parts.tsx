/**
 * Pieces the WHERE pages (Projects, Agents, Machines) share: the page frame,
 * its sections, the fix button on a gap, and the empty state. Body 14px, meta
 * 13px, nothing under 12px; colour only beside an icon or a word.
 */
import type { LucideIcon } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { KM_NAMES } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";

import { EmptyState } from "./empty-state";
import { plural } from "./setup/parts";
import type { SetupCell } from "./setup/setup-model";
import { fixPath } from "./where";

/**
 * The scrolling body of Overview, Projects and Agents: full width under the
 * header bar, like Instructions and Memory. The bar's breadcrumb is the
 * page's title (`PageBar`), so the body has no big heading of its own.
 */
export function WherePage({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="px-6 pb-20 pt-6">{children}</div>
    </div>
  );
}

/** A page's title and its one plain line under it. */
export function WhereHeader({
  title,
  line,
  icon,
  actions,
}: {
  title: string;
  line?: React.ReactNode;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
}): React.ReactElement {
  return (
    <header className="mb-8 flex flex-wrap items-start gap-4">
      <div className="min-w-0 flex-1">
        <h1 className="flex items-center gap-2.5 text-[24px] font-semibold tracking-[-0.01em] text-text-primary">
          {icon}
          <span className="truncate">{title}</span>
        </h1>
        {line && (
          <p className="mt-2 text-[14px] leading-6 text-text-secondary">
            {line}
          </p>
        )}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A section head inside a page: "Open decisions 3". */
export function WhereSection({
  title,
  count,
  children,
  className,
}: {
  title: string;
  count?: number;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <section aria-label={title} className={cn("mb-10", className)}>
      <h2 className="mb-3 flex items-baseline gap-2 text-[15px] font-semibold text-text-primary">
        {title}
        {count !== undefined && (
          <span className="text-[13px] font-medium tabular-nums text-text-tertiary">
            {count}
          </span>
        )}
      </h2>
      {children}
    </section>
  );
}

/**
 * The one way on from a gap: its Needs you card, or the rules it misses. The
 * page's "Fix this first" box says it in full; a card's button is short.
 */
export function FixButton({
  cell,
  primary = false,
  short = false,
}: {
  cell: SetupCell;
  primary?: boolean;
  short?: boolean;
}): React.ReactElement | null {
  const to = fixPath(cell);
  if (!to || !cell.gap) return null;
  const label = cell.gap.findingId
    ? short
      ? "Fix"
      : `Fix it in ${KM_NAMES.toFix}`
    : short
      ? "See what it misses"
      : `See the ${plural(cell.gap.missed, "rule")} it misses`;
  return (
    <Button
      asChild
      size="sm"
      variant={primary ? "default" : "outline"}
      className="h-8 rounded-lg px-3 text-[13px] font-medium"
    >
      <Link to={to}>{label}</Link>
    </Button>
  );
}

/** Nothing scanned yet, or nothing of this kind on this Mac: the app's one empty state. */
export function WhereEmpty({
  icon,
  title,
  description,
  action,
}: {
  /** The page's own mark: what would be listed here. */
  icon: LucideIcon;
  title: string;
  description: string;
  action?: React.ReactNode;
}): React.ReactElement {
  return (
    <EmptyState
      icon={icon}
      title={title}
      description={description}
      action={action}
    />
  );
}
