import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

/**
 * How many repos each Space reaches: the numbers a re-scope quotes.
 *
 * core, out of `fleet.ts` (cloud), because
 * Spaces and their repo bindings run in the local edition too. The server's
 * half is `space-reach.routes.ts`, at the fleet's old address.
 */

/**
 * Every query whose numbers move when a repo's binding moves: the
 * fleet (`FLEET_QUERY_KEY`) and Space reach below, which sits under it.
 */
export const REPO_REACH_QUERY_KEY = (workspaceId: string) =>
  ["fleet", workspaceId] as const;

/**
 * The arithmetic the reach sentence is made of.
 * The sentence: *"applies to Platform and Frontend - 12 of 46
 * repos"*. *"2 Spaces"* is our noun; *"12 of 46 repos"* is theirs.
 *
 * `repos` is counted through the scope LADDER, not `binding.spaceId`
 * An unbound repo is not workspace-only: rung 2 serves it the
 * workspace's single Space - so it belongs to that Space's count. A dialog that
 * read the column would promise a smaller blast radius than the one it causes.
 */
export interface SpaceReach {
  id: string;
  name: string;
  repos: number;
}

export interface SpaceReachResponse {
  spaces: SpaceReach[];
  /** The denominator: every bound repo in the workspace. */
  totalRepos: number;
  /** Repos the ladder resolves to no Space - only a workspace-wide atom reaches them. */
  unreachableRepos: number;
  /** The fixed clause of the reach sentence, server-owned like the rung sentences. */
  rescopeSentence: string;
}

export const SPACE_REACH_QUERY_KEY = (workspaceId: string) =>
  [...REPO_REACH_QUERY_KEY(workspaceId), "spaces"] as const;

async function fetchSpaceReach(
  workspaceId: string,
): Promise<SpaceReachResponse> {
  const res = await api.get<{ success: boolean; data: SpaceReachResponse }>(
    `/workspaces/${workspaceId}/context/fleet/spaces`,
  );
  return res.data.data;
}

/**
 * `enabled` is caller-controlled so the knowledge library does not pay for
 * this on every paint: the dialog that needs it is closed almost always, and
 * an overlay on the busiest route should not fetch just by existing.
 */
export function useSpaceReach(enabled = true) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: SPACE_REACH_QUERY_KEY(workspaceId),
    queryFn: () => fetchSpaceReach(workspaceId),
    enabled: !!workspaceId && enabled,
  });
}
