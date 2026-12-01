import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { QuietOption } from "./archive-undo";
import api, { LONG_REQUEST_MS } from "./axios";
import { toastApiError, toastError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

export type KnowledgeSourceType = "FILE" | "URL";
export type KnowledgeSourceStatus = "ACTIVE" | "PAUSED" | "ERROR";

export interface KnowledgeSource {
  id: string;
  name: string;
  sourceType: KnowledgeSourceType;
  content: string | null;
  url: string | null;
  tags: string[];
  status: KnowledgeSourceStatus;
  lastExtractedAt: string | null;
  extractionError: string | null;
  // Set only when the FILE source was created by uploading a real file.
  fileName: string | null;
  mimeType: string | null;
  fileSizeBytes: number | null;
  workspaceId: string;
  spaceId: string | null;
  // Tidying only. The PROJECT is what scopes; the folder just tidies.
  folderId: string | null;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  createdBy: {
    id: string;
    name: string | null;
    email: string;
    avatar: string | null;
  };
  space: { id: string; name: string } | null;
  _count: { conventions: number };
  /** See `KnowledgeTreeSource.contentTruncatedAt`. */
  contentTruncatedAt: number | null;
  /**
   * When the BODY was last edited - `null` until someone edits it.
   *
   * Not `updatedAt`: a rename bumps that one, and a rename invalidates
   * nothing. Compared against `lastExtractedAt` to say whether the conventions
   * were distilled from text that still exists (`conventionsStale`).
   */
  contentUpdatedAt: string | null;
}

/**
 * Were this source's conventions distilled from text that has since changed?
 *
 * A source that was edited but never extracted is not stale - it has no
 * rules to be stale about, and saying otherwise would put a warning on every
 * pasted document that was never meant to produce conventions.
 */
export function conventionsStale(source: {
  contentUpdatedAt: string | null;
  lastExtractedAt: string | null;
}): boolean {
  if (!source.contentUpdatedAt || !source.lastExtractedAt) return false;
  return (
    new Date(source.contentUpdatedAt).getTime() >
    new Date(source.lastExtractedAt).getTime()
  );
}

export interface KnowledgeSourceStats {
  total: number;
  active: number;
  paused: number;
  error: number;
  totalExtractedConventions: number;
}

export interface KnowledgeSourceFilters {
  status?: KnowledgeSourceStatus;
}

/**
 * where the item was dropped. The server derives the
 * scope rung from this (`resolveDropScope`); there is deliberately no
 * `scopeLevel` field to send, so the client cannot widen its own reach.
 * A folder implies its space; sending neither means the workspace root.
 */
export interface KnowledgeDropTarget {
  spaceId?: string;
  folderId?: string;
}

interface CreateKnowledgeSourceInput extends KnowledgeDropTarget {
  name: string;
  sourceType: KnowledgeSourceType;
  content?: string;
  url?: string;
  tags?: string[];
}

interface UpdateKnowledgeSourceInput {
  name?: string;
  sourceType?: KnowledgeSourceType;
  content?: string;
  url?: string;
  tags?: string[];
  status?: KnowledgeSourceStatus;
  spaceId?: string | null;
}

/**
 * A row of the list. No `content`: the list sent every source's whole text,
 * Spaces the reader is not in included (security finding), so it now
 * keeps to the reader's Spaces and leaves the body to
 * `GET /context/sources/:sourceId`.
 */
export type KnowledgeSourceListItem = Omit<KnowledgeSource, "content">;

async function fetchKnowledgeSources(
  workspaceId: string,
  filters?: KnowledgeSourceFilters,
): Promise<KnowledgeSourceListItem[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);

  const query = params.toString();
  const url = `/workspaces/${workspaceId}/context/sources${query ? `?${query}` : ""}`;
  const res = await api.get<{
    success: boolean;
    data: KnowledgeSourceListItem[];
  }>(url);
  return res.data.data;
}

async function createKnowledgeSource(
  workspaceId: string,
  data: CreateKnowledgeSourceInput,
): Promise<KnowledgeSource> {
  const res = await api.post<{ success: boolean; data: KnowledgeSource }>(
    `/workspaces/${workspaceId}/context/sources`,
    data,
    // A link is read before the server answers: up to 15 s to fetch, and a
    // PDF is parsed after that, which can pass the 30 s default.
    data.sourceType === "URL" ? { timeout: LONG_REQUEST_MS } : undefined,
  );
  return res.data.data;
}

interface CreateKnowledgeSiteInput extends KnowledgeDropTarget {
  url: string;
  tags?: string[];
}

/** "Every page under this address": one source per page. */
export interface CreatedKnowledgeSite {
  sources: KnowledgeSource[];
  /** Pages found but not added, each with the server's reason. */
  skipped: { url: string; reason: string }[];
  /** Pages under the address before the server's page cap. */
  foundTotal: number;
}

async function createKnowledgeSite(
  workspaceId: string,
  data: CreateKnowledgeSiteInput,
): Promise<CreatedKnowledgeSite> {
  const res = await api.post<{ success: boolean; data: CreatedKnowledgeSite }>(
    `/workspaces/${workspaceId}/context/sources/site`,
    data,
    // The server reads every page before it answers, for up to ~45 s.
    { timeout: LONG_REQUEST_MS },
  );
  return res.data.data;
}

/** The toast after a site import: what came in, what did not, and why. */
export function describeCreatedSite(site: CreatedKnowledgeSite): {
  title: string;
  description?: string;
} {
  const added = site.sources.length;
  const title = `Added ${added} ${added === 1 ? "page" : "pages"}`;
  const notes: string[] = [];
  const unread = site.foundTotal - added - site.skipped.length;
  if (unread > 0) {
    notes.push(`${unread} more under this address were past the page limit.`);
  }
  if (site.skipped.length > 0) {
    const [first] = site.skipped;
    notes.push(`${site.skipped.length} skipped. ${first.url}: ${first.reason}`);
  }
  return notes.length > 0 ? { title, description: notes.join(" ") } : { title };
}

interface UploadKnowledgeSourceInput extends KnowledgeDropTarget {
  file: File;
  name?: string;
  tags?: string[];
  /** Whole percent of the file sent so far, for the dialog's bar. */
  onProgress?: (percent: number) => void;
}

async function uploadKnowledgeSource(
  workspaceId: string,
  input: UploadKnowledgeSourceInput,
): Promise<KnowledgeSource> {
  const formData = new FormData();
  formData.append("file", input.file);
  if (input.name) formData.append("name", input.name);
  if (input.tags && input.tags.length > 0) {
    formData.append("tags", input.tags.join(","));
  }
  // Only appended when set - an empty multipart field would be sent as "" and
  // the server reads that as "the workspace root", which is also what omitting
  // it means, but sending nothing keeps the request honest about intent.
  if (input.spaceId) formData.append("spaceId", input.spaceId);
  if (input.folderId) formData.append("folderId", input.folderId);

  const res = await api.post<{ success: boolean; data: KnowledgeSource }>(
    `/workspaces/${workspaceId}/context/sources/upload`,
    formData,
    {
      headers: { "Content-Type": "multipart/form-data" },
      // A multipart body on a slow uplink outruns the instance default.
      timeout: LONG_REQUEST_MS,
      onUploadProgress: (event) => {
        if (!input.onProgress || !event.total) return;
        input.onProgress(Math.round((event.loaded / event.total) * 100));
      },
    },
  );
  return res.data.data;
}

async function updateKnowledgeSource(
  workspaceId: string,
  sourceId: string,
  data: UpdateKnowledgeSourceInput,
): Promise<KnowledgeSource> {
  const res = await api.patch<{ success: boolean; data: KnowledgeSource }>(
    `/workspaces/${workspaceId}/context/sources/${sourceId}`,
    data,
  );
  return res.data.data;
}

async function archiveKnowledgeSource(
  workspaceId: string,
  sourceId: string,
): Promise<KnowledgeSource> {
  const res = await api.delete<{ success: boolean; data: KnowledgeSource }>(
    `/workspaces/${workspaceId}/context/sources/${sourceId}`,
  );
  return res.data.data;
}

async function extractKnowledgeSource(
  workspaceId: string,
  sourceId: string,
): Promise<KnowledgeSource> {
  const res = await api.post<{ success: boolean; data: KnowledgeSource }>(
    `/workspaces/${workspaceId}/context/sources/${sourceId}/extract`,
    undefined,
    // Extraction reads the document with an LLM before it answers.
    { timeout: LONG_REQUEST_MS },
  );
  return res.data.data;
}

export function useKnowledgeSources(filters?: KnowledgeSourceFilters) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["knowledge-sources", workspaceId, filters],
    queryFn: () => fetchKnowledgeSources(workspaceId, filters),
    enabled: !!workspaceId,
    // Extraction runs async server-side after create/upload. Poll while any
    // source is still mid-extraction (ACTIVE but never extracted) so the row's
    // "Extracting…" state and convention count settle on their own; stop once
    // none are pending.
    refetchInterval: (query) => {
      const data = query.state.data;
      const anyExtracting = data?.some(
        (s) => s.status === "ACTIVE" && s.lastExtractedAt === null,
      );
      return anyExtracting ? 4000 : false;
    },
  });
}

/**
 * one source by id, for the surface that has an id and
 * needs a name (`/context/review?sourceId=`). It shares the unfiltered list's
 * query key deliberately: the row is already in that cache whenever the user
 * arrived from `/knowledge`, and `enabled` keeps it from firing at all on the
 * unfiltered inbox.
 */
export function useKnowledgeSource(sourceId: string | null) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["knowledge-sources", workspaceId, undefined],
    queryFn: () => fetchKnowledgeSources(workspaceId),
    enabled: !!workspaceId && !!sourceId,
    select: (sources) => sources.find((s) => s.id === sourceId) ?? null,
  });
}

/**
 * When to look again for the rows extraction is about to write.
 *
 * `create()` fires extraction fire-and-forget: the POST returns once the source
 * row lands and the LLM pass writes draft `Convention` rows seconds later, so
 * invalidating once on success refetches a still-empty queue.
 *
 * A bounded re-check, not a poll: four looks over 25 seconds, then stop.
 * Slower extraction has its own retry cycle (`recordExtractionFailure`).
 */
const EXTRACTION_RECHECK_MS = [3_000, 8_000, 15_000, 25_000] as const;

function scheduleExtractionRecheck(
  queryClient: ReturnType<typeof useQueryClient>,
  workspaceId: string,
): void {
  for (const delay of EXTRACTION_RECHECK_MS) {
    setTimeout(() => {
      // `conventions` is what the review queue and the sidebar badge read;
      // the other two are what `/knowledge` renders the source row from.
      queryClient.invalidateQueries({ queryKey: ["conventions", workspaceId] });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-source-stats", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
    }, delay);
  }
}

export function useCreateKnowledgeSource() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (data: CreateKnowledgeSourceInput) =>
      createKnowledgeSource(workspaceId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
      // /knowledge renders from the tree, not from this list.
      queryClient.invalidateQueries({
        queryKey: ["knowledge-tree", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-source-stats", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["conventions", workspaceId],
      });
      scheduleExtractionRecheck(queryClient, workspaceId);
      toast.success("Knowledge source created");
    },
    onError: (error) => {
      toastApiError(
        "Couldn't create the source",
        error,
        "create knowledge source",
      );
    },
  });
}

export function useCreateKnowledgeSite() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (data: CreateKnowledgeSiteInput) =>
      createKnowledgeSite(workspaceId, data),
    onSuccess: (site) => {
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-tree", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-source-stats", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["conventions", workspaceId],
      });
      scheduleExtractionRecheck(queryClient, workspaceId);
      const { title, description } = describeCreatedSite(site);
      toast.success(title, description ? { description } : undefined);
    },
    onError: (error) => {
      toastApiError("Couldn't read that site", error, "create knowledge site");
    },
  });
}

export function useUploadKnowledgeSource() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (input: UploadKnowledgeSourceInput) =>
      uploadKnowledgeSource(workspaceId, input),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
      // /knowledge renders from the tree, not from this list.
      queryClient.invalidateQueries({
        queryKey: ["knowledge-tree", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-source-stats", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["conventions", workspaceId],
      });
      scheduleExtractionRecheck(queryClient, workspaceId);
      toast.success("File uploaded. Extracting conventions");
    },
    onError: (error) => {
      toastApiError(
        "Couldn't upload the file",
        error,
        "upload knowledge source",
      );
    },
  });
}

export function useUpdateKnowledgeSource() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (params: {
      sourceId: string;
      data: UpdateKnowledgeSourceInput;
    }) => updateKnowledgeSource(workspaceId, params.sourceId, params.data),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
      // /knowledge renders from the tree, not from this list.
      queryClient.invalidateQueries({
        queryKey: ["knowledge-tree", workspaceId],
      });
      toast.success("Knowledge source updated");
    },
    onError: (error) => {
      toastApiError(
        "Couldn't save the source",
        error,
        "update knowledge source",
      );
    },
  });
}

/** `quiet`: the caller says the archive's one toast. */
export function useArchiveKnowledgeSource({ quiet = false }: QuietOption = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (sourceId: string) =>
      archiveKnowledgeSource(workspaceId, sourceId),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
      // /knowledge renders from the tree, not from this list.
      queryClient.invalidateQueries({
        queryKey: ["knowledge-tree", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-source-stats", workspaceId],
      });
      if (!quiet) toast.success("Knowledge source archived");
    },
    onError: (error) => {
      toastApiError(
        "Couldn't archive the source",
        error,
        "archive knowledge source",
      );
    },
  });
}

/** Some of a bulk archive landed; its message is the count. */
class PartialArchiveError extends Error {}

/**
 * Archive several documents at once, for the `/knowledge` bulk bar.
 *
 * One `DELETE` per document, all at once, as the row menu's Archive does.
 * It rejects when any failed, after invalidating for the rest: the caller keeps
 * the selection, and archived rows drop out when the tree refetches.
 *
 * `quiet`: the caller shows one toast for the whole gesture; a partial failure
 * still reports itself.
 */
export function useBulkArchiveKnowledgeSources({
  quiet = false,
}: QuietOption = {}) {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: async (sourceIds: readonly string[]): Promise<number> => {
      const results = await Promise.allSettled(
        sourceIds.map((sourceId) =>
          archiveKnowledgeSource(workspaceId, sourceId),
        ),
      );
      const archived = results.filter(
        (result) => result.status === "fulfilled",
      ).length;
      if (archived > 0) {
        queryClient.invalidateQueries({
          queryKey: ["knowledge-sources", workspaceId],
        });
        queryClient.invalidateQueries({
          queryKey: ["knowledge-tree", workspaceId],
        });
        queryClient.invalidateQueries({
          queryKey: ["knowledge-source-stats", workspaceId],
        });
      }
      // None landed: the first refusal is the reason, so it is what reaches
      // the toast. Some landed: that count is the news.
      if (archived === 0) {
        const refused = results.find(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        throw refused?.reason ?? new Error("No document was archived");
      }
      if (archived < sourceIds.length) {
        throw new PartialArchiveError(
          `Archived ${archived} of ${sourceIds.length} documents. Try the rest again.`,
        );
      }
      return archived;
    },
    onSuccess: (archived) => {
      if (quiet) return;
      toast.success(
        archived === 1
          ? "1 document archived"
          : `${archived} documents archived`,
      );
    },
    onError: (error, sourceIds) => {
      if (error instanceof PartialArchiveError) {
        toastError(error.message);
        return;
      }
      toastApiError(
        sourceIds.length === 1
          ? "Couldn't archive the document"
          : "Couldn't archive the documents",
        error,
        "bulk archive knowledge sources",
      );
    },
  });
}

export function useExtractKnowledgeSource() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (sourceId: string) =>
      extractKnowledgeSource(workspaceId, sourceId),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["knowledge-sources", workspaceId],
      });
      // /knowledge renders from the tree, not from this list.
      queryClient.invalidateQueries({
        queryKey: ["knowledge-tree", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["knowledge-source-stats", workspaceId],
      });
      queryClient.invalidateQueries({
        queryKey: ["conventions", workspaceId],
      });
      toast.success("Extraction started");
    },
    onError: (error) => {
      toastApiError(
        "Couldn't re-sync the source",
        error,
        "extract knowledge source",
      );
    },
  });
}
