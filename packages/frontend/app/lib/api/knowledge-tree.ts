// everything `/knowledge` renders, in one request.
//
// Read the shape as the scope ladder made physical: workspace root and
// spaces are the only scope rungs. A space is a flat list of sources.

import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import type { ContextAtomOwner } from "./conventions";
import type {
  KnowledgeSourceStatus,
  KnowledgeSourceType,
} from "./knowledge-sources";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface KnowledgeTreeSource {
  id: string;
  name: string;
  sourceType: KnowledgeSourceType;
  status: KnowledgeSourceStatus;
  url: string | null;
  fileName: string | null;
  fileSizeBytes: number | null;
  tags: string[];
  lastExtractedAt: string | null;
  extractionError: string | null;
  scopeLevel: "WORKSPACE" | "PROJECT";
  spaceId: string | null;
  createdById: string;
  /**
   * Who dropped it - the same four columns a rule and a memory carry
   * (`ContextAtomOwner`), so `/knowledge`'s `Added by` filter reads one shape
   * across all three row types.
   *
   * Optional on the type for the reason `Convention.spaceIds` is: a client
   * running ahead of the server that grew the column sees a source with only
   * `createdById`, and a row that cannot name its person must fall out of the
   * `Added by` options rather than render an empty name.
   */
  createdBy?: ContextAtomOwner;
  createdAt: string;
  /** Rules taken from it, drafts in Review included, archived ones not. */
  conventionCount: number;
  /**
   * When Harbor last fetched this link; null for a file. Optional, like
   * `createdBy`, for a client running ahead of the server.
   */
  lastReadAt?: string | null;
  /**
   * Set on a page added by "Every page under this address": the address
   * Harbor re-checks every day.
   */
  siteUrl?: string | null;
  /**
   * `null` when the whole document is stored, otherwise the
   * character ceiling that applied (only the first N characters are here).
   *
   * The number travels with the row rather than living as a frontend constant:
   * the ceiling is a server rule, and a copy of it here is a copy that goes
   * stale silently the day the server raises it.
   */
  contentTruncatedAt: number | null;
  /**
   * Under a read cap, the ceiling rule extraction read to when the stored
   * body is longer than it, else `null`. The number comes from the
   * server for the same reason as `contentTruncatedAt`.
   */
  contentReadTo: number | null;
}

/** A Space, as the knowledge tree lists it (`spaceId` on the rows it holds). */
export interface KnowledgeTreeSpace {
  id: string;
  name: string;
  icon: string | null;
  sources: KnowledgeTreeSource[];
  /** Rules scoped to this space: a plain equality, never the workspace-wide
   *  ones above it, so the card agrees with `/context/rules?space=`. */
  rulesLive: number;
}

export interface KnowledgeTree {
  // The workspace root and a space hold the same kind of thing, a list of
  // sources. The only difference between them is reach.
  workspaceRoot: { sources: KnowledgeTreeSource[] };
  spaces: KnowledgeTreeSpace[];
}

async function fetchKnowledgeTree(workspaceId: string): Promise<KnowledgeTree> {
  const res = await api.get<{ success: boolean; data: KnowledgeTree }>(
    `/workspaces/${workspaceId}/context/sources/tree`,
  );
  return res.data.data;
}

export function useKnowledgeTree() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["knowledge-tree", workspaceId],
    queryFn: () => fetchKnowledgeTree(workspaceId),
    enabled: !!workspaceId,
    // Extraction runs async after a drop. Poll while anything is still
    // comprehending so the row's state and rule count settle on their own -
    // same rule as useKnowledgeSources, applied across the whole tree.
    refetchInterval: (query) => {
      const tree = query.state.data;
      if (!tree) return false;
      const everySource = [
        ...tree.workspaceRoot.sources,
        ...tree.spaces.flatMap((space) => space.sources),
      ];
      const anyExtracting = everySource.some(
        (source) =>
          source.status === "ACTIVE" && source.lastExtractedAt === null,
      );
      return anyExtracting ? 4000 : false;
    },
  });
}
