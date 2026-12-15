/**
 * How much of its plan the open agent has used, by the box: its fullest
 * window as a thin bar and a percent ("5h limit, 82%"). A click opens what
 * every installed agent has left, as each last said on this computer, and
 * the order Harbor moves a chat in when one runs out. Nothing shows while the
 * open agent has no reading.
 */
import { useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { useChatPrefs } from "./chat-prefs";
import { PopoverSurface } from "./composer-motion";
import { clockOf, fullestLimit, meterLabel, percentOf } from "./limit-relay";
import { useLivePlans } from "./live-plan";
import { agentIdOf, agentName, currentLimits, type PlanLimit } from "./model";

/** A thin grey bar, filled to `percent`. */
export function LimitBar({
  percent,
  className,
}: {
  percent: number;
  className?: string;
}): React.ReactElement {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-block h-1 w-10 flex-none overflow-hidden rounded-full bg-text-primary/10",
        className,
      )}
    >
      <span
        className="absolute inset-y-0 left-0 rounded-full bg-text-secondary"
        style={{ width: `${percent}%` }}
      />
    </span>
  );
}

/** "82% · 4:40 PM", or "82%" with no reset known. */
export function readingWords(limit: PlanLimit): string {
  const percent = `${percentOf(limit)}%`;
  return limit.resetsAt ? `${percent} · ${clockOf(limit.resetsAt)}` : percent;
}

function AgentRow({
  vendor,
  limit,
}: {
  vendor: string;
  limit: PlanLimit | null;
}): React.ReactElement {
  const id = agentIdOf(vendor);
  return (
    <li className="flex items-center gap-2.5 py-1 text-xs">
      <span className="flex min-w-0 flex-1 items-center gap-2 text-text-primary">
        {id && <AgentLogo id={id} size={14} />}
        <span className="truncate">{agentName(vendor)}</span>
      </span>
      {limit ? (
        <>
          <LimitBar percent={percentOf(limit)} />
          <span
            title={`${limit.label}: ${percentOf(limit)}% used`}
            className="w-[6.5rem] flex-none text-right tabular-nums text-text-secondary"
          >
            {readingWords(limit)}
          </span>
        </>
      ) : (
        <span className="flex-none text-text-tertiary">No reading yet</span>
      )}
    </li>
  );
}

export function LimitMeter({
  vendor,
  limits,
  installed,
  onChangeOrder,
}: {
  /** The agent the box writes to. */
  vendor: string;
  /** Its windows that still say something now (`currentLimits`). */
  limits: readonly PlanLimit[];
  /** The agents installed on this computer, in the app's order. */
  installed: readonly string[];
  /** "Change order": Settings, Chats. */
  onChangeOrder: () => void;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const { prefs } = useChatPrefs();
  const readings = useLivePlans(installed);
  const fullest = fullestLimit(limits);
  if (!fullest) return null;
  const percent = percentOf(fullest);
  const label = meterLabel(fullest.label);
  const rowOf = (each: string): PlanLimit | null =>
    each === vendor
      ? fullest
      : fullestLimit(currentLimits({ limits: readings.get(each)?.limits }));
  const order = prefs.relayOrder.filter(
    (each) => each !== vendor && installed.includes(each),
  );
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        aria-label={`${agentName(vendor)}: ${percent}% of its ${fullest.label.toLowerCase()} used. What your agents have left`}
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
        side="top"
        align="end"
        className="w-[20rem] px-4 py-3"
      >
        <h3 className="text-xs font-medium text-text-primary">
          What your agents have left
        </h3>
        <ul className="mt-1.5 flex flex-col">
          {installed.map((each) => (
            <AgentRow key={each} vendor={each} limit={rowOf(each)} />
          ))}
        </ul>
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
              "mt-2.5 inline-flex h-7 items-center rounded-lg px-2.5 text-xs font-medium text-text-secondary outline-none transition-colors duration-press hover:bg-text-primary/[0.06] hover:text-text-primary",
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
