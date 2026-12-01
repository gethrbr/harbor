import { useMutation, useQueryClient } from "@tanstack/react-query";

import api from "./axios";
import { toastApiError } from "./error-toast";
import type { Workspace } from "../types/interfaces";

export const updateWorkspace = async ({
  workspaceId,
  data,
}: {
  workspaceId: string;
  data: Partial<Workspace>;
}): Promise<Workspace> => {
  const { data: updatedWorkspace } = await api.put<Workspace>(
    `/workspaces/${workspaceId}`,
    data,
  );
  return updatedWorkspace;
};

export const useUpdateWorkspace = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateWorkspace,
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["workspace", data.id] });
      queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    },
    onError: (error: unknown) => {
      toastApiError("Couldn't save the workspace", error, "update workspace");
    },
  });
};
