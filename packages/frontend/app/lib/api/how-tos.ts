/**
 * How-tos: one page per job the workspace's agents repeat, written and edited by
 * the agents themselves, or by a person in the app (`useSaveHowTo`).
 *
 * The types below are
 * that contract by hand; the routes live under
 * `/v1/workspaces/:workspaceId/context/how-tos` and every write needs
 * `knowledge.curate` (the page says so through `canCurate`).
 */
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import api from "./axios";
import { toastApiError } from "./error-toast";
import { useWorkspaceStore } from "../../stores/workspaces";

/** PENDING: the first version waits for a person and nothing is served. */
export type HowToStatus = "PENDING" | "ACTIVE" | "ARCHIVED";

/** HELD: an edit that waits for a person; agents keep the previous version. */
export type HowToRevisionStatus = "LIVE" | "HELD" | "REJECTED";

/**
 * Why an edit waits: what it added that the live page did not already have,
 * or that it changes a page another author wrote.
 */
export type HowToHeldReason =
  | "url"
  | "install"
  | "shell"
  | "secret"
  | "others_page";

export type HowToAuthorKind = "AGENT" | "PERSON";

export interface HowToAuthor {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface HowToSummary {
  id: string;
  title: string;
  whenToUse: string;
  spaceId: string | null;
  spaceName: string | null;
  status: HowToStatus;
  /** The live version, the one agents get. */
  version: number;
  openCount: number;
  citedCount: number;
  lastOpenedAt: string | null;
  /** When the page was first written; `updatedAt` moves with every edit. */
  createdAt: string;
  updatedAt: string;
  heldCount: number;
  lastEditor: HowToAuthor | null;
}

export interface HowToRevision {
  version: number;
  title: string;
  whenToUse: string;
  body: string;
  status: HowToRevisionStatus;
  heldReason: HowToHeldReason | null;
  /** The live version when this one was saved. */
  baseVersion: number | null;
  /** The version this one copied back, when it is a revert. */
  revertOf: number | null;
  author: HowToAuthor | null;
  authorKind: HowToAuthorKind;
  createdAt: string;
  decidedBy: HowToAuthor | null;
  decidedAt: string | null;
}

export interface HowToDetail extends HowToSummary {
  body: string;
  canCurate: boolean;
  /** Newest first. */
  revisions: HowToRevision[];
}

/**
 * An edit that waits for a person, as Review lists it.
 * Only edits the viewer may decide come back.
 */
export interface HeldHowToEdit {
  howToId: string;
  version: number;
  /** The held version's own title and when-line. */
  title: string;
  whenToUse: string;
  heldReason: HowToHeldReason | null;
  spaceId: string;
  spaceName: string;
  /** The version agents get until this one is decided; 0 when none went live. */
  liveVersion: number;
  authorKind: HowToAuthorKind;
  author: HowToAuthor | null;
  createdAt: string;
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
}

function howTosPath(workspaceId: string): string {
  return `/workspaces/${workspaceId}/context/how-tos`;
}

function howToPath(workspaceId: string, howToId: string): string {
  return `${howTosPath(workspaceId)}/${encodeURIComponent(howToId)}`;
}

async function fetchHowTos(workspaceId: string): Promise<HowToSummary[]> {
  const res = await api.get<ApiResponse<HowToSummary[]>>(
    howTosPath(workspaceId),
  );
  return res.data.data;
}

async function fetchHeldHowToEdits(
  workspaceId: string,
): Promise<HeldHowToEdit[]> {
  const res = await api.get<ApiResponse<HeldHowToEdit[]>>(
    `${howTosPath(workspaceId)}/held`,
  );
  return res.data.data;
}

async function fetchHowTo(
  workspaceId: string,
  howToId: string,
): Promise<HowToDetail> {
  const res = await api.get<ApiResponse<HowToDetail>>(
    howToPath(workspaceId, howToId),
  );
  return res.data.data;
}

async function revertHowTo(
  workspaceId: string,
  howToId: string,
  version: number,
): Promise<HowToDetail> {
  const res = await api.post<ApiResponse<HowToDetail>>(
    `${howToPath(workspaceId, howToId)}/revert`,
    { version },
  );
  return res.data.data;
}

export type HowToDecision = "approve" | "reject";

/** The route a held edit is decided on; the unload flush addresses it too. */
export function howToDecisionPath(
  workspaceId: string,
  howToId: string,
  version: number,
  decision: HowToDecision,
): string {
  return `${howToPath(workspaceId, howToId)}/revisions/${version}/${decision}`;
}

/**
 * Decide a held edit. `spaceId`, on an approve only, is the Space the page
 * goes live in when the reviewer picked another one on Review's row.
 *
 * Answers null when a decline removed the page: it had never gone live, so
 * with its only edit declined there is nothing left to show.
 */
export async function decideHowToRevision(
  workspaceId: string,
  howToId: string,
  version: number,
  decision: HowToDecision,
  spaceId?: string,
): Promise<HowToDetail | null> {
  const res = await api.post<ApiResponse<HowToDetail | null>>(
    howToDecisionPath(workspaceId, howToId, version, decision),
    decision === "approve" && spaceId ? { spaceId } : undefined,
  );
  return res.data.data;
}

/** The ceilings the backend puts on a how-to (`how-to-text.ts`), checked here first. */
export const HOW_TO_LIMITS = {
  title: { min: 3, max: 120 },
  whenToUse: { min: 5, max: 300 },
  body: { min: 20, max: 8_000 },
} as const;

/**
 * A how-to a person writes. Without `spaceId` the Space is the one the chat's
 * repo (`originUrl`) is bound to, else the workspace's only one.
 */
export interface SaveHowToInput {
  title: string;
  whenToUse: string;
  body: string;
  spaceId?: string;
  originUrl?: string;
}

/** What a save answers: the page, and whether it was new or already said this. */
export interface SavedHowTo {
  id: string;
  title: string;
  version: number;
  created: boolean;
  unchanged: boolean;
  live: boolean;
}

async function createHowTo(
  workspaceId: string,
  input: SaveHowToInput,
): Promise<SavedHowTo> {
  const res = await api.post<ApiResponse<SavedHowTo>>(
    howTosPath(workspaceId),
    input,
  );
  return res.data.data;
}

/** Answers with no page: an archived how-to is gone from the list and the page route. */
async function archiveHowTo(
  workspaceId: string,
  howToId: string,
): Promise<void> {
  await api.post<ApiResponse<null>>(
    `${howToPath(workspaceId, howToId)}/archive`,
  );
}

export function useHowTos() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["how-tos", workspaceId],
    queryFn: () => fetchHowTos(workspaceId),
    enabled: !!workspaceId,
  });
}

/** Review's held edits, as cached; the inbox batch drops rows from it. */
export function heldHowToEditsKey(
  workspaceId: string,
): readonly [string, string, string] {
  return ["how-tos", workspaceId, "held"];
}

/**
 * Review's held edits. Keyed under `["how-tos", workspaceId]`, so every write
 * below (which invalidates that prefix) refetches it too.
 */
export function useHeldHowToEdits() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: heldHowToEditsKey(workspaceId),
    queryFn: () => fetchHeldHowToEdits(workspaceId),
    enabled: !!workspaceId,
  });
}

export function useHowTo(howToId: string) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["how-to", workspaceId, howToId],
    queryFn: () => fetchHowTo(workspaceId, howToId),
    enabled: !!workspaceId && !!howToId,
  });
}

/**
 * After a write: the list, Review's held edits (the same prefix) and each
 * page written. Shared with the inbox batch, which decides several at once.
 */
export function invalidateHowTos(
  queryClient: QueryClient,
  workspaceId: string,
  howToIds: readonly string[],
): void {
  queryClient.invalidateQueries({ queryKey: ["how-tos", workspaceId] });
  for (const howToId of howToIds) {
    queryClient.invalidateQueries({
      queryKey: ["how-to", workspaceId, howToId],
    });
  }
}

/** Every write answers with the page, and both the list and the page change. */
function useInvalidateHowTo(): (howToId: string) => void {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return (howToId: string) =>
    invalidateHowTos(queryClient, workspaceId, [howToId]);
}

export interface HowToVersionParams {
  howToId: string;
  version: number;
}

export interface ApproveHowToRevisionParams extends HowToVersionParams {
  /** Move the page to this Space as the edit goes live (Review's Space picker). */
  spaceId?: string;
}

export function useRevertHowTo() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const invalidate = useInvalidateHowTo();

  return useMutation({
    mutationFn: ({ howToId, version }: HowToVersionParams) =>
      revertHowTo(workspaceId, howToId, version),
    onSuccess: (_data, { howToId, version }) => {
      invalidate(howToId);
      toast.success(`Reverted to version ${version}`);
    },
    onError: (error) => {
      toastApiError("Couldn't revert the how-to", error, "revert how-to");
    },
  });
}

export function useApproveHowToRevision() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const invalidate = useInvalidateHowTo();

  return useMutation({
    mutationFn: ({ howToId, version, spaceId }: ApproveHowToRevisionParams) =>
      decideHowToRevision(workspaceId, howToId, version, "approve", spaceId),
    onSuccess: (_data, { howToId, version }) => {
      invalidate(howToId);
      toast.success(`Version ${version} is live`);
    },
    onError: (error) => {
      toastApiError(
        "Couldn't approve the edit",
        error,
        "approve how-to revision",
      );
    },
  });
}

/** A decline that removed the page drops it from the cache, as an archive does. */
export function useRejectHowToRevision() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const invalidate = useInvalidateHowTo();

  return useMutation({
    mutationFn: ({ howToId, version }: HowToVersionParams) =>
      decideHowToRevision(workspaceId, howToId, version, "reject"),
    onSuccess: (page, { howToId, version }) => {
      if (page) {
        invalidate(howToId);
      } else {
        queryClient.invalidateQueries({ queryKey: ["how-tos", workspaceId] });
        queryClient.removeQueries({
          queryKey: ["how-to", workspaceId, howToId],
        });
      }
      toast.success(`Version ${version} declined`);
    },
    onError: (error) => {
      toastApiError(
        "Couldn't decline the edit",
        error,
        "reject how-to revision",
      );
    },
  });
}

/**
 * The page is removed from the cache, not invalidated: it is archived, so
 * a refetch would only fetch a 404 for the page the caller is leaving.
 */
export function useArchiveHowTo() {
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useMutation({
    mutationFn: (howToId: string) => archiveHowTo(workspaceId, howToId),
    onSuccess: (_data, howToId) => {
      queryClient.invalidateQueries({ queryKey: ["how-tos", workspaceId] });
      queryClient.removeQueries({
        queryKey: ["how-to", workspaceId, howToId],
      });
      toast.success("How-to archived");
    },
    onError: (error) => {
      toastApiError("Couldn't archive the how-to", error, "archive how-to");
    },
  });
}

/**
 * A person saves a how-to (a chat's Save as how-to, Knowledge's New how-to).
 * It is live at once. A failure is left to the caller, which shows it in the
 * form the words are still in.
 */
export function useSaveHowTo() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const invalidate = useInvalidateHowTo();

  return useMutation({
    mutationFn: (input: SaveHowToInput) => createHowTo(workspaceId, input),
    onSuccess: (saved) => invalidate(saved.id),
  });
}
