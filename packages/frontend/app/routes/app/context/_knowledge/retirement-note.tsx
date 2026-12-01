/**
 * The retirement receipt, on the row it is about.
 *
 * It tells the reader the cause and evidence for a rule leaving recall, so an
 * auto-retired rule does not look like one archived by hand.
 *
 * There are two outcomes, `retired` and `proposed`. A rule bound to several
 * repos cannot be proven gone by one repo's deletion, so `proposed` is common
 * and the note renders for it too.
 */
import { AlertTriangle, Undo2 } from "lucide-react";
import { Link } from "react-router";

import { ARCHIVED_BY_PERSON } from "@/lib/edition-copy";

import type { AtomRetirement } from "../../../../lib/api/retirements";

/**
 * How many sessions cited the rule - or that we never measured.
 *
 * A null count is "not measured", never `0`: a `?? 0` here would claim the
 * rule was never cited when citations were simply not recorded, and the
 * unmeasured case is common.
 */
function citationSentence(count: number | null): string {
  if (count === null) return "citations not measured";
  if (count === 0) return "never cited";
  return `cited in ${count} ${count === 1 ? "session" : "sessions"}`;
}

/**
 * The headline, derived from the cause. Causes include human acts as well as
 * machine ones, so "automatically" is not a safe default.
 *
 * The `cause` vocabulary is a growing string union on the wire, so there is a
 * default, and it is the generic one that guesses nothing about who acted.
 */
function headlineFor(
  cause: string,
  retired: boolean,
  signalKind: string,
): string {
  if (!retired) return "May be out of date";
  // A person's own correction replaced it at capture. Neither "archived by
  // hand" nor "automatically" is true; the evidence names the person.
  if (cause === "supersession" && signalKind === "person_correction") {
    return "Replaced by a correction";
  }
  // A newer rule took its place under Harbor's own policy. The evidence names
  // whose agent wrote the newer rule, and Restore is the person's say.
  if (cause === "supersession" && signalKind === "newest_rule") {
    return "Replaced by a newer rule";
  }
  switch (cause) {
    case "human":
      return ARCHIVED_BY_PERSON;
    case "expiry":
      return "Expired";
    case "cap":
      return "Evicted by the rule limit";
    case "retention":
      return "Aged out of the retention window";
    case "decay":
      return "Faded from lookups";
    // Its own headline: the evidence beside it names a setting the reader's
    // workspace turned on, which is different news from a generic automatic
    // retirement.
    case "unused":
      return "Archived for no use";
    case "subject-death":
    case "supersession":
    case "revert":
    case "mirror-heal":
    case "reconcile":
      return "Archived automatically";
    default:
      // Includes `unspecified`, which is a real value: the act happened and its
      // reason did not reach the ledger. Saying "automatically" here would be
      // asserting agency we do not have.
      return "No longer reaches agents";
  }
}

export function RetirementNote({
  receipt,
  onRestore,
}: {
  receipt: AtomRetirement | undefined;
  /** Absent when the reader cannot manage this row - the note still renders. */
  onRestore?: (() => void) | undefined;
}) {
  if (!receipt) return null;

  const retired = receipt.outcome === "retired";
  // A supersession's `signalRef` is the rule that won, not a commit, so it
  // links to the new rule rather than showing a sha chip.
  const replacedBy =
    receipt.cause === "supersession" ? receipt.signalRef : null;
  const commitRef = replacedBy ? null : receipt.signalRef;

  return (
    <p className="mt-1 flex items-start gap-1.5 text-xs text-text-tertiary">
      {retired ? (
        <Undo2 className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      ) : (
        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      )}
      <span>
        <span className="font-medium text-text-secondary">
          {headlineFor(receipt.cause, retired, receipt.signalKind)}
        </span>
        {": "}
        {/* The evidence sentence verbatim: it was copied at decision time so a
            later push cannot rewrite it. */}
        {receipt.evidence}{" "}
        <span className="whitespace-nowrap">
          ({citationSentence(receipt.citationCount)}
        </span>
        {commitRef ? (
          <>
            {", "}
            <code className="font-mono text-[11px]">
              {commitRef.slice(0, 7)}
            </code>
          </>
        ) : null}
        {")"}
        {replacedBy ? (
          <Link
            to={`/knowledge?edit=${encodeURIComponent(replacedBy)}`}
            data-row-action
            className="ml-1.5 font-medium text-text-secondary underline-offset-2 hover:underline"
          >
            Open the rule that replaced it
          </Link>
        ) : null}
        {retired && onRestore ? (
          <button
            type="button"
            data-row-action
            onClick={onRestore}
            className="ml-1.5 font-medium text-text-secondary underline-offset-2 hover:underline"
          >
            Restore
          </button>
        ) : null}
      </span>
    </p>
  );
}
