import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { extractErrorMessage } from "./api-error";
import api from "./axios";
import type {
  ConventionCategory,
  ConventionSource,
  ContextScopeLevel,
} from "./conventions";
import { toastApiError, toastError } from "./error-toast";
import type {
  RecommendationSourceType,
  ReportingSessions,
} from "./recommendations";
import { useWorkspaceStore } from "../../stores/workspaces";

// The owner conflict inbox (routed queue) + resolve, and the measure-only
// telemetry read.

/** Which ladder rung decided (audit / "why … is suggested"). */
export type ConflictDecider =
  | "LADDER_CERTIFIED"
  | "LADDER_AUTHORITY"
  | "LADDER_CONFIDENCE"
  | "LADDER_CORROBORATION"
  | "LADDER_RECENCY"
  | "OWNER";

export type SubstantiveVerdict = "CHALLENGER_WINS" | "INCUMBENT_WINS";

export type ConflictLabel = "CONTRADICTS" | "REFINES" | "DUPLICATE";

export type ConflictResolveAction =
  | "KEEP_CHALLENGER"
  | "KEEP_INCUMBENT"
  | "KEEP_BOTH"
  /**
   * The owner wrote a third rule that replaces BOTH sides.
   */
  | "MERGE";

/**
 * who put one side of a pair there, and the
 * person's own words when they stated it to their agent. Optional because a
 * server older than the field sends neither.
 */
export interface RuleVoice {
  author?: { name: string | null; email: string } | null;
  statedBy?: string | null;
}

export interface RoutedConflict {
  id: string;
  detectedAt: string;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  /**
   * Live projected impact: the reporting sessions that will get a "corrected"
   * receipt if the incumbent is superseded, over the population it was counted
   * against.
   *
   * `null` means "this workspace has filed no session reports yet", which is a different sentence from "nobody
   * used this rule" and has to read as one.
   */
  reportingSessions: ReportingSessions | null;
  decidedBy: ConflictDecider | null;
  /** The merits winner ignoring owner-lock - drives which side the card suggests. */
  substantiveVerdict: SubstantiveVerdict | string | null;
  /**
   * CONTRADICTS for an opposed pair. DUPLICATE or REFINES for a capture held
   * beside a similar live rule, where
   * the label is only a hint and the card suggests no winner.
   */
  label: ConflictLabel;
  detectorScore: number | null;
  incumbent: {
    id: string;
    body: string;
    category: ConventionCategory;
    ownerId: string | null;
    source: ConventionSource;
    createdAt: string;
  } & RuleVoice;
  /**
   * Two shapes, and they are different sentences to a human.
   * `PROPOSAL`: a pending capture asking to come in; nothing is served yet.
   * `LANDED`: an approved rule already being injected, flagged as contradicting
   * the incumbent, so both sides of this card are live right now.
   */
  challenger: (
    | {
        kind: "PROPOSAL";
        recommendationId: string;
        body: string;
        category: ConventionCategory | null;
        sourceType: RecommendationSourceType | null;
        provenance: unknown;
        createdAt: string;
      }
    | {
        kind: "LANDED";
        conventionId: string;
        body: string;
        category: ConventionCategory | null;
        sourceType: RecommendationSourceType | null;
        provenance: unknown;
        createdAt: string;
      }
  ) &
    RuleVoice;
}

export interface ConflictResolveResult {
  conflictId: string;
  resolution: string;
  /**
   * Set on KEEP_CHALLENGER / KEEP_BOTH / MERGE - the convention now being
   * served (on MERGE, the rule the owner wrote in place of both).
   */
  conventionId?: string;
  /** True when this was a replay of the same action (idempotent). */
  idempotent?: boolean;
}

export interface MergeDraft {
  body: string;
  /**
   * TRUE when no model wrote this - the two rules stitched together, for the
   * owner to merge by hand. The card says so rather than passing a stitch off
   * as a synthesis.
   */
  fallback: boolean;
}

async function fetchRoutedConflicts(
  workspaceId: string,
): Promise<RoutedConflict[]> {
  const res = await api.get<{ success: boolean; data: RoutedConflict[] }>(
    `/workspaces/${workspaceId}/context/conflicts?status=routed`,
  );
  return res.data.data;
}

async function resolveConflictRequest(
  workspaceId: string,
  conflictId: string,
  action: ConflictResolveAction,
  mergedBody?: string,
): Promise<ConflictResolveResult> {
  const res = await api.post<{ success: boolean; data: ConflictResolveResult }>(
    `/workspaces/${workspaceId}/context/conflicts/${conflictId}/resolve`,
    // Only ever sent WITH `MERGE`: the server rejects a body on the keep
    // arms rather than ignoring it, because the two acts differ by how many
    // live rules get archived.
    action === "MERGE" ? { action, mergedBody } : { action },
  );
  return res.data.data;
}

export function useRoutedConflicts() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["conflicts", workspaceId, "routed"],
    queryFn: () => fetchRoutedConflicts(workspaceId),
    enabled: !!workspaceId,
  });
}

interface ResolveVars {
  conflictId: string;
  action: ConflictResolveAction;
  /** Required with `MERGE` - the rule that replaces both sides. */
  mergedBody?: string;
}

/**
 * Draft the merged rule. A read in every sense that matters (nothing in the
 * graph changes until the owner posts the draft back through `useResolveConflict`),
 * so it invalidates nothing and is never cached: the owner asked for this
 * draft, now, and a stale one from a previous visit would be a different rule.
 */
export function useDraftConflictMerge() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useMutation({
    mutationFn: async ({ conflictId }: { conflictId: string }) => {
      const res = await api.post<{ success: boolean; data: MergeDraft }>(
        `/workspaces/${workspaceId}/context/conflicts/${conflictId}/merge-draft`,
      );
      return res.data.data;
    },
    onError: (error) => {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (status === 403) {
        toastError("You don't have permission to resolve this conflict");
      } else if (status === 409) {
        toast.message("One of these rules is no longer active");
      } else {
        // The card falls back to the two rules stitched together, so this is a
        // note about the assist, not about the decision, which the owner can
        // still make in the box that just opened.
        toast.message("Couldn't draft a merge. Write it yourself below.");
      }
    },
  });
}

export function useResolveConflict() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const key = ["conflicts", workspaceId, "routed"] as const;

  return useMutation({
    mutationFn: ({ conflictId, action, mergedBody }: ResolveVars) =>
      resolveConflictRequest(workspaceId, conflictId, action, mergedBody),
    // Optimistically drop the card; restore on any error except a genuine 404.
    onMutate: async ({ conflictId }) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<RoutedConflict[]>(key);
      queryClient.setQueryData<RoutedConflict[]>(key, (old) =>
        (old ?? []).filter((c) => c.id !== conflictId),
      );
      return { previous };
    },
    onError: (error, _vars, context) => {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      // 404 = the conflict is genuinely gone → leave it removed. Any other
      // failure → restore the card so the owner can retry / see current state.
      if (status !== 404 && context?.previous) {
        queryClient.setQueryData(key, context.previous);
      }
      if (status === 403) {
        toastError("You don't have permission to resolve this conflict");
      } else if (status === 409) {
        // The old rule left the corpus while the card was open, so nobody
        // resolved anything: the card drops on the refetch and the new rule
        // approves from the queue as a plain proposal.
        toast.message(
          extractErrorMessage(error, "") === "Current rule is no longer active"
            ? "The current rule was archived already. Approve the new one from the queue."
            : "This conflict was already resolved",
        );
      } else if (status === 404) {
        toast.message("This conflict no longer exists");
      } else {
        toastApiError(
          "Couldn't resolve the conflict",
          error,
          "resolve conflict",
        );
      }
    },
    onSuccess: (result, { action }) => {
      if (result.idempotent) {
        toast.success("Already resolved");
        return;
      }
      const msg =
        action === "KEEP_CHALLENGER"
          ? "Kept the new rule and archived the old one"
          : action === "KEEP_BOTH"
            ? "Marked as not conflicting. Both rules stay."
            : action === "MERGE"
              ? "Merged. The new rule replaces both."
              : "Kept the current rule";
      toast.success(msg);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: key });
      // KEEP_CHALLENGER / KEEP_BOTH / MERGE mint a convention + resolve the challenger rec.
      queryClient.invalidateQueries({
        queryKey: ["recommendations", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["recommendation-count", workspaceId],
      });
      queryClient.invalidateQueries({ queryKey: ["conventions", workspaceId] });
      queryClient.invalidateQueries({
        queryKey: ["convention-stats", workspaceId],
      });
    },
  });
}
