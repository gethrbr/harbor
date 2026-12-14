/**
 * How hard the agent thinks: a property in the box's row, only for an agent
 * whose CLI takes a level (Claude Code, Codex, Copilot; `composer-options.ts`).
 * It always names the level that runs: the one picked, else the agent's own
 * setting for the model (`shownEffort`). There is no "Default" (Roei, 2026-12-14).
 */
import { useRef, useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Check, Gauge } from "lucide-react";

import {
  COMPOSER_CONTROL,
  ControlCaret,
} from "@/components/km/threads/composer";
import { PopoverSurface } from "@/components/km/threads/composer-motion";
import { effortsFor } from "@/components/km/threads/composer-options";
import type { RunEffort } from "@/components/km/threads/model";
import { cn } from "@/lib/utils";

const EFFORT_WORDS: Record<RunEffort, { name: string; line: string }> = {
  low: { name: "Low", line: "Quick answers, less thinking." },
  medium: { name: "Medium", line: "The usual balance." },
  high: { name: "High", line: "Thinks longer before it acts." },
  xhigh: {
    name: "Extra high",
    line: "Thinks longer still, for hard problems.",
  },
  max: { name: "Max", line: "As much thinking as it can do. The slowest." },
};

function nameOf(choice: RunEffort): string {
  return EFFORT_WORDS[choice].name;
}

export function EffortPicker({
  vendor,
  effort,
  onEffort,
  disabled = false,
}: {
  vendor: string;
  /** The level that runs (`shownEffort`); null only for an agent with no levels. */
  effort: RunEffort | null;
  onEffort: (effort: RunEffort) => void;
  disabled?: boolean;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const levels = effortsFor(vendor);
  if (levels.length === 0 || effort === null) return null;
  const choices = levels;
  const choose = (choice: RunEffort): void => {
    onEffort(choice);
    setOpen(false);
  };
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        disabled={disabled}
        // The box's `/effort` opens it (`composer.tsx`).
        data-composer-picker="effort"
        aria-label={`How hard the agent thinks: ${nameOf(effort)}`}
        title="How hard the agent thinks (Cmd+Shift+.)"
        className={COMPOSER_CONTROL}
      >
        <Gauge aria-hidden />
        {nameOf(effort)}
        <ControlCaret />
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        side="bottom"
        className="w-[16rem] py-1"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          list.current?.focus();
        }}
      >
        <div
          ref={list}
          role="radiogroup"
          aria-label="How hard the agent thinks"
          tabIndex={-1}
          onKeyDown={(event) => {
            const at = choices.indexOf(effort);
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const by = event.key === "ArrowDown" ? 1 : -1;
              const next = choices[(at + by + choices.length) % choices.length];
              if (next) onEffort(next);
            } else if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setOpen(false);
            }
          }}
          className="flex flex-col px-1 outline-none"
        >
          {choices.map((choice) => {
            const on = choice === effort;
            return (
              <div
                key={choice}
                role="radio"
                aria-checked={on}
                aria-label={nameOf(choice)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") choose(choice);
                }}
                tabIndex={-1}
                onClick={() => choose(choice)}
                className={cn(
                  "flex cursor-default select-none items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-text-primary/[0.05]",
                  on && "bg-highlight",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium leading-5 text-text-primary">
                    {nameOf(choice)}
                  </span>
                  <span className="block text-xs leading-4 text-text-tertiary">
                    {EFFORT_WORDS[choice].line}
                  </span>
                </span>
                {on && (
                  <Check
                    aria-hidden
                    className="mt-1 size-3.5 flex-none text-text-secondary"
                  />
                )}
              </div>
            );
          })}
        </div>
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}
