// The advice shown above the "never sent" filter.
//
// It argues against the obvious action: a rule nobody was shown is untested,
// not dead weight (`sortByUsage` ranks served-but-never-cited rows above
// never-sent ones for that reason). Widening the window is the cheap move, so
// it goes first.
//
// The empty reading is a different sentence, not a smaller version of the full
// one: the list and the number that links to it come from different tables, so
// zero rows is an ordinary outcome and must not read as a broken filter.

import type { AtomUsageWindow } from "@/lib/api/context-overview";

import { WINDOW_LABELS } from "./measurement-header";

/**
 * Shown while `?usage=NEVER_SENT` is on.
 *
 * @param matched Rows on the narrowed list. Zero is a good outcome (the
 * measured corpus is covered) and can sit beside a non-zero count elsewhere
 * that is counted from different records.
 * @param truncated The usage payload could not be read to the end, so an atom
 * whose observations sit in the unread tail looks like one that has none.
 */
export function NeverSentNotice({
  window,
  matched,
  truncated,
}: {
  window: AtomUsageWindow;
  matched: number;
  truncated: boolean;
}) {
  const range = WINDOW_LABELS[window];

  return (
    <div className="mt-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
      {matched === 0 ? (
        <p className="max-w-[86ch] text-xs leading-relaxed text-text-tertiary">
          <span className="text-text-secondary">
            Nothing here, which is the good outcome:
          </span>{" "}
          every rule we can measure reached an agent at least once in the last{" "}
          {range}. If a bigger number brought you here, that one is counted from
          different records.
        </p>
      ) : (
        <p className="max-w-[86ch] text-xs leading-relaxed text-text-tertiary">
          <span className="text-text-secondary">
            Nothing matched these to a task in the last {range}, so no agent saw
            them.
          </span>{" "}
          That makes them untested, not dead: a rule nobody was shown never got
          the chance to be used. Widen the window above before you archive
          anything. What is still on this list at 90 days has not reached an
          agent in a quarter, and two causes are worth ruling out first: it is
          filed in a Space nobody worked in, or it is worded so nothing ever
          retrieves it.
        </p>
      )}
      {truncated && (
        <p className="mt-1.5 max-w-[86ch] text-xs leading-relaxed text-status-warning">
          This workspace has more measured rules than we can read in one pass,
          so some rows below were sent and we could not see it. Treat the list
          as a starting point rather than a verdict.
        </p>
      )}
    </div>
  );
}
