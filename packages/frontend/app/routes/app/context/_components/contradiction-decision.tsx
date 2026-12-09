import { AlertTriangle } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { ContradictionCandidate } from "@/lib/api/recommendations";
import { UNNAMED_PERSON } from "@/lib/edition-copy";
import { useWorkspaceStore } from "@/stores/workspaces";

/**
 * Shown when the reviewer's edited wording collides with a live rule, since
 * the capture-time check only covers the original text.
 *
 * stays open, so the reviewer can reword until the collision clears. A cancel
 * that dismissed would suppress the body. It renders only on WARN or BLOCK;
 * POTENTIAL candidates never reach here.
 */
export function ContradictionDecision({
  candidate,
  busy,
  onSupersede,
  onRoute,
  onCancel,
}: {
  candidate: ContradictionCandidate;
  busy: boolean;
  onSupersede: () => void;
  /** Hand the clash to the rule's owner; absent in the one-person local edition. */
  onRoute?: () => void;
  onCancel: () => void;
}) {
  // Read straight from the store rather than taking a `personById` prop the way
  // `conflict-card` does: that card renders a whole inbox and builds the map
  // once for all of it, while at most ONE of these is on screen at a time (only
  // the expanded, edited row can be interrupted). A prop-drilled map through 80
  // queue rows to serve one lookup is the wrong trade in the other direction.
  const people = useWorkspaceStore((s) => s.activeWorkspace?.people);
  const ownerName = candidate.ownerId
    ? (people?.find((m) => m.user.id === candidate.ownerId)?.user.name ?? null)
    : null;

  return (
    <div
      // `role="alert"` rather than a dialog: this interrupts a commit already in
      // flight, it does not open a new task. A modal here would also trap focus
      // away from the editor the reviewer needs in order to fix the collision.
      role="alert"
      data-testid="contradiction-decision"
      className="mt-3 rounded-lg border border-status-warning/40 bg-card p-3"
    >
      <div className="mb-2 flex items-center gap-2 text-xs">
        <AlertTriangle className="size-3 shrink-0 text-status-warning" />
        <span className="font-medium text-text-secondary">
          {candidate.ownerLocked
            ? "Contradicts a rule only its owner can change"
            : "Contradicts a rule that is live right now"}
        </span>
      </div>

      <p className="text-sm text-text-primary">{candidate.body}</p>

      <p className="mt-1 text-xs text-text-tertiary">
        {stewardshipLabel(candidate, ownerName)}
      </p>

      <p className="mt-1.5 text-xs text-text-secondary">
        {footprintSentence(candidate.reportingSessions)}
      </p>

      <div className="mt-3 flex flex-wrap gap-2">
        {/* Not primary, though it is the button the reviewer came to press:
            superseding retires somebody else's live rule, and a primary
            version of that is the rubber stamp this surface slows down. */}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={onSupersede}
        >
          Approve and replace
        </Button>
        {/* Routing to another person is a team's step; the local edition has
            one person, who is the owner, so it passes no `onRoute`. */}
        {onRoute && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onRoute}
          >
            {ownerName ? `Route to ${ownerName}` : "Route to the owner"}
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={onCancel}
        >
          Not now
        </Button>
      </div>
    </div>
  );
}

/**
 * Say what the system actually knows. There is no certification field, so
 * the label says "owner-locked" (`ownerId !== null && !autoProvisional`), the
 * predicate `conflict-adjudicator.ts` rung 1 reads, and which is why this rule
 * routes instead of being auto-superseded.
 */
function stewardshipLabel(
  candidate: ContradictionCandidate,
  ownerName: string | null | undefined,
): string {
  const parts = [
    candidate.ownerLocked
      ? `owned by ${ownerName ?? UNNAMED_PERSON}`
      : ownerName
        ? `added by ${ownerName}`
        : "no owner on record",
  ];
  if (candidate.createdAt) {
    parts.push(new Date(candidate.createdAt).toLocaleDateString());
  }
  return parts.join(" · ");
}

/**
 * Never a consequence without its denominator, and never a zero we did
 * not measure.
 *
 * "12" alone is unreadable: it means one thing in a workspace that ran 20
 * sessions and another in one that ran 2,000. And the population is *reporting*
 * sessions - a `session_citations` row exists only where the session closed and
 * filed a report - so the sentence says which population it is quoting rather
 * than letting "sessions" be read as all of them.
 */
function footprintSentence(
  reporting: ContradictionCandidate["reportingSessions"],
): string {
  if (!reporting) {
    // A dash, not a `0`. This workspace has filed no session reports in the
    // window, which is where every design partner starts - and "0 of 0" would
    // read as "this rule reached nobody" rather than "we have not looked".
    return "Usage not measured yet. No sessions here have reported back.";
  }
  const { served, total } = reporting;
  if (served === 0) {
    return `Served in 0 of ${total} reporting session${total === 1 ? "" : "s"}, so approving corrects nobody.`;
  }
  return `${served} of ${total} reporting session${
    total === 1 ? "" : "s"
  } ${served === 1 ? "was" : "were"} served the old rule, so approving corrects ${
    served === 1 ? "it" : "them"
  } on the next turn.`;
}
