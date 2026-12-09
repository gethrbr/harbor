/**
 * Small pieces the setup screen shares: the state mark, the file chip and the
 * wording of counts. Sizes follow the eye-strain rules: body 14px, nothing
 * under 12px, colour only with an icon or a word beside it.
 */
import { AlertTriangle, CheckCircle2, Minus } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

import type { CellState } from "./setup-model";

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** "Used 12 times in 30 days", or null when Harbor does not know. */
export function usedLine(uses: number | null): string | null {
  if (uses === null) return null;
  if (uses === 0) return "Not used in 30 days";
  return `Used ${plural(uses, "time")} in 30 days`;
}

/**
 * An agent's use of one place: "Used 3 times here in 30 days", "Not used
 * here in 30 days", or null when Harbor does not know. The files for all
 * projects are read in every chat, so that row counts them all.
 */
export function hereLine(
  uses: number | null,
  everywhere: boolean,
): string | null {
  if (uses === null) return null;
  if (everywhere) return usedLine(uses);
  if (uses === 0) return "Not used here in 30 days";
  return `Used ${plural(uses, "time")} here in 30 days`;
}

/** Green for every rule, amber for a gap, grey for nothing to read. Always with words beside it. */
export function StateMark({
  state,
  className,
}: {
  state: CellState | "clear" | "missing";
  className?: string;
}): React.ReactElement {
  if (state === "all" || state === "clear") {
    return (
      <CheckCircle2
        aria-hidden
        className={cn("size-4 flex-none text-status-success", className)}
      />
    );
  }
  if (state === "gap" || state === "missing") {
    return (
      <AlertTriangle
        aria-hidden
        className={cn("size-4 flex-none text-status-warning", className)}
      />
    );
  }
  return (
    <Minus
      aria-hidden
      className={cn("size-4 flex-none text-text-tertiary", className)}
    />
  );
}

/** A file and its rule count: "CLAUDE.md 34". */
export function FileChip({
  name,
  count,
}: {
  name: string;
  count: number;
}): React.ReactElement {
  return (
    <Badge
      variant="outline"
      className="max-w-full gap-1.5 rounded-md border-border bg-muted px-2 py-0.5 text-[12px] font-medium text-text-secondary"
    >
      <span className="truncate" title={name}>
        {name}
      </span>
      <span className="tabular-nums text-text-tertiary">{count}</span>
    </Badge>
  );
}
