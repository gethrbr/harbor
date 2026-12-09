/**
 * `/settings/workspace/brain`
 *
 * The old `/settings/workspace/ai-agents` URL redirects here (`ai-agents.tsx`).
 *
 * Behind `WithActiveWorkspace` like the rest of the workspace group, which needs
 * manage rights. Nobody else needs anything from this page: a personal
 * preference is exempt from the capture mode server-side
 * (`qualify-learning.decideAutoInsert`) and visible only to its author
 * (`recommendation.service.preferenceVisibilityWhere`).
 */
import { BrainGovernanceTab } from "@/components/workspace/brain-governance-tab";
import { InjectionBudgetTab } from "@/components/workspace/injection-budget-tab";
import { BRAIN_DESCRIPTION } from "@/lib/edition-copy";

import { WithActiveWorkspace } from "./_guard";
import { SettingsPage } from "../_components/settings-primitives";

export function meta() {
  return [{ title: "How Harbor learns | Harbor" }];
}

export default function BrainGovernancePage() {
  return (
    <SettingsPage title="How Harbor learns" description={BRAIN_DESCRIPTION}>
      <WithActiveWorkspace>
        {(workspace) => (
          /*
            `BrainGovernanceTab` decides what happens to a new candidate,
            `InjectionBudgetTab` how much of it reaches a session.
          */
          <>
            <BrainGovernanceTab workspaceId={workspace.id} />
            <InjectionBudgetTab />
          </>
        )}
      </WithActiveWorkspace>
    </SettingsPage>
  );
}
