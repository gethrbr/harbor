/**
 * The workspace's bound repos, and moving one between Spaces: the reads and
 * the write behind the Spaces page.
 *
 * The same routes `harbor spaces move` and `harbor spaces unbind` call
 * (`cli/src/commands/spaces.ts`: `PUT /context/repo-bindings/:id` with a
 * `spaceId`), so the app and the terminal never disagree. Binding a repo that
 * is not bound yet is `harbor bind --space`, run by the desktop app in the
 * repo's folder (`bindProject` on the bridge).
 */
import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { REPO_REACH_QUERY_KEY } from "./space-reach";
import { useWorkspaceStore } from "../../stores/workspaces";

/** One bound repo, as the server lists it. */
export interface RepoBindingRow {
  id: string;
  /** The repo's normalized remote, or the key Harbor bound a repo with no remote under. */
  originUrl: string;
  /** The folder's name, for a repo with no remote; null otherwise. */
  displayName: string | null;
  /** The Space it is in; null for none. */
  spaceId: string | null;
  /** The reserved row for work outside a repo. Listed only while it names a Space. */
  outsideRepos?: boolean;
}

export const REPO_BINDINGS_QUERY_KEY = (workspaceId: string) =>
  ["repo-bindings", workspaceId] as const;

async function fetchRepoBindings(
  workspaceId: string,
): Promise<RepoBindingRow[]> {
  const res = await api.get<{ success: boolean; data: RepoBindingRow[] }>(
    `/workspaces/${workspaceId}/context/repo-bindings`,
  );
  return res.data.data;
}

/** Every bound repo but the reserved row for work outside a repo. */
export function useRepoBindings(): UseQueryResult<RepoBindingRow[]> {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: REPO_BINDINGS_QUERY_KEY(workspaceId),
    queryFn: async () =>
      (await fetchRepoBindings(workspaceId)).filter((row) => !row.outsideRepos),
    enabled: !!workspaceId,
  });
}

export interface MoveRepoInput {
  bindingId: string;
  /** The Space to move it to; null takes it out of its Space. */
  spaceId: string | null;
}

/**
 * Move a bound repo to another Space, or out of its Space (`spaceId` null).
 * Harbor stays on in the repo either way: only which Space's knowledge it gets
 * changes. The caller says what happened; this hook toasts only a failure.
 */
export function useMoveRepo(): UseMutationResult<
  RepoBindingRow,
  Error,
  MoveRepoInput
> {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useMutation({
    mutationFn: async ({ bindingId, spaceId }: MoveRepoInput) => {
      const res = await api.put<{ success: boolean; data: RepoBindingRow }>(
        `/workspaces/${workspaceId}/context/repo-bindings/${encodeURIComponent(bindingId)}`,
        { spaceId },
      );
      return res.data.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: REPO_BINDINGS_QUERY_KEY(workspaceId),
      });
      void queryClient.invalidateQueries({
        queryKey: REPO_REACH_QUERY_KEY(workspaceId),
      });
    },
    onError: (error) => {
      toastApiError("Couldn't move the repo", error, "move repo");
    },
  });
}
