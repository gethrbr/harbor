/**
 * `/settings/agents`: the agents on this machine, and whether Harbor is set up in each.
 *
 * The local edition has no account menu, so this is a settings page.
 */

import { LocalAgentsSettings } from "@/components/account/local-agents-settings";
import { HarborHealth } from "@/routes/app/settings/_components/harbor-health";
import { SettingsPage } from "@/routes/app/settings/_components/settings-primitives";
import { UsageCountSettings } from "@/routes/app/settings/_components/usage-count";

export function meta() {
  return [{ title: "Coding agents | Harbor" }];
}

export default function CodingAgentsSettings(): React.ReactElement {
  return (
    <SettingsPage
      title="Coding agents"
      description="The agents on this machine, and whether Harbor is set up in each: its hooks and tools are in the agent's config."
    >
      {/* `harbor doctor`: is it actually working? */}
      <HarborHealth />
      <LocalAgentsSettings />
      {/* `harbor telemetry`: the opt-in weekly anonymous count. */}
      <UsageCountSettings />
    </SettingsPage>
  );
}
