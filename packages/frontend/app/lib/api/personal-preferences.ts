/**
 * The signed-in person's own preferences. Private to them: the server keys every read and delete on
 * the session's user, so this module has no way to name anyone else.
 *
 * A preference is added by the person's agent (`harbor_record_learning` with
 * kind PREFERENCE), never here; the page lists and deletes.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface PersonalPreference {
  id: string;
  content: string;
  updatedAt: string;
}

/**
 * Rows the chip can render, dropping any it cannot. This renders in the
 * `/knowledge` toolbar, so a payload that is not what the type claims (a
 * deploy skew, an error envelope) must cost a row, never the page.
 */
function normalize(raw: unknown): PersonalPreference[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row: unknown) => {
    const value = (row ?? {}) as Partial<PersonalPreference>;
    if (typeof value.id !== "string" || typeof value.content !== "string") {
      return [];
    }
    return [
      {
        id: value.id,
        content: value.content,
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
      },
    ];
  });
}

const preferencesKey = (workspaceId: string) =>
  ["personal-preferences", workspaceId] as const;

export function usePersonalPreferences() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: preferencesKey(workspaceId),
    queryFn: async (): Promise<PersonalPreference[]> => {
      const { data } = await api.get(
        `/workspaces/${workspaceId}/context/preferences`,
      );
      return normalize(data?.data);
    },
    enabled: Boolean(workspaceId),
  });
}

export function useDeletePersonalPreference() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<void> => {
      await api.delete(`/workspaces/${workspaceId}/context/preferences/${id}`);
    },
    onSuccess: (_data, id) => {
      queryClient.setQueryData<PersonalPreference[]>(
        preferencesKey(workspaceId),
        (rows) => rows?.filter((row) => row.id !== id),
      );
    },
  });
}
