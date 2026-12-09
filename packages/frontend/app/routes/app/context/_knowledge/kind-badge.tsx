import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

import { KIND_ICON, type BadgeKind } from "./kind-visuals";

interface KindBadgeProps {
  kind: BadgeKind;
  label: string;
  /** A per-row override of the kind's glyph (a URL source shows a link). */
  icon?: LucideIcon;
  className?: string;
  /**
   * For the word. `/knowledge` passes `sr-only md:not-sr-only`, so a phone
   * draws the glyph alone and a screen reader still hears the kind.
   */
  labelClassName?: string;
}

/**
 * A knowledge kind as a badge: tint, ink and glyph from `kind-visuals.ts`, on
 * the same `rounded-lg` corner as every other Badge.
 */
export function KindBadge({
  kind,
  label,
  icon,
  className,
  labelClassName,
}: KindBadgeProps): React.ReactElement {
  const Icon = icon ?? KIND_ICON[kind];
  return (
    <span
      className={cn(
        // Grey: colour is for what an action does, not for a row's kind
        // (KM_LOOK_SPEC.md). The glyph and the word tell kinds apart.
        "inline-flex h-5 items-center gap-1 rounded-lg bg-muted px-1.5 text-xs font-medium text-text-secondary",
        className,
      )}
    >
      <Icon className="size-3 shrink-0 text-text-tertiary" strokeWidth={2.2} />
      <span className={labelClassName}>{label}</span>
    </span>
  );
}
