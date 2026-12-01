// the space home's governance bands.
//
// Read `filedHere` and `inherited` as two DIFFERENT questions, because they
// are. "Filed here" is a scope-exact equality - the rows whose own rung
// is this space. "Inherited" is the WORKSPACE rung, which also reaches every
// agent working on this space and is usually by far the bigger number. The sentence at the bottom of the space page promises *reaches
// here*, so a single total would be wrong in one direction whatever it counted.
// They arrive as two fields precisely so nothing can add them by accident.
//
// Folders, files and docs are deliberately not here - `useKnowledgeTree` is
// already loaded on this page and IS the definition of what `/knowledge` lists.
// A second copy is how two numbers for one thing get born.

import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface SpaceHomeBandRow {
  id: string;
  label: string;
  /** Rendered with the "Synced to repos" wording, whose tooltip says it is
   *  not how many chat sessions the row reached, so it must not read as uses. */
  injectionCount: number;
}

export interface SpaceHomeBand {
  filedHere: number;
  inherited: number;
  top: SpaceHomeBandRow[];
}

export interface SpaceHome {
  space: { id: string; name: string; icon: string | null };
  rules: SpaceHomeBand;
  memories: SpaceHomeBand;
  repos: Array<{
    id: string;
    originUrl: string;
    displayName: string | null;
    syncEnabled: boolean;
  }>;
}

async function fetchSpaceHome(
  workspaceId: string,
  spaceId: string,
): Promise<SpaceHome> {
  const res = await api.get<{ success: boolean; data: SpaceHome }>(
    `/workspaces/${workspaceId}/context/overview/spaces/${spaceId}`,
  );
  return res.data.data;
}

export function useSpaceHome(spaceId: string | null) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["space-home", workspaceId, spaceId],
    queryFn: () => fetchSpaceHome(workspaceId, spaceId as string),
    enabled: !!workspaceId && !!spaceId,
  });
}
