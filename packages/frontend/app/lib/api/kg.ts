import { useQuery } from "@tanstack/react-query";

import { STORED_FACT_ATOM_TYPE, STORED_FACT_ID_KEY } from "@/lib/stored-values";

import api from "./axios";

export interface KgSpace {
  id: string;
  name: string;
  workspaceId: string;
  hasManifest: boolean;
  atomCount: number | null;
}

export interface KgEdge {
  targetId: string;
  type: string;
  weight: number;
}

export type KgAtomType =
  | "doc"
  | "convention"
  | typeof STORED_FACT_ATOM_TYPE
  | "memory-chunk"
  | "run-outcome";

export interface KgAtom {
  id: string;
  type?: KgAtomType;
  /** Task/run-outcome specific - absent on workspace atoms. */
  issueId?: string;
  boardId?: string;
  agentRunId?: string | null;
  tags: string[];
  body: string;
  confidence: number;
  lastAccessedAt: string;
  reverted: boolean;
  edges: KgEdge[];
  storeKey?: string;
  createdAt?: string;
  /** Doc-specific: document name. */
  name?: string;
  /** Doc-specific: parent doc id. Multiple chunk atoms share one `docId`. */
  docId?: string;
  /** Doc / memory-chunk: position of this chunk within the parent (0-indexed). */
  chunkIndex?: number;
  /** Doc-specific: total chunks for the parent. */
  totalChunks?: number;
  /** Memory-chunk: source file path. Multiple chunks share one `filePath`. */
  filePath?: string;
  /**
   * The atom ids this node was merged FROM, set only by `collapseChunks`.
   *
   * A merged group takes a synthetic `g:<key>` id, which means it matches
   * nothing keyed by real atom id - and the brain map's `nodeCommunity` is
   * keyed by real atom id. So on `/graph` the merged document nodes, which are
   * the biggest hubs on the canvas, were the only nodes that could never be
   * assigned a cluster colour, and they came out graphite while the long tail
   * around them was in full colour. Keeping the people lets a consumer resolve
   * the group back to something the rest of the API knows about.
   */
  mergedFrom?: string[];
  /** Convention-specific. */
  conventionId?: string;
  /** Fact-specific, under its stored key. */
  [STORED_FACT_ID_KEY]?: string;
}

export interface KgManifest {
  schemaVersion: number;
  spaceId: string;
  updatedAt: string;
  atoms: KgAtom[];
}

export interface KgWorkspaceManifest {
  schemaVersion: number;
  workspaceId: string;
  updatedAt: string;
  atoms: KgAtom[];
  spaceCount: number;
}

export const listKgSpaces = async (): Promise<{
  spaces: KgSpace[];
}> => {
  const { data } = await api.get("/kg/spaces");
  return data;
};

export const getKgManifest = async (
  spaceId: string,
): Promise<{
  spaceId: string;
  workspaceId: string;
  manifest: KgManifest | null;
}> => {
  const { data } = await api.get(`/kg/spaces/${spaceId}/manifest`);
  return data;
};

export const getKgWorkspaceManifest = async (
  workspaceId: string,
): Promise<{
  workspaceId: string;
  manifest: KgWorkspaceManifest | null;
}> => {
  const { data } = await api.get(`/kg/workspaces/${workspaceId}/manifest`);
  return data;
};

export const useKgSpaces = () =>
  useQuery({
    queryKey: ["kg", "spaces"],
    queryFn: listKgSpaces,
  });

export const useKgManifest = (spaceId: string | null) =>
  useQuery({
    queryKey: ["kg", "manifest", spaceId],
    queryFn: () => getKgManifest(spaceId!),
    enabled: Boolean(spaceId),
  });

export const useKgWorkspaceManifest = (workspaceId: string | null) =>
  useQuery({
    queryKey: ["kg", "workspace-manifest", workspaceId],
    queryFn: () => getKgWorkspaceManifest(workspaceId!),
    enabled: Boolean(workspaceId),
  });

// ─── Brain-map (org-brain intelligence over the workspace graph) ─────────────

export interface BrainMapHub {
  id: string;
  title: string;
  kind: string;
  degree: number;
}

export interface BrainMapClusterMember {
  id: string;
  title: string;
  kind: string;
}

export interface BrainMapCluster {
  id: number;
  label: string;
  size: number;
  topAtoms: BrainMapClusterMember[];
}

export interface BrainMapSurprise {
  aId: string;
  aTitle: string;
  bId: string;
  bTitle: string;
  edgeType: string;
  weight: number;
}

export interface BrainMap {
  totalAtoms: number;
  totalEdges: number;
  clusterCount: number;
  reinforcedPct: number;
  hubs: BrainMapHub[];
  clusters: BrainMapCluster[];
  surprises: BrainMapSurprise[];
  questions: string[];
  /** atomId → Louvain community index (connected atoms only). */
  nodeCommunity: Record<string, number>;
  /** atomId → meaningful degree (connected atoms only). */
  nodeDegree: Record<string, number>;
}

export const getWorkspaceBrainMap = async (
  workspaceId: string,
): Promise<{ success: boolean; data: BrainMap | null }> => {
  const { data } = await api.get(
    `/workspaces/${workspaceId}/context/setup/brain-map`,
  );
  return data;
};

export const useWorkspaceBrainMap = (workspaceId: string | null) =>
  useQuery({
    queryKey: ["kg", "brain-map", workspaceId],
    queryFn: () => getWorkspaceBrainMap(workspaceId!),
    enabled: Boolean(workspaceId),
  });
