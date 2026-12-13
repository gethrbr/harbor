/**
 * A list that could not be read: one plain line where the list would be,
 * what went wrong and the way out, with Retry beside it (2026-12-12 page
 * pass). Not a centred card: the toolbar stays, and a person sees at once
 * that the page is fine and only the read failed. Takes `LoadError`'s props,
 * so a list page swaps one for the other.
 */
import { CircleAlert } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function ListError({
  what,
  message,
  hint,
  onRetry,
  retrying = false,
  className,
}: {
  /** What failed to load, as it finishes "Couldn't load ...": "handoffs". */
  what?: string;
  /** The whole sentence, in place of "Couldn't load {what}." */
  message?: string;
  /** The known fix, after the sentence. */
  hint?: React.ReactNode;
  onRetry?: () => void;
  /** A read is on its way: Retry says so and waits. */
  retrying?: boolean;
  className?: string;
}): React.ReactElement {
  return (
    <div
      role="alert"
      className={cn(
        "flex min-h-11 items-center gap-2.5 px-6 py-2 text-xs text-text-secondary",
        className,
      )}
    >
      <CircleAlert
        aria-hidden
        className="size-4 flex-none text-status-warning"
      />
      <p className="min-w-0 flex-1">
        {message ?? `Couldn't load ${what ?? "this list"}.`}
        {hint ? <span className="text-text-tertiary"> {hint}</span> : null}
      </p>
      {onRetry && (
        <Button
          variant="secondary"
          size="sm"
          className="h-7 flex-none px-2.5 text-xs"
          aria-busy={retrying || undefined}
          disabled={retrying}
          onClick={onRetry}
        >
          {retrying ? "Retrying" : "Retry"}
        </Button>
      )}
    </div>
  );
}
