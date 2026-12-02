/**
 * `/settings/agents`: the agents on this machine that Harbor is connected to.
 *
 * The local edition has no account menu, so this is a settings page.
 */

import { LocalAgentsSettings } from "@/components/account/local-agents-settings";
import { SettingsPage } from "@/routes/app/settings/_components/settings-primitives";

export function meta() {
  return [{ title: "Coding agents | Harbor" }];
}

export default function CodingAgentsSettings(): React.ReactElement {
  return (
    <SettingsPage
      title="Coding agents"
      description="The agents on this machine that Harbor is connected to."
    >
      <LocalAgentsSettings />
    </SettingsPage>
  );
}
