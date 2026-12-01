import type { ReactNode } from "react";

import { RotateCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface LoadErrorProps {
  /** What failed to load, as it finishes "Couldn't load …": "agent sessions". */
  what: string;
  /** Refetch. Without it the card states the failure and offers nothing. */
  onRetry?: () => void;
  /** True while that refetch is in flight; the button waits instead of stacking calls. */
  retrying?: boolean;
  /** A second line when the cause has a known fix ("reconnect GitHub under Sources"). */
  hint?: ReactNode;
  /**
   * Drop the card's own border and fill, for a failure drawn inside a surface
   * that already has them (a table card, a settings section).
   */
  bare?: boolean;
  className?: string;
}

/**
 * What a screen shows when its read fails.
 *
 * It keeps a failure from falling through to the empty branch, where a 500
 * would draw "Inbox zero" or a blank table: a refusal drawn as an answer.
 * Branch on `isError` before the empty check and render this, so every screen
 * fails the same way.
 */
export function LoadError({
  what,
  onRetry,
  retrying = false,
  hint,
  bare = false,
  className,
}: LoadErrorProps) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-center gap-3 px-6 text-center",
        bare ? "py-8" : "rounded-2xl border border-border bg-card py-10",
        className,
      )}
    >
      <div className="space-y-1">
        <p className="text-sm text-text-secondary">
          Couldn&apos;t load {what}.
        </p>
        {hint ? <p className="text-xs text-text-tertiary">{hint}</p> : null}
      </div>
      {onRetry ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={onRetry}
          disabled={retrying}
        >
          <RotateCw className={cn(retrying && "animate-spin")} />
          Try again
        </Button>
      ) : null}
    </div>
  );
}
