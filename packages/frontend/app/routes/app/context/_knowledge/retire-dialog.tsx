// Retiring, with the cost stated.
//
// *"It is not a confirm dialog; it is a fact."*
//
// The difference is the whole design. "Are you sure?" asks a user to supply
// certainty they do not have, so they either click through every time or freeze.
// *"Served 22 times · cited 19 times · last used 2 hours ago"* hands them the
// evidence and lets them decide - and on the row this screen actually wants
// retired, the same sentence reads *"served 84 times, never changed an
// answer"*, which argues for the action rather than against it.
//
// Retire, never delete. The atom keeps its citation history, which is
// what will later let us show "you retired this and cite rate fell". Deleting
// would destroy the evidence that the retirement was a mistake.

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import type { RowUsage } from "./atom-usage-join";
import type { KnowledgeRow } from "./knowledge-rows";
import { formatLastUsed } from "./usage-cells";

export function RetireDialog({
  row,
  usage,
  windowLabel,
  isPending,
  onOpenChange,
  onConfirm,
}: {
  /** Null closes the dialog - the row IS the open state. */
  row: KnowledgeRow | null;
  usage: RowUsage | null;
  windowLabel: string;
  isPending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={row !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Archive this?</DialogTitle>
          <DialogDescription>
            It stops reaching agents. History is kept.
          </DialogDescription>
        </DialogHeader>

        {row && (
          <div className="flex flex-col gap-3">
            <p className="rounded-lg border border-border bg-card px-3 py-2.5 text-sm text-text-primary">
              {row.title}
            </p>

            {/* The fact, not the question. */}
            {usage?.state === "measured" ? (
              <p className="text-xs text-text-secondary">
                Served{" "}
                <span className="font-medium tabular-nums">{usage.served}</span>{" "}
                {usage.served === 1 ? "time" : "times"} · cited{" "}
                <span className="font-medium tabular-nums">{usage.cited}</span>{" "}
                {usage.cited === 1 ? "time" : "times"} · last used{" "}
                <span className="font-medium">
                  {formatLastUsed(usage.lastUsedAt)}
                </span>{" "}
                <span className="text-text-tertiary">
                  (over the last {windowLabel})
                </span>
              </p>
            ) : (
              // Never a fabricated zero. If we did not measure it, the
              // dialog says so - the alternative is inventing evidence for a
              // destructive action.
              <p className="text-xs text-text-tertiary">
                This one is not measured, so there are no usage numbers to
                weigh.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {/* Not red: an archive comes back from its toast's Undo. */}
          <Button variant="primary" onClick={onConfirm} disabled={isPending}>
            Archive
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
