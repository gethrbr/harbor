import { create } from "zustand";

import type { Space, Workspace } from "../lib/types/interfaces";

interface WorkspaceStore {
  workspaces: Workspace[];
  setWorkspaces: (workspaces: Workspace[]) => void;
  activeWorkspace: Workspace | null;
  setActiveWorkspace: (workspace: Workspace | null) => void;
  addSpaceToWorkspace: (space: Space) => void;
}

export const useWorkspaceStore = create<WorkspaceStore>((set) => ({
  activeWorkspace: null,
  workspaces: [],
  setWorkspaces: (workspaces) => set({ workspaces }),
  setActiveWorkspace: (workspace) => set({ activeWorkspace: workspace }),
  addSpaceToWorkspace: (space) =>
    set((state) => ({
      workspaces: state.workspaces.map((workspace) =>
        workspace.id === space.workspaceId
          ? { ...workspace, spaces: [...workspace.spaces, space] }
          : workspace,
      ),
    })),
}));
