/**
 * Whether a blocked command is on, said the same way on every row of the
 * Blocked commands page (Roei, 2026-12-09: "i dont understand whats on what
 * not"). One place, one form: a badge with one word. Blocking (red tint),
 * Holding (amber tint), Observing (grey), or Off (outlined, quiet). Roei,
 * 2026-12-09: badges, not dots. Red is only ever Block, because only Block
 * refuses on its own.
 *
 * A command that is on changes its mode from the same cell, as a small menu,
 * so the row never carries a three-part control next to a bare "Off".
 */
import { Check, ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type Guardrail,
  type GuardrailMode,
  useSetGuardrailMode,
} from "@/lib/api/guardrails";
import { cn } from "@/lib/utils";

interface ModeStatus {
  /** The state, in the row: "Blocking". */
  readonly word: string;
  /** The choice, in the menu: "Block". */
  readonly choice: string;
  /** What it does to an agent's call, in plain words. */
  readonly means: string;
  /** The badge's fill and text colour. */
  readonly badge: string;
}

export const MODE_STATUS: Readonly<Record<GuardrailMode, ModeStatus>> = {
  BLOCK: {
    word: "Blocking",
    choice: "Block",
    means: "Refuses it every time.",
    badge: "bg-status-danger/15 text-status-danger",
  },
  HOLD: {
    word: "Holding",
    choice: "Hold",
    means: "Stops it until a person says yes.",
    badge: "bg-status-warning/15 text-status-warning",
  },
  OBSERVE: {
    word: "Observing",
    choice: "Observe",
    means: "Only counts it. Nothing is refused.",
    badge: "bg-secondary text-text-secondary",
  },
};

/** Strongest first, the order the menu offers them. */
const MENU_ORDER: readonly GuardrailMode[] = ["BLOCK", "HOLD", "OBSERVE"];

const BADGE =
  "inline-flex h-5 min-w-0 max-w-full items-center rounded-md px-1.5 text-xs font-medium";

/**
 * The status as read: a badge with one word. `as` names another blocked
 * command that already covers this one ("Blocking, as git push -f").
 */
export function StatusText({
  mode,
  as = null,
}: {
  mode: GuardrailMode | null;
  as?: string | null;
}): React.ReactElement {
  if (!mode) {
    return (
      <span className={cn(BADGE, "border border-border text-text-tertiary")}>
        Off
      </span>
    );
  }
  const status = MODE_STATUS[mode];
  const words = as ? `${status.word}, as ${as}` : status.word;
  return (
    <span
      className={cn(BADGE, status.badge)}
      title={`${words}. ${status.means}`}
    >
      <span className="min-w-0 truncate">{words}</span>
    </span>
  );
}

/**
 * The status of a command that is on, as a menu: the same badge, and
 * pressing it offers Block, Hold and Observe with what each does.
 */
export function ModeMenu({
  guardrail,
  label,
}: {
  guardrail: Guardrail;
  /** What the menu is for, for screen readers: the command. */
  label: string;
}): React.ReactElement {
  const setMode = useSetGuardrailMode();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Mode for ${label}: ${MODE_STATUS[guardrail.mode].word}`}
          className="-ml-2 h-7 gap-1.5 px-2 hover:bg-accent"
        >
          <StatusText mode={guardrail.mode} />
          <ChevronDown
            aria-hidden="true"
            className="size-3 text-text-tertiary"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
          When an agent runs it
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {MENU_ORDER.map((mode) => {
          const current = mode === guardrail.mode;
          return (
            <DropdownMenuItem
              key={mode}
              aria-checked={current}
              role="menuitemradio"
              className={cn("items-start gap-2 py-1.5", current && "bg-accent")}
              onSelect={() => {
                if (!current)
                  setMode.mutate({ guardrailId: guardrail.id, mode });
              }}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-xs font-medium text-text-primary">
                  {MODE_STATUS[mode].choice}
                </span>
                <span className="text-xs text-text-tertiary">
                  {MODE_STATUS[mode].means}
                </span>
              </span>
              {current ? (
                <Check
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 flex-none text-text-secondary"
                />
              ) : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
