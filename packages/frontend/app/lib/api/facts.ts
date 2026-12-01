import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { FACTS_NOUN, FACT_NOUN, FACT_TITLE } from "@/lib/edition-copy";

import type { QuietOption } from "./archive-undo";
import type { AtomAuthorIdentity } from "./atom-author";
import api from "./axios";
import type { ContextAtomOwner, ContextScopeLevel } from "./conventions";
import { toastApiError } from "./error-toast";
import type { RecommendationSourceType } from "./recommendations";
import { useWorkspaceStore } from "../../stores/workspaces";

export type FactType = "FEEDBACK" | "PROJECT" | "REFERENCE";

export type FactCategory =
  | "CODING"
  | "TESTING"
  | "ARCHITECTURE"
  | "TOOLING"
  | "STYLE"
  | "WORKFLOW"
  | "OTHER";

export type FactStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";

// Single source of truth lives with the conventions API - re-exported here so
// the many existing `from "./facts"` importers keep working.
export type { ContextScopeLevel } from "./conventions";

export interface Fact {
  id: string;
  name: string;
  description: string;
  content: string;
  type: FactType;
  category: FactCategory;
  source: string;
  status: FactStatus;
  injectionCount: number;
  scopeLevel: ContextScopeLevel;
  workspaceId: string;
  spaceId: string | null;
  createdById: string;
  ownerId: string | null;
  lastReviewedAt: string | null;
  /**
   * The proposal this memory landed from, and the key to its origin.
   *
   * Memories are the row type the connectors produce for non-engineering
   * knowledge (`draftFactFor`), so the citation - which room, which
   * document, which quote - hangs off this id exactly as it does for a rule.
   *
   * Null for a memory typed in by hand.
   */
  recommendationId: string | null;
  /**
   * The two columns of that proposal which name its origin, for
   * `/knowledge`'s Source menu. A connector stamps
   * `capturedBy` as `notion-connector`. Optional for a client running ahead
   * of the server.
   */
  recommendation?: {
    sourceType: RecommendationSourceType | null;
    capturedBy: string | null;
  } | null;
  createdBy: ContextAtomOwner;
  /**
   * Whose knowledge this is, when it came from outside Harbor. Null for a
   * hand-written memory.
   *
   * Read it through `atomAuthor`, not on its own: a linked identity outranks
   * `createdBy` above, and an unlinked one is a person with no account who
   * still has to be named. Optional: fall back rather than render nothing.
   */
  authorIdentity?: AtomAuthorIdentity | null;
  owner: ContextAtomOwner | null;
  space: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface FactFilters {
  status?: FactStatus;
  type?: FactType;
  category?: FactCategory;
  spaceId?: string;
  scopeLevel?: ContextScopeLevel;
}

async function fetchFacts(
  workspaceId: string,
  filters?: FactFilters,
): Promise<Fact[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);
  if (filters?.type) params.set("type", filters.type);
  if (filters?.category) params.set("category", filters.category);
  if (filters?.spaceId) params.set("spaceId", filters.spaceId);
  if (filters?.scopeLevel) params.set("scopeLevel", filters.scopeLevel);

  const query = params.toString();
  const url = `/workspaces/${workspaceId}/context/memories${query ? `?${query}` : ""}`;
  const res = await api.get<{ success: boolean; data: Fact[] }>(url);
  return res.data.data;
}

async function createFact(
  workspaceId: string,
  data: {
    name: string;
    description: string;
    content: string;
    type: FactType;
    category: FactCategory;
    spaceId?: string;
    scopeLevel?: ContextScopeLevel;
    status?: FactStatus;
  },
): Promise<Fact> {
  const res = await api.post<{ success: boolean; data: Fact }>(
    `/workspaces/${workspaceId}/context/memories`,
    data,
  );
  return res.data.data;
}

// Exported for `inbox-batch.ts` - see the note on `updateConvention`.
export async function updateFact(
  workspaceId: string,
  memoryId: string,
  data: {
    name?: string;
    description?: string;
    content?: string;
    type?: FactType;
    category?: FactCategory;
    status?: FactStatus;
    spaceId?: string | null;
    scopeLevel?: ContextScopeLevel;
    // See conventions.ts.
    ownerId?: string | null;
    lastReviewedAt?: string | null;
  },
): Promise<Fact> {
  const res = await api.patch<{ success: boolean; data: Fact }>(
    `/workspaces/${workspaceId}/context/memories/${memoryId}`,
    data,
  );
  return res.data.data;
}

/** See `conventionPath` in `conventions.ts` - shared with the unload flush. */
export function factPath(workspaceId: string, memoryId: string): string {
  return `/workspaces/${workspaceId}/context/memories/${memoryId}`;
}

export async function archiveFact(
  workspaceId: string,
  memoryId: string,
): Promise<Fact> {
  const res = await api.delete<{ success: boolean; data: Fact }>(
    factPath(workspaceId, memoryId),
  );
  return res.data.data;
}

export function useFacts(filters?: FactFilters) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["facts", workspaceId, filters],
    queryFn: () => fetchFacts(workspaceId, filters),
    enabled: !!workspaceId,
  });
}

export function useCreateFact() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (data: {
      name: string;
      description: string;
      content: string;
      type: FactType;
      category: FactCategory;
      spaceId?: string;
      scopeLevel?: ContextScopeLevel;
      status?: FactStatus;
    }) => createFact(workspaceId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["facts", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["fact-stats", workspaceId],
      });
      toast.success(`${FACT_TITLE} created`);
    },
    onError: (error) => {
      toastApiError(`Couldn't create the ${FACT_NOUN}`, error, "create fact");
    },
  });
}

export function useUpdateFact() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: {
      memoryId: string;
      data: {
        name?: string;
        description?: string;
        content?: string;
        type?: FactType;
        category?: FactCategory;
        status?: FactStatus;
        spaceId?: string | null;
        scopeLevel?: ContextScopeLevel;
        ownerId?: string | null;
        lastReviewedAt?: string | null;
      };
    }) => updateFact(workspaceId, params.memoryId, params.data),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["facts", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["fact-stats", workspaceId],
      });
      toast.success(`${FACT_TITLE} updated`);
    },
    onError: (error) => {
      toastApiError(`Couldn't save the ${FACT_NOUN}`, error, "update fact");
    },
  });
}

/** `quiet`: the caller says the archive's one toast, with its Undo. */
export function useArchiveFact({ quiet = false }: QuietOption = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (memoryId: string) => archiveFact(workspaceId, memoryId),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["facts", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["fact-stats", workspaceId],
      });
      if (!quiet) toast.success(`${FACT_TITLE} archived`);
    },
    onError: (error) => {
      toastApiError(`Couldn't archive the ${FACT_NOUN}`, error, "archive fact");
    },
  });
}

// Exported for `inbox-batch.ts` - see the equivalence note on the convention twin.
/** See `conventionPath` in `conventions.ts` - shared with the unload flush. */
export function factBulkStatusPath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/memories/bulk-status`;
}

export async function bulkUpdateFactStatus(
  workspaceId: string,
  ids: string[],
  status: "ACTIVE" | "ARCHIVED",
): Promise<{ updated: number }> {
  const res = await api.patch<{
    success: boolean;
    data: { updated: number };
  }>(factBulkStatusPath(workspaceId), {
    ids,
    status,
  });
  return res.data.data;
}

/** `quiet`: the caller says one toast for a gesture across several kinds. */
export function useBulkUpdateFactStatus({ quiet = false }: QuietOption = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: { ids: string[]; status: "ACTIVE" | "ARCHIVED" }) =>
      bulkUpdateFactStatus(workspaceId, params.ids, params.status),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({
        queryKey: ["facts", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["fact-stats", workspaceId],
      });
      if (quiet) return;
      toast.success(
        `${variables.ids.length} ${FACT_NOUN}(s) ${variables.status === "ACTIVE" ? "activated" : "archived"}`,
      );
    },
    onError: (error, variables) => {
      toastApiError(
        variables.status === "ACTIVE"
          ? `Couldn't activate these ${FACTS_NOUN}`
          : `Couldn't archive these ${FACTS_NOUN}`,
        error,
        "bulk update fact status",
      );
    },
  });
}

// Bulk re-scope (mirrors useBulkRescopeConventions).
export interface BulkRescopeFactParams {
  ids: string[];
  scopeLevel: ContextScopeLevel;
  spaceId?: string | null;
}

export interface BulkRescopeFactResult {
  updated: number;
  rescoped: number;
}

async function bulkRescopeFacts(
  workspaceId: string,
  params: BulkRescopeFactParams,
): Promise<BulkRescopeFactResult> {
  const res = await api.patch<{
    success: boolean;
    data: BulkRescopeFactResult;
  }>(`/workspaces/${workspaceId}/context/memories/bulk-rescope`, params);
  return res.data.data;
}

export function useBulkRescopeFacts() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: BulkRescopeFactParams) =>
      bulkRescopeFacts(workspaceId, params),
    onSuccess: (data, variables) => {
      queryClient.invalidateQueries({
        queryKey: ["facts", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["fact-stats", workspaceId],
      });
      const noop = variables.ids.length - data.rescoped;
      toast.success(
        noop > 0
          ? `${data.rescoped} re-scoped · ${noop} already there`
          : `${data.rescoped} ${FACT_NOUN}(s) re-scoped`,
      );
    },
    onError: (error) => {
      toastApiError(
        `Couldn't change the Spaces for these ${FACTS_NOUN}`,
        error,
        "bulk rescope facts",
      );
    },
  });
}
