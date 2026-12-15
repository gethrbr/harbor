/**
 * Settings, Chats, "When an agent runs out": the order Harbor moves a chat in
 * when its agent runs out of its plan's usage, and whether it asks first.
 * Kept with the other chat prefs (`chat-prefs.ts`); every change applies at once.
 */
import { ChevronDown, ChevronUp } from "lucide-react";
import { toast } from "sonner";

import { KM_FOCUS } from "@/components/km/parts";
import {
  RELAY_MODES,
  type RelayMode,
  useChatPrefs,
} from "@/components/km/threads/chat-prefs";
import { agentName } from "@/components/km/threads/model";
import { useAgentCatalog } from "@/components/km/threads/model-picker";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

/** The mode choices: the select's words, and what the toast says after. */
export const RELAY_MODE_CHOICES: Readonly<
  Record<RelayMode, { label: string; said: string }>
> = {
  ask: {
    label: "Ask me first",
    said: "Harbor asks before it moves a chat",
  },
  auto: {
    label: "Move it by itself",
    said: "Harbor moves a chat by itself when its agent runs out",
  },
};

/** `order` with the agent at `index` moved one place by `by` (-1 up, 1 down). */
export function moved(
  order: readonly string[],
  index: number,
  by: -1 | 1,
): string[] {
  const to = index + by;
  const next = [...order];
  const item = next[index];
  const other = next[to];
  if (item === undefined || other === undefined) return next;
  next[index] = other;
  next[to] = item;
  return next;
}

const ARROW = cn(
  "inline-flex size-7 items-center justify-center rounded-md text-text-secondary outline-none transition-colors duration-press hover:bg-text-primary/[0.06] hover:text-text-primary disabled:pointer-events-none disabled:opacity-40 [&>svg]:size-3.5",
  KM_FOCUS,
);

export function RelaySettings(): React.ReactElement {
  const { prefs, set } = useChatPrefs();
  const catalog = useAgentCatalog();
  const installed = (id: string): boolean =>
    catalog.length === 0 ||
    catalog.some((entry) => entry.vendor === id && entry.installed);
  const order = prefs.relayOrder;

  const move = (index: number, by: -1 | 1): void => {
    const next = moved(order, index, by);
    set({ relayOrder: next });
    const name = agentName(next[index + by] ?? "");
    toast.success(`${name} is now number ${index + by + 1} in the order`);
  };

  return (
    <SettingsSection
      id="relay"
      title="When an agent runs out"
      description="When an agent hits its usage limit mid-chat, Harbor moves the chat to the next agent in this order, with the chat and your rules. It skips an agent that is not installed or has run out too."
    >
      <SettingsRow
        label="Move the chat"
        description="Ask me first shows one button in the chat. Move it by itself carries on with no click."
        control={(field) => (
          <Select
            value={prefs.relayMode}
            onValueChange={(value) => {
              const mode = RELAY_MODES.find((each) => each === value);
              if (!mode) return;
              set({ relayMode: mode });
              toast.success(RELAY_MODE_CHOICES[mode].said);
            }}
          >
            <SelectTrigger {...field} className="w-[220px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RELAY_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {RELAY_MODE_CHOICES[mode].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <ol aria-label="Relay order" className="divide-y divide-border">
        {order.map((vendor, index) => {
          const name = agentName(vendor);
          return (
            <SettingsRow
              key={vendor}
              as="li"
              label={`${index + 1}. ${name}`}
              description={
                installed(vendor)
                  ? undefined
                  : "Not installed, so it is skipped"
              }
              control={
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={`Move ${name} up`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                    className={ARROW}
                  >
                    <ChevronUp aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label={`Move ${name} down`}
                    disabled={index === order.length - 1}
                    onClick={() => move(index, 1)}
                    className={ARROW}
                  >
                    <ChevronDown aria-hidden />
                  </button>
                </div>
              }
            />
          );
        })}
      </ol>
    </SettingsSection>
  );
}
