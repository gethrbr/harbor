// What the prompt hook would send an agent for the words being typed.
// Backend: `POST /workspaces/:id/context/recall-preview`
// (`services/prompt-recall.service.ts` `previewPromptRecall`): the hook's own
// selection, with nothing recorded and no model paid for.

import { keepPreviousData, useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

/** One rule the agent will be reminded of. */
export interface RecallPreviewRule {
  /** The rule's id in Harbor (a convention's or a fact's). */
  id: string;
  /** Short label, no markdown, at most 80 characters. */
  title: string;
  /** The rule's text as stored. */
  text: string;
  /** `CONVENTION`, `GOTCHA`, `FACT`... */
  kind: string;
  /** `workspace`: every project gets it; `project`: this folder's Space only. */
  scope: "workspace" | "project";
  /** A standing rule, sent at the start of every session whatever is asked. */
  alwaysOn: boolean;
}

export interface RecallPreview {
  rules: RecallPreviewRule[];
  /** Every rule picked, `rules` and the ones past the server's cap. */
  total: number;
  /** Too few words to rank on: only standing rules would go. */
  lowSignal: boolean;
}

/** The words typed, the folder and the agent the chat runs. */
export interface RecallPreviewAsk {
  taskContext: string;
  /** The folder's git remote, which finds its Space as the hook's does. */
  originUrl?: string;
  /** Or the folder's repo id in the knowledge summary; the server reads its remote. */
  repoId?: string;
  /** `claude`, `codex`, ...: its own rules file is left out, as the hook does. */
  agent?: string;
}

export async function fetchRecallPreview(
  workspaceId: string,
  ask: RecallPreviewAsk,
  signal?: AbortSignal,
): Promise<RecallPreview> {
  const res = await api.post<{ success: boolean; data: RecallPreview }>(
    `/workspaces/${workspaceId}/context/recall-preview`,
    ask,
    { signal },
  );
  return res.data.data;
}

/**
 * The preview for `ask`, or idle while `ask` is null. A new `ask` cancels the
 * one still on its way (React Query aborts a query nobody watches), so at most
 * one is in flight, and the last answer stays up until the next one lands.
 * An error is left to the caller: an older Harbor has no such route.
 */
export function useRecallPreview(ask: RecallPreviewAsk | null) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: [
      "recall-preview",
      workspaceId,
      ask?.taskContext ?? "",
      ask?.originUrl ?? null,
      ask?.repoId ?? null,
      ask?.agent ?? null,
    ],
    queryFn: ({ signal }) =>
      fetchRecallPreview(workspaceId, ask as RecallPreviewAsk, signal),
    enabled: !!workspaceId && ask !== null,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
