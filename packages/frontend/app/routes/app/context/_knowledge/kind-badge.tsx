import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

import {
  KIND_ICON,
  KIND_TEXT,
  KIND_TINT,
  type BadgeKind,
} from "./kind-visuals";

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
        "inline-flex h-5 items-center gap-1 rounded-lg px-1.5 text-xs font-medium",
        KIND_TINT[kind],
        KIND_TEXT[kind],
        className,
      )}
    >
      <Icon className="size-3 shrink-0" strokeWidth={2.2} />
      <span className={labelClassName}>{label}</span>
    </span>
  );
}
