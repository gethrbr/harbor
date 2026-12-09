/**
 * Settings, Coding agents: the weekly anonymous usage count, on or off.
 *
 * The desktop app answers with the CLI's own `harbor telemetry status|on|off --json`,
 * so this switch and the terminal change one setting (`~/.harbor/telemetry.json`) the
 * same way. Off unless the person turns it on. In a plain browser the switch is off and
 * says to open the app.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { LockedHint } from "@/components/km/locked-hint";
import { useMainCapabilities } from "@/components/km/project-menu";
import { TerminalLine } from "@/components/km/terminal-line";
import { Switch } from "@/components/ui/switch";
import { RESTART_HARBOR, plainIpcText } from "@/lib/desktop-ipc";
import {
  SettingsRow,
  SettingsSection,
} from "@/routes/app/settings/_components/settings-primitives";

/** What `harbor telemetry status --json` reports, as the desktop app hands it over. */
export interface UsageCount {
  enabled: boolean;
  asked: boolean;
  blockedBy: "env" | "off" | "no-key" | null;
  envVariable: string | null;
  next: Record<string, unknown> | null;
  nextAt: string | null;
}

export type UsageReply =
  | { ok: true; usage: UsageCount }
  | { ok: false; error: string };

/** The two calls the desktop app's bridge adds for this switch. */
export interface UsageBridge {
  usageCount?(): Promise<UsageReply>;
  setUsageCount?(on: boolean): Promise<UsageReply>;
}

/** Where every field is explained. The CLI's question links the same page. */
export const USAGE_DOCS_URL =
  "https://github.com/gethrbr/harbor#what-harbor-sends";

export const USAGE_IN_APP_HINT =
  "Open the Harbor desktop app to change this, or run harbor telemetry in your terminal.";

const USAGE_KEY = ["settings", "usage-count"] as const;

function usageBridge(): UsageBridge | null {
  if (typeof window === "undefined") return null;
  return window.harbor ?? null;
}

/** Why the switch is off here, or null when it works. */
function useLockedWhy(): string | null {
  const capabilities = useMainCapabilities();
  const bridge = usageBridge();
  if (!bridge) return USAGE_IN_APP_HINT;
  if (
    !bridge.usageCount ||
    !bridge.setUsageCount ||
    capabilities === "failed"
  ) {
    return RESTART_HARBOR;
  }
  if (Array.isArray(capabilities) && !capabilities.includes("usageCount")) {
    return RESTART_HARBOR;
  }
  return null;
}

async function unwrap(reply: Promise<UsageReply>): Promise<UsageCount> {
  const answer = await reply;
  if (!answer.ok) throw new Error(answer.error);
  return answer.usage;
}

/** The line under the switch: what goes, or why nothing does. */
export function usageLine(usage: UsageCount | undefined): string {
  const fields =
    "Once a week: a random id, the Harbor version and OS, which agents are connected, and how many sessions Harbor helped. Nothing else.";
  if (!usage) return fields;
  if (usage.blockedBy === "env") {
    return `Off on this computer: ${usage.envVariable ?? "an environment variable"} is set, and that always wins.`;
  }
  if (usage.enabled && usage.blockedBy === "no-key") {
    return `${fields} This build has no address to send to yet, so nothing goes.`;
  }
  return fields;
}

export function UsageCountSettings(): React.ReactElement {
  const lockedWhy = useLockedWhy();
  const capabilities = useMainCapabilities();
  const queryClient = useQueryClient();

  const { data: usage, error } = useQuery({
    queryKey: USAGE_KEY,
    queryFn: () => {
      const read = usageBridge()?.usageCount;
      if (!read) throw new Error(RESTART_HARBOR);
      return unwrap(read());
    },
    enabled: lockedWhy === null && capabilities !== null,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const change = useMutation({
    mutationFn: (on: boolean) => {
      const set = usageBridge()?.setUsageCount;
      if (!set) throw new Error(RESTART_HARBOR);
      return unwrap(set(on));
    },
    onSuccess: (next) => {
      queryClient.setQueryData(USAGE_KEY, next);
      toast.success(
        next.enabled ? "Usage count on" : "Usage count off. Nothing is sent.",
      );
    },
    onError: (err) => {
      toast.error(
        plainIpcText(err instanceof Error ? err.message : String(err)) ||
          "Harbor could not change the usage count. Try again.",
      );
    },
  });

  const on = change.isPending ? change.variables : (usage?.enabled ?? false);
  const envWins = usage?.blockedBy === "env";
  const disabled =
    lockedWhy !== null || usage === undefined || envWins || change.isPending;
  const failed =
    error instanceof Error
      ? plainIpcText(error.message) ||
        "Harbor could not read the usage count. Run harbor telemetry status in your terminal."
      : null;

  return (
    <SettingsSection
      id="usage-count"
      title="Usage count"
      description="Helps Harbor know how many people use it. Off unless you turn it on."
    >
      <SettingsRow
        label="Send an anonymous weekly count"
        description={
          <>
            {failed ?? usageLine(usage)}{" "}
            <a
              href={USAGE_DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              What each field means
            </a>
          </>
        }
        control={(field) => (
          <LockedHint
            locked={lockedWhy !== null}
            hint={lockedWhy ?? ""}
            className="inline-flex"
          >
            <Switch
              {...field}
              checked={on && !envWins}
              disabled={disabled}
              onCheckedChange={(next) => change.mutate(next)}
            />
          </LockedHint>
        )}
      />
      <div className="px-4 py-3 sm:px-5">
        <TerminalLine
          command={on ? "harbor telemetry off" : "harbor telemetry on"}
        />
      </div>
    </SettingsSection>
  );
}
