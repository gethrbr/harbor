import { useMutation, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { toast } from "sonner";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { updateUser } from "./user";
import { useUserStore } from "../../stores/user";
import { useWorkspaceStore } from "../../stores/workspaces";
import type { Space } from "../types/interfaces";

export async function createSpace(space: Partial<Space>) {
  try {
    if (!space.workspaceId) {
      throw new Error("workspaceId is required to create a space");
    }

    const { workspaceId, ...spaceData } = space;
    const { data } = await api.post<Space>(
      `/workspaces/${workspaceId}/spaces`,
      spaceData,
    );
    return data;
  } catch (error) {
    console.error(
      "An unexpected error occurred while creating a space:",
      error,
    );
    throw error;
  }
}

export async function deleteSpace(spaceId: string) {
  try {
    await api.delete(`/spaces/${spaceId}`);
    return spaceId;
  } catch (error) {
    console.error(
      "An unexpected error occurred while deleting a space:",
      error,
    );
    throw error;
  }
}

export async function getSpace(spaceId: string) {
  try {
    const { data } = await api.get<Space>(`/spaces/${spaceId}`);
    return data;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      if (error.response?.status === 404 || error.response?.status === 401) {
        return null;
      }
    }
  }
}

/**
 * `updateSpace` answers `{ success: true, data: space }`, so the envelope
 * is unwrapped here. `create` / `get` / `getAll` answer with a bare space on
 * the same controller.
 */
export async function updateSpace(space: Partial<Space>) {
  try {
    const { data } = await api.put<{ success: boolean; data: Space }>(
      `/spaces/${space.id}`,
      space,
    );
    return data.data;
  } catch (error) {
    console.error(
      "An unexpected error occurred while updating a space:",
      error,
    );
    throw error;
  }
}

export function useCreateSpace() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createSpace,
    onSuccess: (space) => {
      const activeWorkspace = useWorkspaceStore.getState().activeWorkspace;
      const setActiveWorkspace =
        useWorkspaceStore.getState().setActiveWorkspace;
      if (activeWorkspace) {
        setActiveWorkspace({
          ...activeWorkspace,
          spaces: [...activeWorkspace.spaces, space],
        });
      }
      // The spaces settings page and the `/knowledge` space picker read the
      // server's tree, not the workspace store, so the store update above is
      // not enough to show the new row.
      queryClient.invalidateQueries({ queryKey: ["knowledge-tree"] });
      queryClient.invalidateQueries({ queryKey: ["fleet"] });
      toast.success(`Space “${space.name}” created.`);
    },
    onError: (error) => {
      toastApiError("Couldn't create the Space", error, "create space");
    },
  });
}

export function useDeleteSpace() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: deleteSpace,
    onSuccess: (spaceId: string) => {
      const activeWorkspace = useWorkspaceStore.getState().activeWorkspace;
      const setActiveWorkspace =
        useWorkspaceStore.getState().setActiveWorkspace;
      const user = useUserStore.getState().user;
      const setUser = useUserStore.getState().setUser;

      // Same reason as useCreateSpace: the Space lists render off the server
      // tree, not the workspace store. `fleet` joins them because deleting a
      // Space UNBINDS its repos (`RepoBinding.spaceId` is `SetNull`), so the
      // reach counts move without any repo being touched.
      queryClient.invalidateQueries({ queryKey: ["knowledge-tree"] });
      queryClient.invalidateQueries({ queryKey: ["fleet"] });
      // The server deletes the work-outside-a-repo setting with the Space it
      // named, so Settings must read Off, not the deleted Space.
      queryClient.invalidateQueries({ queryKey: ["outside-repos"] });

      if (activeWorkspace) {
        setActiveWorkspace({
          ...activeWorkspace,
          spaces: activeWorkspace.spaces.filter((p) => p.id !== spaceId),
        });
      }

      // Clear user preferences if they reference the deleted space
      if (user?.preferences?.lastSpaceId === spaceId) {
        const updatedUser = {
          ...user,
          preferences: {
            ...user.preferences,
            lastSpaceId: undefined,
          },
        };
        setUser(updatedUser);

        // Also update on the server
        updateUser({
          preferences: {
            lastWorkspaceId: user.preferences.lastWorkspaceId,
            lastSpaceId: undefined,
          },
        }).catch((error: unknown) => {
          console.error(
            "Failed to update user preferences after space deletion:",
            error,
          );
        });
      }

      toast.success("Space deleted.");
    },
    onError: (error) => {
      toastApiError("Couldn't delete the Space", error, "delete space");
    },
  });
}

export function useUpdateSpace() {
  const queryClient = useQueryClient();
  const setActiveWorkspace = useWorkspaceStore(
    (state) => state.setActiveWorkspace,
  );
  const activeWorkspace = useWorkspaceStore((state) => state.activeWorkspace);

  return useMutation({
    mutationFn: updateSpace,
    onMutate: async (updatedSpace) => {
      // Cancel any outgoing refetches
      await queryClient.cancelQueries({
        queryKey: ["space", updatedSpace.id],
      });
      await queryClient.cancelQueries({
        queryKey: ["spaces"],
      });

      // Snapshot the previous value
      const previousSpace = queryClient.getQueryData([
        "space",
        updatedSpace.id,
      ]);
      const previousWorkspace = activeWorkspace;

      // Optimistically update the workspace store
      if (activeWorkspace) {
        const updatedSpaces = activeWorkspace.spaces.map((p) =>
          p.id === updatedSpace.id ? { ...p, ...updatedSpace } : p,
        );
        setActiveWorkspace({
          ...activeWorkspace,
          spaces: updatedSpaces,
        });
      }

      // Optimistically update the space query cache
      queryClient.setQueryData(["space", updatedSpace.id], updatedSpace);

      return { previousSpace, previousWorkspace };
    },
    onSuccess: (space) => {
      // Invalidate the space query
      queryClient.invalidateQueries({
        queryKey: ["space", space.id],
      });

      // Invalidate spaces list query to update sidebar
      queryClient.invalidateQueries({
        queryKey: ["spaces"],
      });

      // The spaces settings rows and the `/knowledge` space picker read the
      // server tree, so a rename must refresh it.
      queryClient.invalidateQueries({ queryKey: ["knowledge-tree"] });
      queryClient.invalidateQueries({ queryKey: ["fleet"] });

      // Update the active workspace with the updated space
      if (activeWorkspace) {
        const updatedSpaces = activeWorkspace.spaces.map((p) =>
          p.id === space.id ? space : p,
        );
        setActiveWorkspace({
          ...activeWorkspace,
          spaces: updatedSpaces,
        });
      }

      toast.success(`Space “${space.name}” updated.`);
    },
    onError: (err, updatedSpace, context) => {
      // Rollback optimistic updates on error
      if (context?.previousSpace) {
        queryClient.setQueryData(
          ["space", updatedSpace.id],
          context.previousSpace,
        );
      }
      if (context?.previousWorkspace) {
        setActiveWorkspace(context.previousWorkspace);
      }
      toastApiError("Couldn't save the Space", err, "update space");
    },
  });
}
