// The drawer verification body.
//
// Shared by the Convention and Fact detail drawers (each wraps it in its
// own <Section title="Verification">). Shows the current verification state.
// Visible-but-flagged: an overdue atom is still ACTIVE.

import { ShieldAlert, ShieldCheck } from "lucide-react";

import type { ContextAtomOwner } from "@/lib/api/conventions";
import { computeFreshness } from "@/lib/knowledge-freshness";
import { displayName } from "@/lib/utils/display-name";

interface VerificationSectionProps {
  lastReviewedAt: string | null;
  createdAt: string;
  category?: string | null;
  owner: ContextAtomOwner | null;
}

export function VerificationSection({
  lastReviewedAt,
  createdAt,
  category,
  owner,
}: VerificationSectionProps) {
  const f = computeFreshness({ lastReviewedAt, createdAt, category });
  const ownerName = owner ? displayName(owner) : null;

  return (
    // `text-status-warning` for the flag, not `text-chart-4`: that was an
    // orange at 2.3:1 as words, and orange is the one primary button's.
    <div className="flex min-h-7 items-center gap-3 text-xs">
      {f.state === "needs_review" ? (
        <span className="flex min-w-0 items-center gap-1.5 text-status-warning">
          <ShieldAlert className="size-3 shrink-0" />
          <span className="truncate">
            {f.explicitlyReviewed
              ? `Needs review · last verified ${f.ageDays}d ago`
              : `Needs review · unverified for ${f.ageDays}d`}
          </span>
        </span>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 text-text-secondary">
          <ShieldCheck className="size-3 shrink-0 text-[hsl(var(--certainty-green-text))]" />
          <span className="truncate">
            {f.explicitlyReviewed
              ? `Verified${ownerName ? ` by ${ownerName}` : ""} · ${f.ageDays}d ago`
              : `Current · added ${f.ageDays}d ago`}
          </span>
        </span>
      )}
    </div>
  );
}
