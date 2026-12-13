// What a person can do to one Harbor rule from the chat it showed up in
// (Threads), through the routes the rule's own sheet and the CLI already use:
//
// - Edit: `PATCH /context/conventions/:id` with its new words (`harbor rules edit`).
// - Turn off: `DELETE /context/conventions/:id`, which archives it, so no agent
//   gets it in any project (`harbor rules rm`); Undo puts it back to ACTIVE
//   with the same PATCH (`harbor rules restore`).
// - Wrong here / Out of date: `POST /context/guardrails/disputes` (`harbor
//   dispute`). Only a rule with a guardrail made from it has one: the dispute
//   is filed against that guardrail and shows beside its fires. A rule with no
//   guardrail has no route a person can dispute it on.

import { useMutation, useQueryClient } from "@tanstack/react-query";

import api from "./axios";
import {
  archiveConvention,
  invalidateRuleCaches,
  updateConvention,
} from "./conventions";
import type { Guardrail } from "./guardrails";
import { useWorkspaceStore } from "../../stores/workspaces";

/** "Wrong here" or "Out of date": the two things a person can say about a rule. */
export type RuleComplaint = "wrong" | "out-of-date";

/** The server's bound on a dispute's reason (`createDisputeSchema`). */
export const DISPUTE_REASON_MAX = 500;

/** The guardrail made from rule `conventionId`, or null when it has none. */
export function guardrailOfRule(
  guardrails: readonly Guardrail[] | undefined,
  conventionId: string,
): Guardrail | null {
  return guardrails?.find((rule) => rule.conventionId === conventionId) ?? null;
}

/** The words a dispute carries: which kind it is, then the person's own reason. */
export function disputeReason(
  complaint: RuleComplaint,
  reason: string,
): string {
  const words = reason.replace(/\s+/g, " ").trim();
  const lead = complaint === "out-of-date" ? "Out of date" : "Wrong here";
  return `${lead}: ${words}`.slice(0, DISPUTE_REASON_MAX);
}

/** The body `harbor dispute` sends for a rule id, without the machine-only fields. */
export interface RuleDisputeBody {
  candidateKey: string;
  guardrailId: string;
  reason: string;
}

export function disputeBody(
  guardrail: Guardrail,
  complaint: RuleComplaint,
  reason: string,
): RuleDisputeBody {
  return {
    candidateKey: guardrail.matcher.id,
    guardrailId: guardrail.id,
    reason: disputeReason(complaint, reason),
  };
}

async function postDispute(
  workspaceId: string,
  body: RuleDisputeBody,
): Promise<void> {
  await api.post(
    `/workspaces/${workspaceId}/context/guardrails/disputes`,
    body,
  );
}

/** Every read that shows the rule, so the chat's lists and the sheets agree. */
function useRefreshRule(): () => void {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return () => {
    invalidateRuleCaches(queryClient, workspaceId);
    void queryClient.invalidateQueries({ queryKey: ["session-rules"] });
    void queryClient.invalidateQueries({ queryKey: ["recall-preview"] });
    // The knowledge manager's lists (`kmKeys.all`).
    void queryClient.invalidateQueries({ queryKey: ["km"] });
  };
}

/** The rule's new words. Errors are left to the caller, which says them in place. */
export function useEditRule() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const refresh = useRefreshRule();
  return useMutation({
    mutationFn: ({
      conventionId,
      text,
    }: {
      conventionId: string;
      text: string;
    }) => updateConvention(workspaceId, conventionId, { body: text }),
    onSuccess: refresh,
  });
}

/** Turn the rule off everywhere (archive), or back on (`on: true`). */
export function useTurnRule() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const refresh = useRefreshRule();
  return useMutation({
    mutationFn: async ({
      conventionId,
      on,
    }: {
      conventionId: string;
      on: boolean;
    }): Promise<void> => {
      if (on) {
        await updateConvention(workspaceId, conventionId, { status: "ACTIVE" });
      } else {
        await archiveConvention(workspaceId, conventionId);
      }
    },
    onSuccess: refresh,
  });
}

/** File "Wrong here" or "Out of date" against the guardrail made from the rule. */
export function useDisputeRule() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      guardrail,
      complaint,
      reason,
    }: {
      guardrail: Guardrail;
      complaint: RuleComplaint;
      reason: string;
    }) => postDispute(workspaceId, disputeBody(guardrail, complaint, reason)),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["guardrails", workspaceId],
      });
    },
  });
}
