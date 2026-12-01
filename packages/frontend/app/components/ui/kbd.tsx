import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

/**
 * A key cap: the one place the web app decides what a keyboard shortcut looks
 * like.
 *
 * Before it, the web app drew key caps four ways: `rounded` boxes at 10px mono in the
 * shortcuts dialog, 11px boxes on /review and Notifications, and bare 10px
 * type in the action tooltips. All four sat under the 11px floor or off the
 * radius tiers, and each one read as a different kind of thing.
 *
 * Three variants, because the *shape* changes with where the cap sits, and
 * nothing else does:
 *
 * - `cap`: inline in a sentence, a footer hint or a shortcut list. The default.
 * - `badge`: a fixed-width cap in a row of numbered options, so `1` and `10`
 *   take the same slot. `tone="onSolid"` is the same cap on a filled button.
 * - `bare`: type only, for a cap inside something that is already the box (a
 *   tooltip, a button). A bordered cap nested in a bordered control is two
 *   boxes claiming one affordance.
 */

type KbdVariant = "cap" | "badge" | "bare";
type KbdTone = "default" | "onSolid";

interface KbdProps {
  readonly children: ReactNode;
  readonly variant?: KbdVariant;
  readonly tone?: KbdTone;
  readonly className?: string;
}

/** `font-sans` on purpose: a `<kbd>` defaults to monospace, and one letter in a
 *  different family beside a sentence reads as a typo, not a key. */
const BASE = "font-sans text-2xs leading-none";

/** The 4px `rounded` corner master's key caps had: a cap is smaller than a
 *  badge, and the 8px badge corner turns it into a pill. */
const BOX = "rounded border px-1";

const TONE: Record<KbdTone, string> = {
  default: "border-border bg-background/60 text-text-tertiary",
  onSolid: "border-background/30 bg-background/20 text-background",
};

export function Kbd({
  children,
  variant = "cap",
  tone = "default",
  className,
}: KbdProps): React.ReactElement {
  if (variant === "bare") {
    return (
      <kbd className={cn(BASE, "font-medium text-text-tertiary", className)}>
        {children}
      </kbd>
    );
  }
  return (
    <kbd
      className={cn(
        BASE,
        BOX,
        TONE[tone],
        variant === "badge"
          ? // `min-w-[1rem]` so a two-digit key widens the cap instead of
            // overflowing it, and the single-digit ones still line up.
            "inline-flex h-4 min-w-[1rem] shrink-0 items-center justify-center font-semibold"
          : "py-px font-medium",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
