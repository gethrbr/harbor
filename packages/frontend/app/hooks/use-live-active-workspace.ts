import { useEffect } from "react";

import { useWorkspaces } from "@/lib/api/workspaces";
import { pinWorkspaceId } from "@/lib/workspace-pin";
import { useWorkspaceStore } from "@/stores/workspaces";

/**
 * Moves the shell off a workspace the server does not list.
 *
 * `clientLoader` boots from the persisted query cache before the network
 * answers. When that cache names a workspace that is gone (a local install
 * that was reset or reinstalled, a workspace deleted or left elsewhere), every
 * page would read and write a workspace that does not exist: an empty Spaces
 * list and a failing "New space". Once the live list arrives, an active
 * workspace missing from it is replaced by the first one the server lists.
 */
export function useLiveActiveWorkspace(): void {
  const { data: liveWorkspaces } = useWorkspaces();
  const setWorkspaces = useWorkspaceStore((state) => state.setWorkspaces);
  const setActiveWorkspace = useWorkspaceStore(
    (state) => state.setActiveWorkspace,
  );

  useEffect(() => {
    if (!liveWorkspaces?.length) return;
    const active = useWorkspaceStore.getState().activeWorkspace;
    // None yet: the layout's first effect sets it from the loader.
    if (!active || liveWorkspaces.some((ws) => ws.id === active.id)) return;
    const next = liveWorkspaces[0];
    setWorkspaces(liveWorkspaces);
    setActiveWorkspace(next);
    pinWorkspaceId(next.id);
  }, [liveWorkspaces, setWorkspaces, setActiveWorkspace]);
}
