import type { Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

export function useActiveWorkspace(): Workspace | null {
  return useWorkspaceStore((s) => s.activeWorkspace);
}

export function WithActiveWorkspace({
  children,
}: {
  children: (workspace: Workspace) => React.ReactNode;
}) {
  const workspace = useActiveWorkspace();

  if (!workspace) {
    return (
      <div className="text-sm text-muted-foreground">
        No active workspace selected.
      </div>
    );
  }

  return <>{children(workspace)}</>;
}
