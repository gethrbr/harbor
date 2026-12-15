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
import { cn } from "@/lib/utils";

import { agentAccountLabel, DEFAULT_ACCOUNT } from "./agent-accounts";
import { useChatPrefs } from "./chat-prefs";
import { PopoverSurface } from "./composer-motion";
import { fullestLimit, meterLabel, percentOf } from "./limit-relay";
import { LimitBar, LimitsView } from "./limits-view";
import { agentName, type PlanLimit } from "./model";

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
        className="quiet-scrollbar max-h-[70vh] w-[22rem] overflow-y-auto px-4 py-3"
      >
        <h3 className="mb-2 text-xs font-medium text-text-primary">
          What your agents have left
        </h3>
        <LimitsView
          vendors={installed}
          chatId={chatId}
          first={{ vendor, account, limits }}
        />
        <div className="mt-2 border-t border-border pt-2.5 text-xs text-text-secondary">
          <p>When one runs out, move the chat to</p>
          <p className="mt-1 text-text-primary">
            {order.length > 0
              ? order.map(agentName).join(" › ")
              : "No other agent is installed"}
          </p>
          <p className="mt-1 text-2xs text-text-tertiary">
            {prefs.relayMode === "auto"
              ? "Harbor moves it by itself."
              : "Harbor asks you first."}
          </p>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onChangeOrder();
            }}
            className={cn(
              "-ml-2.5 mt-2.5 inline-flex h-7 items-center rounded-lg px-2.5 text-xs font-medium text-text-secondary outline-none transition-colors duration-press hover:bg-text-primary/[0.06] hover:text-text-primary",
              KM_FOCUS,
            )}
          >
            Change order
          </button>
        </div>
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}
