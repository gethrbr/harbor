/**
 * How much of its plan the open agent has used, by the box: each window it
 * reports, short, with a thin bar and a percent ("5h 20% · Week 18%"). A click opens the
 * Limits view (`limits-view.tsx`): each installed agent and account that has a
 * reading, each window as it last said on this computer, and the button to
 * accounts and order. Nothing shows while the open agent has no reading.
 */
import { useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { agentAccountLabel, DEFAULT_ACCOUNT } from "./agent-accounts";
import { PopoverSurface } from "./composer-motion";
import {
  fullestLimit,
  percentOf,
  shortestFirst,
  shortLabel,
} from "./limit-relay";
import { LimitBar, LimitsView } from "./limits-view";
import { type PlanLimit } from "./model";

export { LimitBar } from "./limits-view";

export function LimitMeter({
  vendor,
  account = DEFAULT_ACCOUNT,
  limits,
  installed,
  onChangeOrder,
  chatId = null,
}: {
  /** The agent the box writes to. */
  vendor: string;
  /** The account it runs on in this chat. */
  account?: string;
  /** The open chat: its terminal signs in to a new account. */
  chatId?: string | null;
  /** Its windows that still say something now (`currentLimits`). */
  limits: readonly PlanLimit[];
  /** The agents installed on this computer, in the app's order. */
  installed: readonly string[];
  /** "Change order": Settings, Chats. */
  onChangeOrder: () => void;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const fullest = fullestLimit(limits);
  if (!fullest) return null;
  // Every window the agent reports, side by side and short: "5h 20% · Week 18%".
  const windows = shortestFirst(limits).map((limit) => ({
    key: limit.label,
    label: shortLabel(limit.label),
    percent: percentOf(limit),
  }));
  const said = shortestFirst(limits)
    .map((limit) => `${percentOf(limit)}% of its ${limit.label.toLowerCase()}`)
    .join(", ");
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        aria-label={`${agentAccountLabel(vendor, account)}: ${said} used. What your agents have left`}
        className={cn(
          "inline-flex h-[26px] flex-none select-none items-center gap-1.5 rounded-md px-1.5 text-2xs tabular-nums text-text-tertiary outline-none",
          "hover:bg-text-primary/[0.06] hover:text-text-secondary data-[state=open]:bg-text-primary/[0.08]",
          // Focus is a fill, never a white outline (founder, 12-15).
          "focus-visible:bg-text-primary/[0.06]",
        )}
      >
        {windows.map((window, index) => (
          <span key={window.key} className="inline-flex items-center gap-1">
            {index > 0 && <span className="text-text-quaternary">·</span>}
            {window.label}
            <LimitBar percent={window.percent} className="w-5" />
            {window.percent}%
          </span>
        ))}
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        // Focus stays on the meter: the first button with a ring on open read as picked.
        onOpenAutoFocus={(event) => event.preventDefault()}
        side="top"
        align="end"
        className="quiet-scrollbar max-h-[70vh] w-[20rem] overflow-y-auto p-0"
      >
        <div className="px-4 pb-4 pt-3.5">
          <h3 className="mb-3.5 text-2xs font-medium uppercase tracking-wide text-text-tertiary">
            Usage
          </h3>
          <LimitsView
            vendors={installed}
            chatId={chatId}
            compact
            first={{ vendor, account, limits }}
          />
        </div>
        <div className="flex border-t border-border bg-text-primary/[0.02] px-4 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => {
              setOpen(false);
              onChangeOrder();
            }}
          >
            Accounts and order
          </Button>
        </div>
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}
