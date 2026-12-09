/**
 * The one empty state every empty list in the app uses, built on shadcn's
 * Empty: the page's mark in a small tile, a short title, one or two lines on
 * when something shows up, and at most one way on. It fills the card it sits
 * in and stands in its middle, so an empty page is a calm, centred answer,
 * not a line of text at the top of a big blank box.
 */
import type { LucideIcon } from "lucide-react";

import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  /** The page's own mark: what would be listed here. */
  icon: LucideIcon;
  title: string;
  description: React.ReactNode;
  /** One button or link, when there is a clear next step. */
  action?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <Empty
      className={cn(
        "h-full min-h-[280px] gap-5 rounded-none border-0 p-8 md:p-8",
        className,
      )}
    >
      <EmptyHeader className="gap-1.5">
        <EmptyMedia
          variant="icon"
          className="mb-2 size-9 rounded-lg border border-border bg-muted/50 text-text-tertiary [&_svg:not([class*='size-'])]:size-4"
        >
          <Icon aria-hidden />
        </EmptyMedia>
        <EmptyTitle className="text-sm font-medium tracking-normal text-text-primary">
          {title}
        </EmptyTitle>
        <EmptyDescription className="text-[13px] leading-5 text-text-secondary">
          {description}
        </EmptyDescription>
      </EmptyHeader>
      {action && <EmptyContent className="gap-2">{action}</EmptyContent>}
    </Empty>
  );
}
