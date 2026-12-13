import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { FACT_NOUN } from "@/lib/edition-copy";

import type { AtomAuthorIdentity } from "./atom-author";
import api from "./axios";
import { mergeBatches, summarizeBatch, type SettledBatch } from "./batch";
import { claimedDraftIds } from "./claimed-drafts";
import type { ConventionCategory, ContextScopeLevel } from "./conventions";
import { toastApiError, toastError } from "./error-toast";
import {
  DRAFT_FAMILIES,
  DRAFT_QUEUE_KEYS,
  dropDraftRows,
} from "./review-draft-cache";
import { useWorkspaceStore } from "../../stores/workspaces";
import { restoreRemovedRows } from "../utils/restore-removed-rows";

export type RecommendationStatus = "PENDING" | "APPROVED" | "DISMISSED";
export type RecommendationType = "CONVENTION" | "FACT" | "PATTERN" | "GOTCHA";
/**
 * Mirrors the Prisma `RecommendationSourceType` enum. Keep it complete: a
 * value missing here means a proposal from that source cannot be labelled at
 * all, because the union does not admit the string. `connector-registry.ts` is the one
 * place that maps these to a connector; add the value here and an entry there.
 */
export type RecommendationSourceType =
  | "CHAT"
  | "PR_REVIEW"
  | "TASK"
  | "MANUAL"
  // connector-sourced recommendations.
  | "SLACK"
  | "EMAIL"
  | "CALENDAR"
  | "TRANSCRIPT"
  | "NOTION"
  | "GOOGLE_DRIVE"
  | "LINEAR"
  // Its own value so the connector experiment can run the three doc stores as
  // each other's control; a shared bucket would merge them.
  | "CONFLUENCE"
  // Not `TASK` (the connector refuses issue rows) and not `CONFLUENCE` (a doc
  // store and a tracker in one bucket makes the per-connector bar unreadable).
  | "JIRA"
  // Its own value: a production error's cause is neither a tracker's
  // discussion nor a PR review.
  | "SENTRY";
export type RecommendationConfidence = "HIGH" | "MEDIUM" | "LOW";

export interface FactSummary {
  id: string;
  name: string;
  description: string;
  content: string;
  type: "FEEDBACK" | "PROJECT" | "REFERENCE";
  category: ConventionCategory;
  status: string;
  scopeLevel: string;
}

/**
 * Which coding agent's PR a row came from. Hand-mirrored
 * from the backend's `AgentPrMark` (`lib/types/knowledge-graph.ts`); `agent` and
 * `signal` stay plain strings so a value this build does not know yet still
 * renders instead of failing a type the wire never promised.
 */
export interface AgentPrProvenance {
  /** `claude` · `cursor` · `copilot` · `codex` · `jules` · `devin`. */
  agent: string;
  /** Which signal named it: `author` · `branch` · `trailer`. */
  signal: string;
  prNumber: number;
  /** The PR's head branch, e.g. `claude/fix-retry-x1`. */
  headRef?: string;
  fromReview: boolean;
}

export interface Recommendation {
  id: string;
  type: RecommendationType;
  body: string;
  category: ConventionCategory | null;
  status: RecommendationStatus;
  uniqueUserCount: number;
  storeKey: string | null;
  workspaceId: string;
  // The scope picked at capture, stored on the Recommendation row itself.
  // The /context Approve dialog seeds its scope selector from these.
  scopeLevel: ContextScopeLevel | null;
  spaceId: string | null;
  resolvedById: string | null;
  resolvedBy: {
    id: string;
    name: string | null;
    email: string;
    avatar: string | null;
  } | null;
  corrections: Array<{
    id: string;
    body: string;
    category: ConventionCategory;
    context: string | null;
    scopeLevel: ContextScopeLevel | null;
    spaceId: string | null;
    createdAt: string;
    createdBy: {
      id: string;
      name: string | null;
      email: string;
      avatar: string | null;
    };
  }>;
  fact: FactSummary | null;
  resolvedAt: string | null;
  /**
   * The day the rule this proposes stops being true: a connector's horizon, or
   * an agent capture's `until`. Approving copies it onto
   * the rule. Null = no end date.
   */
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
  // Provenance (populated MANUAL today; CHAT/PR_REVIEW/TASK
  // when upstream capture pipelines ship).
  sourceType: RecommendationSourceType | null;
  sourceId: string | null;
  sourceUrl: string | null;
  /**
   * The citation, as the distiller wrote it.
   *
   * Mirrors the backend's `AtomProvenance`
   * (`packages/backend/src/lib/types/knowledge-graph.ts`), the whole JSON
   * column the endpoint returns. Every field is optional: only source-control
   * connectors set `pr`/`repo`/`sha`, and older rows lack newer keys.
   */
  provenance: {
    /** What produced this row. `'connector'` = an external integration stream. */
    origin?: "connector";
    /** Connector source id - `"github"`, `"slack"`, … Resolved through `connectorForRecommendation`. */
    connectorId?: string;
    /** Deep link back to the source item - the clickable citation. */
    sourceUrl?: string;
    /**
     * The SHORT verbatim excerpt the rule was distilled from. Verbatim-matched
     * against the source at distill time (`distill-engine.ts` rejects a
     * candidate whose quote is not a substring) and secret-redacted before it
     * is staged, so it is safe to render.
     *
     * Bounded by `z.string().min(1)` and nothing else - there is no max.
     * Clamp it at the call site.
     */
    sourceQuote?: string;
    /** ISO - when the candidate was distilled from the source. */
    capturedAt?: string;
    /**
     * ISO, when the quoted message was written at the source. When absent,
     * fall back to `capturedAt`.
     */
    validAt?: string;
    /** Resolved internal user id of the source actor, when identity matched. */
    resolvedUserId?: string;
    /** Source-control pointer: `owner/repo#number` (GitHub) / `group/project!iid` (GitLab). */
    pr?: string;
    /** Source-control pointer: `owner/repo`. */
    repo?: string;
    /** Source-control pointer: the merge commit SHA. */
    sha?: string;
    /**
     * The row came from a pull request a coding agent opened. Mirror of the backend's `AgentPrMark`. `fromReview` is true when
     * the quoted text is a person's review of that PR; such a row is always
     * held here for a person, whatever the capture mode.
     */
    agentPr?: AgentPrProvenance;
  } | null;
  /**
   * The person `provenance.identityId` names, resolved by the server
   * (`attachAuthorIdentities`) because the id sits in a JSON column with no
   * relation behind it. Absent on a row nobody external authored.
   *
   * Read through `atomAuthor` + `writingAuthor`. A queue row may only claim
   * somebody wrote something on the strength of this; falling back to whoever
   * approved it would misattribute it.
   */
  authorIdentity?: AtomAuthorIdentity | null;
  confidence: RecommendationConfidence | null;
  /**
   * What the agent that captured this said it was looking at.
   *
   * Not a column on this row: it lives on the staged chunk the capture landed
   * in, and `listProposals` joins it back on. Absent when the proposal did not
   * come from an agent capture, or the agent attached nothing.
   *
   * Hand-mirrored from the backend's `CaptureEvidence`, as `provenance`
   * mirrors `AtomProvenance`: this package does not depend on `@harbor/ai`.
   */
  evidence?: {
    files?: string[];
    snippets?: string[];
    atomIds?: string[];
    /**
     * The person's exact words, when a person stated the rule to their agent.
     * Present on a rule's own `GET /recommendations/:id` as well as the queue,
     * because such a rule usually goes live without sitting in the queue.
     */
    statedBy?: string;
  } | null;
  /**
   * The repo file `harbor init` read this rule out of (`CLAUDE.md`,
   * `AGENTS.md`), or `null` when the row is not a rules import.
   *
   * The import is filed under the person who ran `init`, so `originator` on
   * such a row is who imported it, not who wrote it. Joined off the staged
   * chunk's session id. The queue renders it through `provenanceForRec`, the
   * drawer through `OriginBlock`.
   */
  importedFrom?: string | null;
  /**
   * The remote of the repo the row came from (`https://github.com/org/repo`),
   * when a capture or a rules import named one. The queue names it beside
   * `importedFrom`, since one Space can hold several repos.
   */
  originRepoUrl?: string | null;
  /**
   * The agent sessions it was captured in (the queue's list only), so a chat
   * on Threads can show what it left waiting. Empty or absent when no agent
   * session captured it, or on a server older than the field.
   */
  sessionIds?: string[];
  /**
   * Why it waits for a person, as a sentence that completes "Waiting
   * because". Null when nothing decided to hold it (a person posted it).
   */
  heldBecause?: string | null;
  /**
   * The id behind `heldBecause` (`"outside_author"`, `"shell"`, ...): the
   * server's `HoldReason`, typed loosely so a new reason cannot break a client.
   * Null when nothing held it.
   */
  holdReason?: string | null;
  relatedAtomIds: string[];
  bodyHash: string | null;
  suppressedAt: string | null;
  capturedBy: string | null;
  // Who recorded the capture. Attribution only; it does not narrow visibility.
  originatorId: string | null;
  originator: {
    id: string;
    name: string | null;
    email: string;
    avatar: string | null;
  } | null;
}

export interface RecommendationFilters {
  status?: RecommendationStatus;
  type?: RecommendationType;
}

export interface ApproveParams {
  recommendationId: string;
  body?: string;
  name?: string;
  description?: string;
  content?: string;
  scopeLevel?: string;
  spaceId?: string;
}

interface ApproveResult {
  recommendationId: string;
  conventionId?: string;
  factId?: string;
}

/**
 * Rows per `bulk-approve` request. **Must not exceed the backend's
 * `MAX_BULK_APPROVE_ITEMS`**, which rejects a larger array with a 400.
 */
export const BULK_APPROVE_CHUNK = 50;

interface BulkApproveRow {
  ok: boolean;
  recommendationId: string;
  conventionId?: string;
  factId?: string;
  status?: number;
  error?: string;
}

interface BulkApproveResponse {
  approved: number;
  failed: number;
  results: BulkApproveRow[];
}

/**
 * Approve N recommendations through the one bulk endpoint, which walks the
 * rows one at a time inside a single request (concurrent single approvals
 * contend for one workspace row lock and time out).
 *
 * Chunks are issued sequentially, and a failed chunk does not discard the ones
 * that landed: the result reports every write that succeeded.
 */
/** See `bulkDismissPath` below: shared with the unload flush. */
export function bulkApprovePath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/recommendations/bulk-approve`;
}

export async function bulkApproveRecommendations(
  workspaceId: string,
  items: readonly ApproveParams[],
): Promise<SettledBatch> {
  const parts: SettledBatch[] = [];

  for (let i = 0; i < items.length; i += BULK_APPROVE_CHUNK) {
    const chunk = items.slice(i, i + BULK_APPROVE_CHUNK);
    try {
      const res = await api.post<{
        success: boolean;
        data: BulkApproveResponse;
      }>(bulkApprovePath(workspaceId), { items: chunk });
      const { approved, failed, results } = res.data.data;
      const firstFailure = results.find((r) => !r.ok);
      parts.push({
        succeeded: approved,
        failed,
        ...(firstFailure ? { firstError: firstFailure.error } : {}),
      });
    } catch (error) {
      // The request itself failed, so there is no per-row verdict: count the
      // whole chunk as failed. Earlier chunks keep their results.
      parts.push({ succeeded: 0, failed: chunk.length, firstError: error });
    }
  }

  return mergeBatches(parts);
}

/**
 * Rows per `bulk-dismiss` request. Must not exceed the backend's
 * `MAX_BULK_DISMISS_ITEMS`, which rejects a larger array with a 400.
 */
export const BULK_DISMISS_CHUNK = 50;

interface BulkDismissResponse {
  dismissed: number;
  failed: number;
  results: Array<{
    ok: boolean;
    recommendationId: string;
    status?: number;
    error?: string;
  }>;
}

/** The path both the chunked writer and the unload flush POST to. */
export function bulkDismissPath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/recommendations/bulk-dismiss`;
}

/**
 * Dismiss N recommendations through the one bulk endpoint, which walks the
 * rows one at a time inside a single request (dismiss takes the same
 * `Workspace.contextVersion` row lock as approve).
 *
 * Chunks are issued sequentially and a failed chunk does not discard the ones
 * that landed, as in `bulkApproveRecommendations`.
 */
export async function bulkDismissRecommendations(
  workspaceId: string,
  recommendationIds: readonly string[],
): Promise<SettledBatch> {
  const parts: SettledBatch[] = [];

  for (let i = 0; i < recommendationIds.length; i += BULK_DISMISS_CHUNK) {
    const chunk = recommendationIds.slice(i, i + BULK_DISMISS_CHUNK);
    try {
      const res = await api.post<{
        success: boolean;
        data: BulkDismissResponse;
      }>(bulkDismissPath(workspaceId), { recommendationIds: chunk });
      const { dismissed, failed, results } = res.data.data;
      const firstFailure = results.find((r) => !r.ok);
      parts.push({
        succeeded: dismissed,
        failed,
        ...(firstFailure ? { firstError: firstFailure.error } : {}),
      });
    } catch (error) {
      // The request itself failed, so there is no per-row verdict: count the
      // whole chunk as failed. Earlier chunks keep their results.
      parts.push({ succeeded: 0, failed: chunk.length, firstError: error });
    }
  }

  return mergeBatches(parts);
}

async function fetchRecommendations(
  workspaceId: string,
  filters?: RecommendationFilters,
): Promise<Recommendation[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);
  if (filters?.type) params.set("type", filters.type);

  const query = params.toString();
  const url = `/workspaces/${workspaceId}/context/recommendations${query ? `?${query}` : ""}`;
  const res = await api.get<{ success: boolean; data: Recommendation[] }>(url);
  return res.data.data;
}

async function fetchRecommendation(
  workspaceId: string,
  recommendationId: string,
): Promise<Recommendation> {
  const res = await api.get<{ success: boolean; data: Recommendation }>(
    `/workspaces/${workspaceId}/context/recommendations/${recommendationId}`,
  );
  return res.data.data;
}

// Exported for `inbox-batch.ts`, the inbox's one batch writer. Everything else
// goes through the hooks below - a raw call skips the cache invalidation.
export async function approveRecommendation(
  workspaceId: string,
  params: ApproveParams,
): Promise<ApproveResult> {
  const { recommendationId, ...editFields } = params;
  const res = await api.post<{
    success: boolean;
    data: ApproveResult;
  }>(
    `/workspaces/${workspaceId}/context/recommendations/${recommendationId}/approve`,
    editFields,
  );
  return res.data.data;
}

export async function dismissRecommendation(
  workspaceId: string,
  recommendationId: string,
): Promise<void> {
  await api.post(
    `/workspaces/${workspaceId}/context/recommendations/${recommendationId}/dismiss`,
  );
}

export function useRecommendations(filters?: RecommendationFilters) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["recommendations", workspaceId, filters],
    queryFn: () => fetchRecommendations(workspaceId, filters),
    enabled: !!workspaceId,
  });
}

export function useRecommendation(recommendationId: string | null) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["recommendation", workspaceId, recommendationId],
    queryFn: () => fetchRecommendation(workspaceId, recommendationId!),
    enabled: !!workspaceId && !!recommendationId,
  });
}

export function useApproveRecommendation() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: ApproveParams) =>
      approveRecommendation(workspaceId, params),
    // The row leaves the queue on the click, not on the response.
    onMutate: (params) =>
      beginOptimisticRemoval(queryClient, workspaceId, [
        params.recommendationId,
      ]),
    onSuccess: (result) => {
      // One family, named by the server, instead of all three on spec.
      const minted = familyOfApproval(result);
      invalidateInboxCaches(queryClient, workspaceId, minted ? [minted] : []);

      // Keyed off the family the server says it minted.
      const familyToast: Record<MintedFamily, string> = {
        convention: "Suggestion approved. The rule is live.",
        memory: `Suggestion approved. The ${FACT_NOUN} is live.`,
      };
      toast.success(minted ? familyToast[minted] : "Suggestion approved");
    },
    onError: (error, _params, context) => {
      // Put the row back before saying so: a toast over a list that already
      // dropped the row tells the user two different things.
      context?.rollback();
      // Then read the truth: the rollback is a guess about this one row, and
      // a failed write's partial effect is unknown, so every family refreshes.
      invalidateInboxCaches(queryClient, workspaceId);
      toastApiError(
        "Couldn't approve this suggestion",
        error,
        "approve recommendation",
      );
    },
  });
}

/**
 * File this proposal against the rule it contradicts, for that rule's
 * owner to decide.
 *
 * `routed: false` is a success, and the caller must read it. The server
 * returns it when there was nothing to file: the pair is already open, most
 * often because the capture-time detector filed it first. Treating that as an
 * error would tell the reviewer their decision failed when it had already been
 * taken; treating it as an ordinary success would claim a write that did not
 * happen. It is "already routed".
 */
export interface RouteToOwnerResult {
  routed: boolean;
  conflictId: string | null;
  resolution: string | null;
}

async function routeRecommendationToOwner(
  workspaceId: string,
  recommendationId: string,
  incumbentId: string,
): Promise<RouteToOwnerResult> {
  const res = await api.post<{ success: boolean; data: RouteToOwnerResult }>(
    `/workspaces/${workspaceId}/context/recommendations/${recommendationId}/route-to-owner`,
    { incumbentId },
  );
  return res.data.data;
}

export function useRouteToOwner() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: ({
      recommendationId,
      incumbentId,
    }: {
      recommendationId: string;
      incumbentId: string;
    }) =>
      routeRecommendationToOwner(workspaceId, recommendationId, incumbentId),
    onSuccess: (result) => {
      // The proposal stays PENDING - routing decides nothing, it asks
      // somebody. So the inbox caches are invalidated (the row's conflict state
      // changed) but no family is named: nothing was minted.
      invalidateInboxCaches(queryClient, workspaceId, []);
      // The owner inbox is the surface that just gained a row.
      queryClient.invalidateQueries({
        queryKey: ["conflicts", workspaceId, "routed"],
      });
      toast.success(
        result.routed
          ? "Routed to the rule’s owner"
          : "Already routed: the owner has this",
      );
    },
    onError: (error) =>
      toastApiError(
        "Could not route this to the owner",
        error,
        "route conflict to owner",
      ),
  });
}

// contradiction preview at
// approve time.
export type ContradictionSeverity = "POTENTIAL" | "WARN" | "BLOCK";
export type ContradictionKind = "NEAR_DUPLICATE" | "NEGATION" | "SEMANTIC";

/**
 * A count and the population it was counted over, or an honest refusal to say.
 *
 * `null` ("we did not look", rendered as a dash) differs from `{served: 0}`
 * ("we looked and nobody used it"). `null` means no session reports in the
 * window. Counts are "reporting sessions": a `session_citations` row exists
 * only for a session that closed and reported.
 */
export interface ReportingSessions {
  served: number;
  total: number;
}

export interface ContradictionCandidate {
  id: string;
  body: string;
  category: ConventionCategory;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  score: number;
  severity: ContradictionSeverity;
  kind: ContradictionKind;
  reason: string;
  /**
   * The blast radius, present only on the candidates that interrupt (WARN
   * and BLOCK). `null` on a POTENTIAL row because none was asked for, and on an
   * interrupting row because the workspace has not reported yet.
   */
  reportingSessions: ReportingSessions | null;
  ownerId: string | null;
  /**
   * `ownerId !== null && !autoProvisional`, computed server-side by the same
   * predicate the adjudication ladder uses.
   *
   * This is what the screen may honestly say, and "certified" is not.
   * `Convention` has no certification field, certifier or date; owner-locked is
   * the real thing that makes the ladder route to a human instead of
   * auto-superseding.
   */
  ownerLocked: boolean;
  createdAt: string | null;
}

export interface ContradictionResult {
  candidates: ContradictionCandidate[];
  usedLlm: boolean;
  supported: boolean;
}

interface ContradictionsQuery {
  body?: string;
  scopeLevel?: ContextScopeLevel;
  spaceId?: string;
}

async function fetchContradictions(
  workspaceId: string,
  recommendationId: string,
  query: ContradictionsQuery,
): Promise<ContradictionResult> {
  const params = new URLSearchParams();
  if (query.body) params.set("body", query.body);
  if (query.scopeLevel) params.set("scopeLevel", query.scopeLevel);
  if (query.spaceId) params.set("spaceId", query.spaceId);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  const response = await api.get<{
    success: boolean;
    data: ContradictionResult;
  }>(
    `/workspaces/${workspaceId}/context/recommendations/${recommendationId}/contradictions${suffix}`,
  );
  return response.data.data;
}

export function useRecommendationContradictions(
  recommendationId: string | null,
  query: ContradictionsQuery,
  enabled: boolean,
) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: [
      "recommendation-contradictions",
      workspaceId,
      recommendationId,
      query.body,
      query.scopeLevel,
      query.spaceId,
    ],
    queryFn: () => fetchContradictions(workspaceId, recommendationId!, query),
    enabled: !!workspaceId && !!recommendationId && enabled,
    staleTime: 30_000,
  });
}

/**
 * The knowledge families an approve can mint, and the caches each owns.
 *
 * Not `inbox-batch.ts`'s `InboxFamily`, which names what a selected row is
 * (and includes `"recommendation"`); this names what an approve produced.
 */
export type MintedFamily = "convention" | "memory";

const FAMILY_CACHES: Record<MintedFamily, readonly string[]> = {
  // `always-on-rules` because an approved rule can carry `alwaysInject`, and
  // that endpoint returns the same row - see `invalidateRuleCaches`.
  convention: ["conventions", "convention-stats", "always-on-rules"],
  memory: ["facts", "fact-stats"],
};

const EVERY_FAMILY: readonly MintedFamily[] = ["convention", "memory"];

/** Which family a completed approve actually minted, if the server said. */
export function familyOfApproval(result: ApproveResult): MintedFamily | null {
  if (result.conventionId) return "convention";
  if (result.factId) return "memory";
  return null;
}

/**
 * Refresh what a resolved proposal actually touched.
 *
 * `families` narrows the refresh to what the approve minted (see
 * `familyOfApproval`); omitting it refreshes every family. The proposals list
 * and its count always refresh.
 */
export function invalidateInboxCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  families: readonly MintedFamily[] = EVERY_FAMILY,
): void {
  const keys = [
    "recommendations",
    "recommendation-count",
    ...families.flatMap((family) => FAMILY_CACHES[family]),
  ];
  for (const key of keys) {
    queryClient.invalidateQueries({ queryKey: [key, workspaceId] });
  }
}

/**
 * Take resolved proposals out of the inbox caches now, and hand back the way
 * to put them back.
 *
 * Snapshots every `["recommendations", workspaceId, filters]` list, since
 * `/review` mounts more than one filter; rollback writes them back.
 *
 * A proposal takes the draft it claims with it: `claimedDraftIds` hides a
 * connector-gated candidate's draft only while the proposal is in this cache,
 * so dropping the proposal alone would unmask its twin.
 */
export function dropFromInboxCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  ids: readonly string[],
): () => void {
  const gone = new Set(ids);
  const snapshots = queryClient.getQueriesData<Recommendation[]>({
    queryKey: ["recommendations", workspaceId],
  });

  /**
   * Read the claims off the proposals before they leave the cache.
   *
   * A memory draft is addressed by an id only the proposal row carries
   * (`rec.fact.id`). A convention points back with `recommendationId`,
   * so that arm reads `gone` directly.
   */
  const claimed = claimedDraftIds(
    snapshots
      .flatMap(([, rows]) => rows ?? [])
      .filter((row) => gone.has(row.id)),
  );

  for (const [key, rows] of snapshots) {
    if (!rows) continue;
    queryClient.setQueryData(
      key,
      rows.filter((row) => !gone.has(row.id)),
    );
  }

  const restoreDrafts = dropDraftRows(
    queryClient,
    workspaceId,
    DRAFT_FAMILIES,
    (family, row) => {
      if (family === "convention") {
        return !!row.recommendationId && gone.has(row.recommendationId);
      }
      return claimed.memoryIds.has(row.id);
    },
  );

  const countKey = ["recommendation-count", workspaceId];
  const previousCount = queryClient.getQueryData<number>(countKey);
  if (typeof previousCount === "number") {
    queryClient.setQueryData(countKey, Math.max(0, previousCount - gone.size));
  }

  // Only this drop's own rows and its own decrement go back: a whole snapshot
  // written back would resurrect rows another approve removed meanwhile.
  const decrement =
    typeof previousCount === "number"
      ? previousCount - Math.max(0, previousCount - gone.size)
      : 0;
  return () => {
    for (const [key, rows] of snapshots) {
      if (!rows) continue;
      queryClient.setQueryData<Recommendation[]>(key, (current) =>
        current ? restoreRemovedRows(current, rows, gone) : current,
      );
    }
    restoreDrafts();
    if (decrement > 0) {
      queryClient.setQueryData<number>(countKey, (current) =>
        typeof current === "number" ? current + decrement : current,
      );
    }
  };
}

/**
 * Stop in-flight proposal refetches before writing an optimistic removal.
 *
 * Without this a GET already on the wire lands after the `setQueryData` and
 * puts the row back, a flicker. The three draft queues are cancelled too,
 * because the drop also writes them.
 */
async function beginOptimisticRemoval(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  ids: readonly string[],
): Promise<{ rollback: () => void }> {
  await cancelInboxReads(queryClient, workspaceId);
  return { rollback: dropFromInboxCaches(queryClient, workspaceId, ids) };
}

/** Stop every in-flight read of the caches an optimistic proposal drop writes. */
export function cancelInboxReads(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
): Promise<void[]> {
  return Promise.all(
    ["recommendations", ...DRAFT_QUEUE_KEYS].map((key) =>
      queryClient.cancelQueries({ queryKey: [key, workspaceId] }),
    ),
  );
}

// Bulk resolve: a learning recorded with a multi-Space scope fans out to one
// PENDING recommendation per Space (all sharing `sourceId`). The inbox collapses
// those into a single row, so Approve/Dismiss act on every Space at once. Each
// id keeps its own scope, so approving the group writes the convention to every
// selected Space. One bulk request; the endpoint returns a verdict per row.
export function useBulkApproveRecommendations() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (recommendationIds: string[]) =>
      bulkApproveRecommendations(
        workspaceId,
        recommendationIds.map((recommendationId) => ({ recommendationId })),
      ),
    onMutate: (recommendationIds) =>
      beginOptimisticRemoval(queryClient, workspaceId, recommendationIds),
    onSuccess: (result, recommendationIds) => {
      // Not narrowed like the single-row approve: the batch reports counts, not
      // the `ApproveResult`s, so which families it minted is unknown.
      invalidateInboxCaches(queryClient, workspaceId);
      const { text, tone } = summarizeBatch({
        verb: "Approved",
        written: result.succeeded,
        failed: result.failed,
      });
      if (tone === "error") toastError(text);
      else if (recommendationIds.length > 1) toast.success(text);
      else toast.success("Suggestion approved");
    },
    onError: (error, ids, context) => {
      // Reached only if the runner itself throws; per-row rejections are
      // counted above. Roll back, then invalidate anyway to settle the state.
      context?.rollback();
      invalidateInboxCaches(queryClient, workspaceId);
      toastApiError(
        ids.length > 1
          ? "Couldn't approve these suggestions"
          : "Couldn't approve this suggestion",
        error,
        "bulk approve recommendations",
      );
    },
  });
}

export function useBulkDismissRecommendations() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (recommendationIds: string[]) =>
      bulkDismissRecommendations(workspaceId, recommendationIds),
    onMutate: (recommendationIds) =>
      beginOptimisticRemoval(queryClient, workspaceId, recommendationIds),
    onSuccess: (result, recommendationIds) => {
      // Every family: a dismiss mints nothing but archives the linked
      // Fact and unlinks the Convention.
      invalidateInboxCaches(queryClient, workspaceId);
      const { text, tone } = summarizeBatch({
        verb: "Dismissed",
        written: result.succeeded,
        failed: result.failed,
      });
      if (tone === "error") toastError(text);
      else if (recommendationIds.length > 1) toast.success(text);
      else toast.success("Suggestion dismissed");
    },
    onError: (error, ids, context) => {
      context?.rollback();
      invalidateInboxCaches(queryClient, workspaceId);
      toastApiError(
        ids.length > 1
          ? "Couldn't dismiss these suggestions"
          : "Couldn't dismiss this suggestion",
        error,
        "bulk dismiss recommendations",
      );
    },
  });
}
