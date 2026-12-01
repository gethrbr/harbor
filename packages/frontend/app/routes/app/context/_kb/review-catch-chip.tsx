// REVIEW_CATCH chip.
//
// "Caught N · 7d" - shown on rule rows and inside the
// matching drawers when the atom has prevented at least one mistake in the
// current window (default 7d). Hidden at count=0 so workspaces without a
// REVIEW_CATCH producer yet (most today) see no UI noise.
//
// Producer note: KGEvent.REVIEW_CATCH is fired by the PR-review hook. Until that hook
// ships, counts will be zero everywhere and this chip never renders.

import { Shield } from "lucide-react";

import {
  type ReviewCatchWindow,
  useReviewCatches,
} from "@/lib/api/context-overview";
import { cn } from "@/lib/utils";

interface ReviewCatchChipProps {
  conventionId?: string;
  window?: ReviewCatchWindow;
  className?: string;
}

/**
 * The count behind the chip.
 *
 * Exported because a self-hiding child cannot hide its own label. The
 * rule drawer rendered `<dt>Caught (7d)</dt><dd><ReviewCatchChip/></dd>`, and
 * since the chip returns null at zero - which its note above says is *every*
 * workspace today - every rule showed a Reach row with a heading and no value.
 * A caller that has to lay out around this needs the number, not the element.
 */
export function useReviewCatchCount({
  conventionId,
  window = "7d",
}: Omit<ReviewCatchChipProps, "className">): number {
  const { data } = useReviewCatches(window);

  if (conventionId) return data?.conventions[conventionId] ?? 0;
  return 0;
}

export function ReviewCatchChip({
  conventionId,
  window = "7d",
  className,
}: ReviewCatchChipProps) {
  const count = useReviewCatchCount({ conventionId, window });

  if (count === 0) return null;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--certainty-green-text)/0.3)] bg-[hsl(var(--certainty-green-text)/0.08)] px-2 py-0.5 text-xs font-medium text-[hsl(var(--certainty-green-text))]",
        className,
      )}
      title={`Prevented ${count} ${count === 1 ? "mistake" : "mistakes"} via PR-review hook in the last ${window === "7d" ? "7 days" : "30 days"}`}
    >
      <Shield className="size-3" />
      Caught {count} · {window}
    </span>
  );
}
