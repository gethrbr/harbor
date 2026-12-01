import { useMutation, useQueryClient } from "@tanstack/react-query";

import api from "./axios";
import { useUserStore } from "../../stores/user";
import { useWorkspaceStore } from "../../stores/workspaces";
import type { User, WorkspaceMember } from "../types/interfaces";

export const getUser = async (): Promise<User> => {
  const response = await api.get<User>("/users/me");
  return response.data;
};

export const updateUser = async (userData: Partial<User>): Promise<User> => {
  const response = await api.patch<User>(`/users/me`, userData);
  return response.data;
};

export const updateUserPreferences = async (
  preferences: Record<string, unknown>,
): Promise<User> => {
  const response = await api.patch<User>("/users/me/preferences", {
    preferences,
  });
  return response.data;
};

export const useUpdateUser = () => {
  const queryClient = useQueryClient();
  const setUser = useUserStore((state) => state.setUser);

  return useMutation({
    mutationFn: updateUser,
    onSuccess: (updatedUser, variables) => {
      // Update the main user store
      setUser(updatedUser);

      // Update the query cache data
      queryClient.setQueryData(["user"], updatedUser);

      // Only cascade invalidation for profile changes (name, avatar, email)
      // that are embedded in other caches. Preference-only updates (navigation,
      // settings) change no cached profile and don't need the cascade.
      const isProfileChange =
        "name" in variables || "avatar" in variables || "email" in variables;

      if (isProfileChange) {
        // Update user data across all stores where it might be cached
        updateUserDataAcrossStores(updatedUser);

        // Invalidate caches that embed user profile data
        queryClient.invalidateQueries({ queryKey: ["user"] });
        queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      }
    },
    onError: (error) => {
      console.error(error);
    },
  });
};

/** A workspace's list of people, each with the user it names. */
type WorkspacePeople = WorkspaceMember[];

/** The same list with `updatedUser`'s profile written into its entry. */
function withProfile(
  people: WorkspacePeople,
  updatedUser: User,
): WorkspacePeople {
  return people.map((entry) =>
    entry.user.id === updatedUser.id
      ? {
          ...entry,
          user: {
            ...entry.user, // keep the existing properties
            name: updatedUser.name || entry.user.name,
            email: updatedUser.email,
            avatar: updatedUser.avatar || undefined, // convert null to undefined
          },
        }
      : entry,
  );
}

/**
 * Updates user data across all stores where it might be cached
 */
export function updateUserDataAcrossStores(updatedUser: User) {
  const workspaceState = useWorkspaceStore.getState();
  const active = workspaceState.activeWorkspace;
  if (active?.people) {
    useWorkspaceStore.getState().setActiveWorkspace({
      ...active,
      people: withProfile(active.people, updatedUser),
    });
  }

  if (workspaceState.workspaces) {
    useWorkspaceStore.getState().setWorkspaces(
      workspaceState.workspaces.map((workspace) => ({
        ...workspace,
        people: withProfile(workspace.people ?? [], updatedUser),
      })),
    );
  }
}
