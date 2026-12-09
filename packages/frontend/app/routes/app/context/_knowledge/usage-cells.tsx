// `SERVED · CITED · LAST USED`.
//
// Two rules that were both served 84 times can differ: one may be the
// most-cited in the workspace and the other may never have changed an answer.
// These three cells show that difference.

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { isDeadWeight } from "./atom-usage-join";
import type { RowUsage, UnmeasuredReason } from "./atom-usage-join";

/**
 * Compact relative age.
 *
 * `never` is reserved for a row that was actually measured, where "never
 * cited" is a result rather than an assertion. Every unmeasured row gets a
 * dash instead.
 */
export function formatLastUsed(iso: string | null): string {
  if (!iso) return "never";
  return formatAge(iso);
}

/** How long ago, compact: `40m`, `5h`, `12d`. The Added column reads it too. */
export function formatAge(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "Unknown";

  const minutes = Math.max(0, Math.round((Date.now() - then) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * Why a row has no numbers - one sentence per cause, and each names the
 * mechanism rather than apologising for the gap.
 */
const UNMEASURED_REASON: Record<UnmeasuredReason, string> = {
  source:
    "Documents are not measured. What agents get is the knowledge taken from this, and those rows carry their own numbers.",
  "always-on":
    "Always-on rules are sent on every session by design, so counting them would rank them dead for being unconditional. Unmeasured, not unused.",
  "not-yet-joined":
    "Added since the last measurement. Usage is written after a session ends, so this will carry numbers once it has been sent to an agent.",
  "no-observation":
    "It was not sent to an agent in this window. Try a wider window before reading it as unused.",
  "how-to":
    "A how-to counts how often agents opened and used it since it was made, not by window. Its page shows the numbers.",
};

/**
 * The three cells.
 *
 * An unmeasured row renders a dash, never `0`: a dash says "we did not count
 * this", a zero says "we counted, and nobody used it".
 *
 * The `Cited` cell is a pair, `3 of 51`: served counts every serve, but only
 * serves in sessions that reported back could be cited. When nothing was
 * citable it shows a dash, since a rate over an empty denominator is
 * unanswerable rather than zero.
 */
export function UsageCells({ usage }: { usage: RowUsage }) {
  if (usage.state === "unmeasured") {
    // A tooltip per cell: Radix's `Slot` clones its child to attach the ref and
    // hover handlers, and a Fragment of three `<td>`s takes neither.
    const reason = UNMEASURED_REASON[usage.reason];
    return (
      <TooltipProvider delayDuration={200}>
        <UnmeasuredCell reason={reason} />
        <UnmeasuredCell reason={reason} />
        <UnmeasuredCell reason={reason} />
      </TooltipProvider>
    );
  }

  const citable = usage.citableServed;

  return (
    <>
      <UsageCell>{usage.served.toLocaleString()}</UsageCell>
      {/* Zero citations is the signal the screen exists for, so it is the one
          number that changes weight - muted, because it is an absence. */}
      <UsageCell muted={citable === 0 || usage.cited === 0}>
        {citable === 0 ? (
          <span title="None of these could be cited. Those sessions reported nothing back.">
            None
          </span>
        ) : (
          `${usage.cited.toLocaleString()} of ${citable.toLocaleString()}`
        )}
      </UsageCell>
      {/* `never` only where a citation was possible. On a row whose every
          serve went to a non-reporting session, "never" would be a claim about
          agents nobody asked. */}
      <UsageCell muted>
        {citable === 0 ? "None" : formatLastUsed(usage.lastUsedAt)}
      </UsageCell>
    </>
  );
}

/**
 * One ` - `, with the reason attached to the dash itself.
 *
 * The trigger is the inner `<span>`, not the `<td>`: the row underneath opens
 * the drawer on click, so a hover zone as wide as the cell would compete with
 * it. The span carries its own padding, which makes a one-character target
 * hoverable.
 */
function UnmeasuredCell({ reason }: { reason: string }) {
  return (
    <UsageCell>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* `-mr-1.5` cancels the right padding so the dash still lands on
              the column's right edge - a hover zone must not cost alignment
              with the numbers this column holds on other rows. */}
          <span className="-mr-1.5 inline-block cursor-help whitespace-nowrap px-1.5 text-text-tertiary/50">
            Not tracked
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-[260px]">{reason}</TooltipContent>
      </Tooltip>
    </UsageCell>
  );
}

/**
 * The cell is `align-middle` with no width of its own: the table's
 * `<colgroup>` is the one place a column's width is stated.
 */
/**
 * The usage columns hide below `md`, so the item's sentence gets the width on a
 * narrow screen. One class serves the head, every cell and the skeleton, so a
 * column never hides in one and not the others. The `<col>`s in `knowledge.tsx`
 * carry the `table-column` twin.
 */
export const USAGE_COLUMN = "hidden md:table-cell";

function UsageCell({
  children,
  muted,
}: {
  children: React.ReactNode;
  muted?: boolean;
}) {
  return (
    <td
      className={cn(
        USAGE_COLUMN,
        "py-0 pr-4 text-right align-middle text-xs tabular-nums",
        muted ? "text-text-tertiary" : "text-text-secondary",
      )}
    >
      {children}
    </td>
  );
}

/**
 * The per-row explanation, e.g. "Served 84 times, never changed an answer",
 * with an Archive action.
 *
 * It renders only for a row that was served and never cited, the one case where
 * the number justifies an action. The count is `citableServed`: "never changed
 * an answer" is a claim about sessions that could have reported back. The
 * threshold is `isDeadWeight` in `atom-usage-join.ts`, beside the filters,
 * because how much silence is a verdict belongs to the measurement.
 */
export function DeadWeightNote({
  usage,
  windowLabel,
  onRetire,
}: {
  usage: RowUsage;
  windowLabel: string;
  onRetire?: () => void;
}) {
  // See `MIN_CITABLE_SERVES_FOR_ADVICE` for why "served and not cited" alone
  // is not enough to say out loud.
  if (!isDeadWeight(usage)) return null;

  return (
    <p className="mt-1 text-xs text-text-tertiary">
      Served <span className="tabular-nums">{usage.citableServed}</span>{" "}
      {usage.citableServed === 1 ? "time" : "times"} in the last {windowLabel}{" "}
      in sessions that reported back, never changed an answer.
      {onRetire && (
        // The one sun mark on this screen: `--sun` means a rule cited zero
        // times and the archive gesture, and this button is both. It uses
        // `--sun-text`, since the plain token does not clear 4.5:1 on the canvas.
        // It is not on the `Cited` cell: a number grid full of orange would
        // mark nothing. One sun per affected row, on the gesture, stays a signal.
        <button
          type="button"
          data-row-action
          onClick={onRetire}
          className="ml-1.5 font-medium text-sun-text underline-offset-2 hover:underline"
        >
          Archive
        </button>
      )}
    </p>
  );
}
