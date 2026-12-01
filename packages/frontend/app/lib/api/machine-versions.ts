/**
 * Which harborloop each of this workspace's machines last reported.
 *
 * `/guardrails` asks it for one reason: a CLI older than the enforcing version
 * refuses nothing, however the page reads. `backend/src/routes/machine-list.routes.ts`.
 *
 * Carries only the version and when it was reported, not hostnames or files.
 */
import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface MachineVersion {
  /** Null when the machine reported no version: never counted as current. */
  cliVersion: string | null;
  lastSeenAt: string;
}

export interface MachineVersions {
  machines: MachineVersion[];
}

const KEY = (workspaceId: string) => ["machine-versions", workspaceId] as const;

/**
 * Polled: a laptop reports on its own clock, which no browser event can
 * predict. Two minutes is fast enough that "refresh in a minute" is true.
 */
const REFETCH_MS = 120_000;

export function useMachineVersions() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: KEY(workspaceId),
    queryFn: async (): Promise<MachineVersions> => {
      const { data } = await api.get<{
        success: boolean;
        data: MachineVersions;
      }>(`/workspaces/${workspaceId}/context/machines`);
      return data.data;
    },
    enabled: Boolean(workspaceId),
    refetchInterval: REFETCH_MS,
  });
}
