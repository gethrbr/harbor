import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { ALWAYS_ON_ADD_REFUSED } from "@/lib/edition-copy";

import api from "./axios";
import {
  invalidateRuleCaches,
  type Convention,
  type ContextScopeLevel,
  type ConventionCategory,
} from "./conventions";
import { toastApiError, toastError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

// An always-on rule is a Convention row with `alwaysInject: true`, shared with
// everyone in its scope.
export type AlwaysOnRule = Convention;

export interface CreateAlwaysOnRuleInput {
  body: string;
  scopeLevel?: ContextScopeLevel;
  spaceId?: string;
  category?: ConventionCategory;
}

function basePath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/always-on-rules`;
}

async function fetchAlwaysOnRules(
  workspaceId: string,
): Promise<AlwaysOnRule[]> {
  const res = await api.get<{ success: boolean; data: AlwaysOnRule[] }>(
    basePath(workspaceId),
  );
  return res.data.data;
}

async function createAlwaysOnRule(
  workspaceId: string,
  input: CreateAlwaysOnRuleInput,
): Promise<AlwaysOnRule> {
  const res = await api.post<{ success: boolean; data: AlwaysOnRule }>(
    basePath(workspaceId),
    input,
  );
  return res.data.data;
}

async function deleteAlwaysOnRule(
  workspaceId: string,
  ruleId: string,
): Promise<AlwaysOnRule> {
  const res = await api.delete<{ success: boolean; data: AlwaysOnRule }>(
    `${basePath(workspaceId)}/${ruleId}`,
  );
  return res.data.data;
}

export function useAlwaysOnRules() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["always-on-rules", workspaceId],
    queryFn: () => fetchAlwaysOnRules(workspaceId),
    enabled: !!workspaceId,
  });
}

export function useCreateAlwaysOnRule() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (input: CreateAlwaysOnRuleInput) =>
      createAlwaysOnRule(workspaceId, input),
    onSuccess: () => {
      // Both lists: an always-on rule IS a convention, and `/knowledge` renders
      // their union - see `invalidateRuleCaches`.
      invalidateRuleCaches(queryClient, workspaceId);
      toast.success("Always-on rule added");
    },
    onError: (error: unknown) => {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (status === 403) {
        toastError(ALWAYS_ON_ADD_REFUSED);
        return;
      }
      toastApiError(
        "Couldn't add the always-on rule",
        error,
        "create always-on rule",
      );
    },
  });
}

export function useDeleteAlwaysOnRule() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (ruleId: string) => deleteAlwaysOnRule(workspaceId, ruleId),
    onSuccess: () => {
      // Both lists: an always-on rule IS a convention, and `/knowledge` renders
      // their union - see `invalidateRuleCaches`.
      invalidateRuleCaches(queryClient, workspaceId);
      toast.success("Rule removed");
    },
    onError: (error) =>
      toastApiError(
        "Couldn't remove the always-on rule",
        error,
        "delete always-on rule",
      ),
  });
}
