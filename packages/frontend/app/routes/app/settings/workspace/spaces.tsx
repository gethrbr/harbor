import { OutsideReposSection } from "@/components/workspace/outside-repos-section";
import { SpacesManagementTab } from "@/components/workspace/spaces-management-tab";

import { WithActiveWorkspace } from "./_guard";
import { SettingsPage } from "../_components/settings-primitives";

export function meta() {
  return [{ title: "Spaces | Harbor" }];
}

/**
 * The workspace's Spaces: created, renamed and deleted here and nowhere else.
 *
 * "Work outside a repo" sits below the list because it picks one of these
 * Spaces. A link to `#outside-repos` scrolls to it (`OutsideReposSection`).
 */
export default function WorkspaceSpacesPage() {
  return (
    <SettingsPage
      title="Spaces"
      description="Create and manage the Spaces knowledge is filed into."
    >
      <WithActiveWorkspace>
        {(workspace) => (
          <>
            <SpacesManagementTab workspace={workspace} />
            <OutsideReposSection />
          </>
        )}
      </WithActiveWorkspace>
    </SettingsPage>
  );
}
