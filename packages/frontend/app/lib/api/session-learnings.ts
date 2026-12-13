/**
 * Undo on a "Harbor learned" line in a chat: takes back one learning the
 * signed-in person recorded, as the agent's own revoke would. Only their own
 * learning can be undone; a rule a reviewer approved stays and says so.
 */
import { useCallback } from "react";

import { useMutation } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

/** Why an Undo did not take the learning back. */
export type UndoLearningRefusal =
  | "not_found"
  | "already_promoted"
  | "shared_proposal";

export interface UndoLearningAnswer {
  ok: boolean;
  alreadyRevoked?: boolean;
  /** A live rule it had become was taken out with it. */
  reversed?: boolean;
  error?: UndoLearningRefusal;
  /** With `already_promoted`: the capture policy put it live (true), or a reviewer did (false). */
  autoApproved?: boolean;
}

/** What to tell the person when Undo was refused: what happened, why, and the way out. */
export function undoRefusalSentence(answer: UndoLearningAnswer): string {
  switch (answer.error) {
    case "already_promoted":
      return answer.autoApproved
        ? "It is a live rule other people now stand behind. Archive it on the Knowledge page."
        : "A reviewer approved it, so it is a live rule now. Archive it on the Knowledge page.";
    case "shared_proposal":
      return "Someone else suggested the same rule, so it stays in Review. Dismiss it there.";
    default:
      return "Harbor could not find it under your name. It may have been removed already.";
  }
}

/** Undo one learning, by its id. Resolves with the answer, refusals included. */
export function useUndoLearning() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useMutation({
    mutationFn: async (learningId: string): Promise<UndoLearningAnswer> => {
      if (!workspaceId) {
        throw new Error("Harbor is not signed in, so it cannot undo this.");
      }
      try {
        const { data } = await api.post<{ data: UndoLearningAnswer }>(
          `/workspaces/${workspaceId}/context/session-learnings/${encodeURIComponent(learningId)}/undo`,
        );
        return data.data;
      } catch (error) {
        // A refusal is an answer, not a failure: the 404 carries its reason.
        if (isAxiosError(error) && error.response?.status === 404) {
          const body = error.response.data as { data?: UndoLearningAnswer };
          return body.data ?? { ok: false, error: "not_found" };
        }
        throw error;
      }
    },
  });
}

/**
 * Ties what an agent saved in a chat Harbor ran (the `lrn_`/`pref_` id its save
 * answered) to that chat, so the chat still shows it once it is read again.
 * Harbor's MCP server files a save under its connection, not the chat.
 */
export function useLinkSaves():
  | ((chatId: string, ref: string) => Promise<void>)
  | null {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const { mutateAsync } = useMutation({
    mutationFn: async (link: {
      chatId: string;
      ref: string;
    }): Promise<void> => {
      await api.post(
        `/workspaces/${workspaceId}/context/session-learnings/link`,
        { sessionId: link.chatId, refs: [link.ref] },
      );
    },
  });
  const link = useCallback(
    (chatId: string, ref: string) => mutateAsync({ chatId, ref }),
    [mutateAsync],
  );
  // Not signed in: there is no Harbor to tell.
  return workspaceId ? link : null;
}
