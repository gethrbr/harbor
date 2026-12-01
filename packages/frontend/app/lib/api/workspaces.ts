import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import type { Workspace } from "../types/interfaces";

// API Functions
export const getWorkspaces = async () => {
  const { data } = await api.get<Workspace[]>("/workspaces");
  return data;
};

// React Query Hooks
export const useWorkspaces = () => {
  return useQuery({
    queryKey: ["workspaces"],
    queryFn: getWorkspaces,
  });
};
