// Shared layout primitives for the /context overview page.
//
// These primitives apply the app's one design system. Empty states and
// populated states share one chrome, so a card cannot jump height when its
// data arrives.

import { type ComponentType, type ReactNode } from "react";

import { MetricInfo } from "@/components/shared/metric-info";
import { cn } from "@/lib/utils";

interface SectionCardProps {
  children: ReactNode;
  className?: string;
}

/**
 * A page-level card: `rounded-2xl`, the one surface radius.
 * Fills its grid row when placed inside `auto-rows-fr`.
 */
export function SectionCard({ children, className }: SectionCardProps) {
  return (
    <div
      className={cn(
        "flex h-full min-w-0 flex-col rounded-2xl border border-border bg-card",
        className,
      )}
    >
      {children}
    </div>
  );
}

interface CardHeaderProps {
  title: string;
  meta?: ReactNode;
  action?: ReactNode;
  info?: string;
}

export function CardHeader({ title, meta, action, info }: CardHeaderProps) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <h3 className="truncate text-sm font-medium text-text-primary">
          {title}
        </h3>
        {info ? (
          <MetricInfo tooltip={info} label={`What ${title} shows`} />
        ) : null}
        {meta ? (
          <span className="ml-1 truncate text-xs text-text-tertiary">
            {meta}
          </span>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function CardBody({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-1 flex-col p-5", className)}>{children}</div>
  );
}

/**
 * Empty state with the same chrome as a populated card. Centered icon +
 * single-sentence copy + optional CTA. Stays the same height as its
 * populated sibling when both share an `auto-rows-fr` grid row.
 */
export function CardEmptyState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-10 text-center">
      <div className="flex size-9 items-center justify-center rounded-full bg-neutral-100 text-text-tertiary">
        <Icon className="size-4" />
      </div>
      <p className="text-sm font-medium text-text-primary">{title}</p>
      {description ? (
        <p className="max-w-[28ch] text-xs text-text-tertiary">{description}</p>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
