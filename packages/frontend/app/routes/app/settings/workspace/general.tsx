import { GeneralTab } from "@/components/workspace/general-tab";

import { WithActiveWorkspace } from "./_guard";
import { SettingsPage } from "../_components/settings-primitives";

export function meta() {
  return [{ title: "Workspace | Harbor" }];
}

export default function WorkspaceGeneralPage() {
  const General = GeneralTab;
  return (
    <SettingsPage
      title="General"
      description="Manage your workspace's basic information."
    >
      <WithActiveWorkspace>
        {(workspace) => (
          /* General is workspace identity. The injection budget lives in
             `/settings/workspace/brain`, with the other dials that govern the brain. */
          <General workspace={workspace} />
        )}
      </WithActiveWorkspace>
    </SettingsPage>
  );
}
