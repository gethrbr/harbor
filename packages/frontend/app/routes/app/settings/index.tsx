/**
 * `/settings`: opens Settings on Coding agents, once the app layout has
 * filled the workspace store.
 */
import { Navigate } from "react-router";

import { useWorkspaceStore } from "@/stores/workspaces";

export default function SettingsIndex(): React.ReactElement | null {
  const workspace = useWorkspaceStore((s) => s.activeWorkspace);

  // The same wait as the workspace guard: no workspace, no answer yet.
  if (!workspace) return null;

  return <Navigate replace to="/settings/agents" />;
}
