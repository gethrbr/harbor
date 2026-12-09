import { useEffect, useState } from "react";

import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useSpaceReach } from "@/lib/api/space-reach";
import { FACTS_NOUN } from "@/lib/edition-copy";

import {
  isMultiScopeComplete,
  MultiScopePicker,
  type MultiScopeValue,
} from "./multi-scope-picker";
import { ReachSentence } from "./reach-sentence";

/**
 * Shared bulk re-scope dialog. Rules and memories each wire their
 * own `useBulkRescope*` hook into `onApply`.
 *
 * This is the reach sentence. The scope is a SET, and the dialog states the
 * fleet arithmetic that set implies: *"applies to Platform and Frontend - 12 of
 * 46 repos"*, the delta when it widens, and - because a re-scope is a rewrite -
 * what it changes from now on.
 */
export function BulkRescopeDialog({
  open,
  onOpenChange,
  count,
  entityLabel,
  isPending,
  onApply,
  /**
   * `Fact` carries one target. Handing it the first of N would pick an
   * arbitrary one, so a multi-target pick is blocked while a single-target row
   * is selected, and the dialog says which.
   */
  singleTargetCount = 0,
  singleTargetLabel = FACTS_NOUN,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  count: number;
  entityLabel: string;
  isPending: boolean;
  onApply: (scope: MultiScopeValue) => void;
  singleTargetCount?: number;
  singleTargetLabel?: string;
}) {
  const [scope, setScope] = useState<MultiScopeValue>({
    scopeLevel: "WORKSPACE",
    spaceIds: [],
  });

  // Reset to WORKSPACE on every open so a previous selection doesn't leak into
  // the next bulk operation (which may target rows in a different Space).
  useEffect(() => {
    if (open) setScope({ scopeLevel: "WORKSPACE", spaceIds: [] });
  }, [open]);

  // Only while the dialog is open: the library route is the busiest in the app
  // and an overlay should not fetch just by existing.
  const { data: reach } = useSpaceReach(open);

  const blockedByMultiTarget =
    singleTargetCount > 0 && scope.spaceIds.length > 1;

  // Not gated on `isPending`: the Button's `loading` swallows the click and
  // keeps its colour, where `disabled` would grey it out mid-write.
  const canApply =
    count > 0 && isMultiScopeComplete(scope) && !blockedByMultiTarget;

  const handleApply = () => {
    if (!canApply) return;
    onApply(scope);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Re-scope {count} {entityLabel}
            {count === 1 ? "" : "s"}
          </DialogTitle>
          <DialogDescription>
            Choose the Spaces these {entityLabel}s apply to. Rows already at the
            chosen scope are skipped.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 py-2">
          <MultiScopePicker
            value={scope}
            onChange={setScope}
            disabled={isPending}
          />

          <ReachSentence value={scope} data={reach} />

          {blockedByMultiTarget && (
            <p className="text-xs text-status-warning">
              {singleTargetCount} selected {singleTargetLabel} can only carry
              one Space. Pick a single Space, or deselect{" "}
              {singleTargetCount === 1 ? "it" : "them"} to target several.
            </p>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="secondary"
            onClick={() => onOpenChange(false)}
            disabled={isPending}
          >
            Cancel
          </Button>
          <Button
            variant="default"
            onClick={handleApply}
            disabled={!canApply || isPending}
          >
            {isPending && <Loader2 className="animate-spin" />}
            Apply to {count}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
