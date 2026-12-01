import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { QuietOption } from "./archive-undo";
import type { AtomAuthorIdentity } from "./atom-author";
import api from "./axios";
import { toastApiError } from "./error-toast";
import type { RecommendationSourceType } from "./recommendations";
import { useWorkspaceStore } from "../../stores/workspaces";

export type ConventionCategory =
  | "CODING"
  | "TESTING"
  | "ARCHITECTURE"
  | "TOOLING"
  | "STYLE"
  | "WORKFLOW"
  | "OTHER";

export type ConventionSource =
  | "MANUAL"
  | "CORRECTION"
  | "IMPORTED"
  | "EXTRACTED";

export type ConventionStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";

// Capture-kind preserved from the source Recommendation at approve time.
// Null for MANUAL/IMPORTED rows (no upstream Recommendation).
//
// `FACT` is included because the database column (`LearningKind`) has
// four values and such rows exist. Do not narrow this type: readers that map
// all four are correct whichever way the writer behaves.
export type ConventionKind = "CONVENTION" | "PATTERN" | "GOTCHA" | "FACT";

// Mirrors the Prisma `ContextScopeLevel` enum. A space is the narrowest scope
// an atom can have.
export type ContextScopeLevel = "WORKSPACE" | "PROJECT";

// Owner / lastReviewedAt live here so library + drawer can
// render stewardship without re-fetching User by id. Same select shape as
// createdBy keeps the FE owner→createdBy fallback trivial.
export interface ContextAtomOwner {
  id: string;
  name: string | null;
  email: string;
  avatar: string | null;
}

export interface Convention {
  id: string;
  body: string;
  category: ConventionCategory;
  source: ConventionSource;
  status: ConventionStatus;
  kind: ConventionKind | null;
  context: string | null;
  injectionCount: number;
  scopeLevel: ContextScopeLevel;
  workspaceId: string;
  /**
   * The MIRROR column - `spaceIds[0]`. It is what every pre-slice-4 reader
   * uses and it is kept in step by the service, but it is not reach.
   */
  spaceId: string | null;
  /**
   * The target SET, which IS reach.
   * Optional on the type because a row serialized before the column existed
   * carries none; readers fall back to `spaceId`, as the server does.
   */
  spaceIds?: string[];
  createdById: string;
  ownerId: string | null;
  lastReviewedAt: string | null;
  /**
   * the day this rule stops being true. The daily expiry
   * sweep archives it after that day. Null = it never expires. Optional on the
   * type because a row serialized by an older server carries none.
   */
  expiresAt?: string | null;
  recommendationId: string | null;
  agentRole: string | null;
  // Always-on directive - force-injected in scope on every session. Managed on
  // the /context/always-on page; excluded from this Rules library list's UI.
  alwaysInject: boolean;
  // Auto-mode: `autoApproved` = the rule was inserted by auto-mode
  // rather than a human click; `autoProvisional` = it is an UNPROVEN auto-inserted
  // shared rule, down-weighted in recall and subject to earn-or-die decay until a
  // genuine reinforcement graduates it (then autoProvisional flips false).
  autoApproved: boolean;
  autoProvisional: boolean;
  createdBy: ContextAtomOwner;
  /**
   * Whose knowledge this is, when it came from outside Harbor. Null for
   * hand-written rules.
   *
   * Read it through `atomAuthor`, not on its own: a linked identity outranks
   * `createdBy`, and an unlinked one is a person with no account who still has
   * to be named.
   *
   * Optional, like `Convention.spaceIds`: fall back when the field is absent.
   */
  authorIdentity?: AtomAuthorIdentity | null;
  owner: ContextAtomOwner | null;
  space: { id: string; name: string } | null;
  // The originating recommendation, for auto-added
  // provenance: `uniqueUserCount` distinct users independently recorded a Tier-B
  // emergence rule ("rediscovered by N"); null for a directly-created rule.
  // `sourceType` names its origin for `/knowledge`'s Source menu; optional.
  recommendation: {
    uniqueUserCount: number;
    capturedBy: string | null;
    sourceType?: RecommendationSourceType | null;
  } | null;
  // Provenance: the uploaded document this rule was extracted from. Null for
  // every other origin (agent capture, a manual write, an import), which is why
  // the inbox falls back to "drafted by <user>" rather than assuming a file.
  // Pairs with `context`, which holds the verbatim span the rule rests on.
  knowledgeSource: { id: string; name: string; fileName: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConventionStats {
  total: number;
  active: number;
  draft: number;
  archived: number;
  totalInjections: number;
  byCategory: Record<string, number>;
  bySource: Record<string, number>;
}

export interface ConventionFilters {
  status?: ConventionStatus;
  category?: ConventionCategory;
  source?: ConventionSource;
  spaceId?: string;
  scopeLevel?: ContextScopeLevel;
  /** Narrow the inbox to the rules one uploaded document produced. */
  sourceId?: string;
}

async function fetchConventions(
  workspaceId: string,
  filters?: ConventionFilters,
): Promise<Convention[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);
  if (filters?.category) params.set("category", filters.category);
  if (filters?.source) params.set("source", filters.source);
  if (filters?.spaceId) params.set("spaceId", filters.spaceId);
  if (filters?.scopeLevel) params.set("scopeLevel", filters.scopeLevel);
  if (filters?.sourceId) params.set("sourceId", filters.sourceId);

  const query = params.toString();
  const url = `/workspaces/${workspaceId}/context/conventions${query ? `?${query}` : ""}`;
  const res = await api.get<{ success: boolean; data: Convention[] }>(url);
  return res.data.data;
}

/**
 * Exported for guard rules from a sentence (`useSaveIntentGuardrails`), which
 * saves the sentence as a rule and its guardrails in one press, with one toast.
 */
export async function createConvention(
  workspaceId: string,
  data: {
    body: string;
    category: ConventionCategory;
    spaceId?: string;
    // The reach write. `spaceId` stays accepted for older callers.
    spaceIds?: string[];
    scopeLevel?: ContextScopeLevel;
    status?: ConventionStatus;
  },
): Promise<Convention> {
  const res = await api.post<{ success: boolean; data: Convention }>(
    `/workspaces/${workspaceId}/context/conventions`,
    data,
  );
  return res.data.data;
}

// Exported for `inbox-batch.ts`: a row the reviewer retargeted with the inbox's
// `Space ▾` cannot take the bulk-status route, which carries a status and no
// scope. It is written one row at a time, through this - the same PATCH the
// inline editor's Approve issues.
export async function updateConvention(
  workspaceId: string,
  conventionId: string,
  data: {
    body?: string;
    category?: ConventionCategory;
    status?: ConventionStatus;
    spaceId?: string | null;
    spaceIds?: string[];
    scopeLevel?: ContextScopeLevel;
    // `null` un-owns the row; omitting leaves owner untouched.
    ownerId?: string | null;
    lastReviewedAt?: string | null;
    // `null` clears the end date; omitting leaves it.
    expiresAt?: string | null;
  },
): Promise<Convention> {
  const res = await api.patch<{ success: boolean; data: Convention }>(
    `/workspaces/${workspaceId}/context/conventions/${conventionId}`,
    data,
  );
  return res.data.data;
}

// Exported for `inbox-batch.ts` - the inbox's batch dismiss issues the SAME
// DELETE the single-row dismiss issues, so the two paths cannot diverge.
/**
 * The one convention row's URL. Exported so `inbox-batch.ts`'s unload flush
 * addresses exactly what `archiveConvention` addresses - a second hand-written
 * copy of a path is how a flush ends up POSTing into a 404 nobody sees.
 */
export function conventionPath(
  workspaceId: string,
  conventionId: string,
): string {
  return `/workspaces/${workspaceId}/context/conventions/${conventionId}`;
}

export async function archiveConvention(
  workspaceId: string,
  conventionId: string,
): Promise<Convention> {
  const res = await api.delete<{ success: boolean; data: Convention }>(
    conventionPath(workspaceId, conventionId),
  );
  return res.data.data;
}

/**
 * Refresh both lists one rule lives in.
 *
 * A workspace rule with `alwaysInject` is returned by both `/context/conventions`
 * and `/context/always-on-rules`, and `/knowledge` renders the union.
 * Invalidating only one key would leave the row on the page, so both writers
 * go through here.
 */
export function invalidateRuleCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
): void {
  for (const key of ["conventions", "convention-stats", "always-on-rules"]) {
    queryClient.invalidateQueries({ queryKey: [key, workspaceId] });
  }
}

export function useConventions(filters?: ConventionFilters) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["conventions", workspaceId, filters],
    queryFn: () => fetchConventions(workspaceId, filters),
    enabled: !!workspaceId,
  });
}

export function useCreateConvention() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (data: {
      body: string;
      category: ConventionCategory;
      spaceId?: string;
      spaceIds?: string[];
      scopeLevel?: ContextScopeLevel;
      status?: ConventionStatus;
    }) => createConvention(workspaceId, data),
    onSuccess: () => {
      invalidateRuleCaches(queryClient, workspaceId);
      toast.success("Convention created");
    },
    onError: (error) => {
      toastApiError("Couldn't create the rule", error, "create convention");
    },
  });
}

export function useUpdateConvention() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: {
      conventionId: string;
      data: {
        body?: string;
        category?: ConventionCategory;
        status?: ConventionStatus;
        spaceId?: string | null;
        spaceIds?: string[];
        scopeLevel?: ContextScopeLevel;
        ownerId?: string | null;
        lastReviewedAt?: string | null;
        expiresAt?: string | null;
      };
    }) => updateConvention(workspaceId, params.conventionId, params.data),
    onSuccess: () => {
      invalidateRuleCaches(queryClient, workspaceId);
      toast.success("Convention updated");
    },
    onError: (error) => {
      toastApiError("Couldn't save the rule", error, "update convention");
    },
  });
}

/** `quiet`: the caller says the archive's one toast, with its Undo. */
export function useArchiveConvention({ quiet = false }: QuietOption = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (conventionId: string) =>
      archiveConvention(workspaceId, conventionId),
    onSuccess: () => {
      invalidateRuleCaches(queryClient, workspaceId);
      if (!quiet) toast.success("Convention archived");
    },
    onError: (error) => {
      toastApiError("Couldn't archive the rule", error, "archive convention");
    },
  });
}

// Exported for `inbox-batch.ts`. Verified equivalent to the single-row
// DRAFT→ACTIVE path before it was used for approval: `bulkUpdateStatus` runs
// `archiveContradicting` AND `fireKgHook(conv,'upsert')` per row
// (`convention.service.ts:563-577`), the same two side-effects as `update()`
// (`:416-445`), and the controller asserts manage permission per DISTINCT scope
// before writing anything (`convention.controller.ts:265-279`).
/** See `conventionPath` - shared with the unload flush. */
export function conventionBulkStatusPath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/conventions/bulk-status`;
}

export async function bulkUpdateConventionStatus(
  workspaceId: string,
  ids: string[],
  status: "ACTIVE" | "ARCHIVED",
): Promise<{ updated: number }> {
  const res = await api.patch<{
    success: boolean;
    data: { updated: number };
  }>(conventionBulkStatusPath(workspaceId), {
    ids,
    status,
  });
  return res.data.data;
}

/** `quiet`: the caller says one toast for a gesture across several kinds. */
export function useBulkUpdateConventionStatus({
  quiet = false,
}: QuietOption = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: { ids: string[]; status: "ACTIVE" | "ARCHIVED" }) =>
      bulkUpdateConventionStatus(workspaceId, params.ids, params.status),
    onSuccess: (_data, variables) => {
      invalidateRuleCaches(queryClient, workspaceId);
      if (quiet) return;
      toast.success(
        `${variables.ids.length} convention(s) ${variables.status === "ACTIVE" ? "activated" : "archived"}`,
      );
    },
    onError: (error, variables) => {
      toastApiError(
        variables.status === "ACTIVE"
          ? "Couldn't activate these rules"
          : "Couldn't archive these rules",
        error,
        "bulk update convention status",
      );
    },
  });
}

// Bulk re-scope. Backend lives at PATCH
// /workspaces/:id/context/conventions/bulk-rescope; the controller already
// enforces source + dest permission gating and emits a RESCOPE audit row per
// row that actually transitions. `updated` = rows whose updateMany matched;
// `rescoped` = rows whose (scopeLevel, spaceId) actually changed
// (so the toast can show "12 updated · 2 already there").
export interface BulkRescopeParams {
  ids: string[];
  scopeLevel: ContextScopeLevel;
  spaceId?: string | null;
  /**
   * The reach writer. The memory client has its own copy of this shape; `Fact` deliberately ignores it, and
   * the dialog is what stops a set being sent when one is selected.
   */
  spaceIds?: string[];
}

export interface BulkRescopeResult {
  updated: number;
  rescoped: number;
}

async function bulkRescopeConventions(
  workspaceId: string,
  params: BulkRescopeParams,
): Promise<BulkRescopeResult> {
  const res = await api.patch<{ success: boolean; data: BulkRescopeResult }>(
    `/workspaces/${workspaceId}/context/conventions/bulk-rescope`,
    params,
  );
  return res.data.data;
}

export function useBulkRescopeConventions() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: BulkRescopeParams) =>
      bulkRescopeConventions(workspaceId, params),
    onSuccess: (data, variables) => {
      invalidateRuleCaches(queryClient, workspaceId);
      const noop = variables.ids.length - data.rescoped;
      toast.success(
        noop > 0
          ? `${data.rescoped} re-scoped · ${noop} already there`
          : `${data.rescoped} convention(s) re-scoped`,
      );
    },
    onError: (error) => {
      toastApiError(
        "Couldn't change the Spaces for these rules",
        error,
        "bulk rescope conventions",
      );
    },
  });
}
