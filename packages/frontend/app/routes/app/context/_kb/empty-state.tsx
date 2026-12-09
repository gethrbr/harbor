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

interface KbEmptyStateProps {
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  iconTone?: "neutral" | "emerald";
  actions?: React.ReactNode;
  className?: string;
}

const TONE_STYLES = {
  neutral: "text-text-tertiary",
  // Green with a word: an empty list that means "all clear".
  emerald: "text-status-success",
} as const;

/** An empty list, on shadcn's Empty: no card, the page's own surface. */
export function KbEmptyState({
  icon: Icon,
  title,
  subtitle,
  iconTone = "neutral",
  actions,
  className,
}: KbEmptyStateProps) {
  return (
    <Empty className={cn("h-auto py-16", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon" className="size-9">
          <Icon className={cn("!size-4", TONE_STYLES[iconTone])} />
        </EmptyMedia>
        <EmptyTitle className="text-sm font-medium text-text-primary">
          {title}
        </EmptyTitle>
        {subtitle && (
          <EmptyDescription className="text-xs text-text-tertiary">
            {subtitle}
          </EmptyDescription>
        )}
      </EmptyHeader>
      {actions && (
        <EmptyContent className="flex-row flex-wrap justify-center gap-2">
          {actions}
        </EmptyContent>
      )}
    </Empty>
  );
}
