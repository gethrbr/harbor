// A count of rules that may be out of date, above the table.
//
// A band, not a badge on the row: a mark on a row is only seen by someone
// already looking at that row, while this sits above the table.
//
// It uses `chart-4`, the warning band, and not `sun`: `sun` means "served and
// never cited" on the same row, and one hue should carry one claim.

import { AlertTriangle } from "lucide-react";

export function MayBeStaleBanner({
  count,
  onShow,
}: {
  count: number;
  /** Clears the reader's narrowing and applies the flag lens. One navigation. */
  onShow: () => void;
}) {
  if (count === 0) return null;

  return (
    <div className="flex items-start gap-2 rounded-lg border border-chart-4/30 bg-chart-4/5 px-3 py-2.5 text-xs text-text-secondary">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-chart-4" />
      <p>
        <span className="font-medium text-text-primary">
          <span className="tabular-nums">{count}</span>{" "}
          {count === 1 ? "rule may" : "rules may"} be out of date.
        </span>{" "}
        {/* The evidence, in the sentence. "Something changed" with no cause
            is what teaches people to dismiss a band; the row's own receipt
            quotes the file and the commit, and this says which question the
            band is answering so the reader knows what they are about to read. */}
        A push deleted {count === 1 ? "a file it names" : "files they name"},
        and {count === 1 ? "it is" : "they are"} still being sent to your
        agents.
        {/* It does not say "we retired these": a rule can reach more than one
            repo, so one repo's deletion cannot prove its subject is gone. The
            band offers the look, the human makes the call. */}{" "}
        <button
          type="button"
          onClick={onShow}
          className="font-medium text-text-primary underline underline-offset-2"
        >
          Show {count === 1 ? "it" : "them"}
        </button>
      </p>
    </div>
  );
}
