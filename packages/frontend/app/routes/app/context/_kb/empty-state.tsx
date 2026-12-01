import type { LucideIcon } from "lucide-react";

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
  neutral: { ring: "bg-neutral-100", icon: "text-text-secondary" },
  emerald: {
    ring: "bg-[hsl(var(--certainty-green-text)/0.1)]",
    icon: "text-[hsl(var(--certainty-green-text))]",
  },
} as const;

export function KbEmptyState({
  icon: Icon,
  title,
  subtitle,
  iconTone = "neutral",
  actions,
  className,
}: KbEmptyStateProps) {
  const tone = TONE_STYLES[iconTone];

  return (
    <div
      className={cn(
        // `rounded-2xl` - the same corner the list surface carries, so an empty
        // list is visibly the same object as a full one rather than a different
        // component that happens to occupy the same slot.
        "rounded-2xl border border-border bg-card px-8 py-16 text-center",
        className,
      )}
    >
      <div className="flex flex-col items-center gap-3">
        <div className={cn("rounded-full p-3", tone.ring)}>
          <Icon className={cn("size-5", tone.icon)} />
        </div>
        <p className="text-sm font-medium text-text-primary">{title}</p>
        {subtitle && (
          <p className="max-w-sm text-xs text-text-tertiary">{subtitle}</p>
        )}
        {actions && (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
