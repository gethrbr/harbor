/**
 * How much of its plan the open agent has used, by the box: its fullest
 * window as a thin bar and a percent ("5h limit, 82%"). A click opens the
 * Limits view (`limits-view.tsx`): every installed agent and account, each
 * window as each last said on this computer, and the order Harbor moves a
 * chat in when one runs out. Nothing shows while the open agent has no reading.
 */
import { useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";

import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { agentAccountLabel, DEFAULT_ACCOUNT } from "./agent-accounts";
import { type RelayMode, useChatPrefs } from "./chat-prefs";
import { PopoverSurface } from "./composer-motion";
import { fullestLimit, meterLabel, percentOf } from "./limit-relay";
import { LimitBar, LimitsView } from "./limits-view";
import { agentName, type PlanLimit } from "./model";

export { LimitBar } from "./limits-view";

/**
 * What happens when the open agent runs out, in one sentence: "If Claude Code
 * runs out, Harbor asks, then moves the chat to Codex (then Cursor, Gemini CLI)."
 */
export function relaySentence(
  agent: string,
  order: readonly string[],
  mode: RelayMode,
): string {
  if (order.length === 0) {
    return `If ${agent} runs out, there is no other agent to move the chat to.`;
  }
  const how =
    mode === "auto"
      ? "Harbor moves the chat"
      : "Harbor asks, then moves the chat";
  const [next, ...rest] = order;
  const then = rest.length > 0 ? ` (then ${rest.join(", ")})` : "";
  return `If ${agent} runs out, ${how} to ${next}${then}.`;
}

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
  const { prefs } = useChatPrefs();
  const fullest = fullestLimit(limits);
  if (!fullest) return null;
  const percent = percentOf(fullest);
  const label = meterLabel(fullest.label);
  const order = prefs.relayOrder.filter(
    (each) => each !== vendor && installed.includes(each),
  );
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        aria-label={`${agentAccountLabel(vendor, account)}: ${percent}% of its ${fullest.label.toLowerCase()} used. What your agents have left`}
        className={cn(
          "inline-flex h-[26px] flex-none select-none items-center gap-1.5 rounded-md px-1.5 text-2xs tabular-nums text-text-tertiary outline-none",
          "hover:bg-text-primary/[0.06] hover:text-text-secondary data-[state=open]:bg-text-primary/[0.08]",
          KM_FOCUS,
        )}
      >
        {label}
        <LimitBar percent={percent} className="w-8" />
        {percent}%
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
        <div className="flex flex-col gap-3 border-t border-border bg-text-primary/[0.02] px-4 py-3">
          <p className="text-xs leading-relaxed text-text-secondary">
            {relaySentence(
              agentName(vendor),
              order.map(agentName),
              prefs.relayMode,
            )}
          </p>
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
