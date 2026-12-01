import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { gettingStartedQueryKey } from "./getting-started";
import { REPO_REACH_QUERY_KEY } from "./space-reach";
import { useWorkspaceStore } from "../../stores/workspaces";

/**
 * Where agent sessions in a folder that isn't a git repo with a remote go.
 * See `lib/utils/outside-repos.ts`.
 *
 * Read by anyone in the workspace (Get started and the Repos page say where it goes);
 * written by whoever may manage the workspace (`workspace.manage`) on Settings › Spaces.
 */
export interface OutsideReposSetting {
  /** The Space that receives the work; `null` is Off. */
  spaceId: string | null;
  space: { id: string; name: string; icon: string | null } | null;
}

export const OUTSIDE_REPOS_QUERY_KEY = (workspaceId: string) =>
  ["outside-repos", workspaceId] as const;

async function fetchOutsideRepos(
  workspaceId: string,
): Promise<OutsideReposSetting> {
  const res = await api.get<{ success: boolean; data: OutsideReposSetting }>(
    `/workspaces/${workspaceId}/context/outside-repos`,
  );
  return res.data.data;
}

export function useOutsideRepos(): UseQueryResult<OutsideReposSetting> {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: OUTSIDE_REPOS_QUERY_KEY(workspaceId),
    queryFn: () => fetchOutsideRepos(workspaceId),
    enabled: !!workspaceId,
  });
}

/**
 * Send the work to a Space, or `null` for Off.
 *
 * It moves more than this setting: the reserved row appears on or leaves
 * the Repos page (the bindings list and the fleet, and with the fleet the
 * Spaces' reach), and Get started's Spaces step says where the work goes.
 *
 * No success toast here: the section says what is now true, which names the
 * Space, and this hook does not know how it is shown.
 */
export function useSetOutsideRepos(): UseMutationResult<
  OutsideReposSetting,
  Error,
  string | null
> {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: async (spaceId: string | null) => {
      const res = await api.put<{
        success: boolean;
        data: OutsideReposSetting;
      }>(`/workspaces/${workspaceId}/context/outside-repos`, { spaceId });
      return res.data.data;
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(OUTSIDE_REPOS_QUERY_KEY(workspaceId), saved);
      queryClient.invalidateQueries({
        queryKey: OUTSIDE_REPOS_QUERY_KEY(workspaceId),
      });
      queryClient.invalidateQueries({
        queryKey: ["repo-bindings", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: REPO_REACH_QUERY_KEY(workspaceId),
      });
      queryClient.invalidateQueries({
        queryKey: gettingStartedQueryKey(workspaceId),
      });
    },
    onError: (error) => {
      toastApiError(
        "Couldn't change where work outside a repo goes",
        error,
        "set outside repos",
      );
    },
  });
}
