/**
 * Harbor Handoffs, for `/handoffs`.
 *
 * `backend/src/controllers/handoff-page.controller.ts` (`HandoffPageRow`).
 *
 * The server keys every read on the caller as author or addressee, so these
 * lists hold only the reader's own handoffs, people with manage rights included.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

/** The newest this many per box: the server's `take`. */
export const HANDOFFS_CAP = 100;

/** `mine`: handoffs you wrote. `to-me`: handoffs addressed to you. */
export type HandoffBox = "mine" | "to-me";

export interface HandoffPerson {
  id: string;
  name: string;
}

export interface HandoffGitState {
  /** Uncommitted paths when the note was saved. */
  dirty: string[];
  /** Commits not on the remote, or null when git could not say. */
  unpushed: number | null;
}

export interface HandoffRow {
  id: string;
  goal: string;
  /** The agent's note: `## Done`, `## Next` and the other sections. */
  note: string;
  /** The normalized origin, e.g. `github.com/acme/harbor`. */
  repo: string;
  branch: string | null;
  headSha: string | null;
  /** `claude`, `codex`, `cursor`, `copilot`, or null. */
  vendor: string | null;
  /** The agent session that wrote it; absent from an older server. */
  sessionId?: string | null;
  createdAt: string;
  offerUntil: string;
  pickedAt: string | null;
  pickedVendor: string | null;
  cancelledAt: string | null;
  gitState: HandoffGitState | null;
  from: HandoffPerson;
  /** Null for a handoff to yourself. */
  to: HandoffPerson | null;
  pickedByMe: boolean;
}

interface Envelope<T> {
  success: boolean;
  data: T;
}

function basePath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/handoffs`;
}

async function fetchHandoffs(
  workspaceId: string,
  box: HandoffBox,
): Promise<HandoffRow[]> {
  const res = await api.get<Envelope<HandoffRow[]>>(basePath(workspaceId), {
    params: { box },
  });
  return res.data.data;
}

/** One box read now, outside a component: the active workspace's. */
export async function readHandoffs(box: HandoffBox): Promise<HandoffRow[]> {
  const workspaceId = useWorkspaceStore.getState().activeWorkspace?.id;
  if (!workspaceId) return [];
  return fetchHandoffs(workspaceId, box);
}

async function cancelHandoff(
  workspaceId: string,
  id: string,
): Promise<HandoffRow> {
  const res = await api.post<Envelope<HandoffRow>>(
    `${basePath(workspaceId)}/${id}/cancel`,
  );
  return res.data.data;
}

/** Every handoff query, for refreshing them after a handoff is saved or picked. */
export const HANDOFFS_KEY = ["handoffs"] as const;

function handoffsKey(workspaceId: string): readonly string[] {
  return ["handoffs", workspaceId];
}

/** One box of the page, newest first. */
export function useHandoffs(box: HandoffBox) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: [...handoffsKey(workspaceId), box],
    queryFn: () => fetchHandoffs(workspaceId, box),
    enabled: !!workspaceId,
  });
}

/**
 * Withdraw a handoff nobody has picked up. Both boxes are refreshed, on success
 * and on a refusal alike: a 409 means someone picked it up first, and the list
 * should say so rather than keep showing it as waiting.
 */
export function useCancelHandoff() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (id: string) => cancelHandoff(workspaceId, id),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: handoffsKey(workspaceId),
      });
      toast.success("Handoff withdrawn");
    },
    onError: (error: unknown) => {
      void queryClient.invalidateQueries({
        queryKey: handoffsKey(workspaceId),
      });
      toastApiError("Couldn't withdraw the handoff", error, "cancel handoff");
    },
  });
}
