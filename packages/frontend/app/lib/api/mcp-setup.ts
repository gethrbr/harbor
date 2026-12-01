import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface McpConnectionStatus {
  connected: boolean;
  provider: string;
  providers: string[];
  /** The newest use across every agent: use `lastActiveAtByProvider` per card. */
  lastActiveAt: string | null;
  /**
   * When each agent last used Harbor, `null` for one set up and never used.
   * Absent from an older backend.
   */
  lastActiveAtByProvider?: Record<string, string | null>;
  createdAt: string | null;
  expiresAt: string | null;
}

interface GenerateTokenResponse {
  token: string;
  expiresIn: string;
  connectionId: string;
}

async function fetchConnectionStatus(
  workspaceId: string,
): Promise<McpConnectionStatus> {
  const res = await api.get<{ success: boolean; data: McpConnectionStatus }>(
    `/workspaces/${workspaceId}/context/setup/status`,
  );
  return res.data.data;
}

async function generateToken(
  workspaceId: string,
  provider: string,
): Promise<GenerateTokenResponse> {
  const res = await api.post<{ success: boolean; data: GenerateTokenResponse }>(
    `/workspaces/${workspaceId}/context/setup/token`,
    { provider },
  );
  return res.data.data;
}

/**
 * Revoke one client's connections.
 *
 * `provider` is required, and that is the whole point. Omitting it on the
 * wire revokes every connection this user has in the workspace, and the backend
 * cannot tell a caller who meant that from one who forgot - a per-agent
 * "Revoke" that silently widened would disconnect a laptop the person never
 * touched. A required argument makes the widening impossible to reach by
 * accident; a caller who genuinely means *all of them* has to say so.
 */
async function revokeToken(
  workspaceId: string,
  provider: string,
): Promise<void> {
  await api.delete(`/workspaces/${workspaceId}/context/setup/token`, {
    params: { provider },
  });
}

export function useMcpConnectionStatus() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["mcp-connection-status", workspaceId],
    queryFn: () => fetchConnectionStatus(workspaceId),
    enabled: !!workspaceId,
  });
}

export function useGenerateMcpToken() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (provider: string) => generateToken(workspaceId, provider),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["mcp-connection-status", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["mcp-connections", workspaceId],
      });
      toast.success("MCP token generated");
    },
    onError: (error) => {
      toastApiError(
        "Couldn't generate the MCP token",
        error,
        "generate MCP token",
      );
    },
  });
}

export function useRevokeMcpToken() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (provider: string) => revokeToken(workspaceId, provider),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["mcp-connection-status", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["mcp-connections", workspaceId],
      });
      toast.success("MCP token revoked");
    },
    onError: (error) => {
      toastApiError("Couldn't revoke the MCP token", error, "revoke MCP token");
    },
  });
}
