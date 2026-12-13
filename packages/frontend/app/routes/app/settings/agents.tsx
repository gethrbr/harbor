/**
 * `/settings/agents`: the agents on this machine, and whether Harbor is set up in each.
 *
 * The local edition has no account menu, so this is a settings page.
 */

import { LocalAgentsSettings } from "@/components/account/local-agents-settings";
import { HarborHealth } from "@/routes/app/settings/_components/harbor-health";
import { SettingsPage } from "@/routes/app/settings/_components/settings-primitives";
import { UsageCountSettings } from "@/routes/app/settings/_components/usage-count";
import { WhatHarborSends } from "@/routes/app/settings/_components/what-harbor-sends";

export function meta() {
  return [{ title: "Coding agents | Harbor" }];
}

export default function CodingAgentsSettings(): React.ReactElement {
  return (
    <SettingsPage
      title="Coding agents"
      description="The agents on this machine, whether Harbor is set up in each, and what Harbor sends."
    >
      {/* `harbor doctor`: is it actually working? */}
      <HarborHealth />
      <LocalAgentsSettings />
      {/* `harbor telemetry`: the opt-in weekly anonymous count. */}
      <UsageCountSettings />
      {/* Every call off this computer, and its switch (the README says the same). */}
      <WhatHarborSends />
    </SettingsPage>
  );
}
