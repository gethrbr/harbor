import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export type AtomUsageWindow = "7d" | "30d" | "90d";
export type AtomUsageSort = "leastUsed" | "mostUsed" | "recentlyUsed";

export const ATOM_USAGE_WINDOWS: readonly AtomUsageWindow[] = [
  "7d",
  "30d",
  "90d",
];

export interface AtomUsageRow {
  atomId: string;
  /**
   * Every serve in the window, including serves in sessions that never filed
   * a citation report.
   */
  served: number;
  /**
   * Of those, the ones that were ELIGIBLE to be cited - the denominator `cited`
   * belongs over. `served - citableServed` is the serves whose session reported
   * nothing back.
   */
  citableServed: number;
  /** Of the citable serves, the ones the agent actually cited. */
  cited: number;
  /** Null when nothing was citable - a rate over an empty denominator. */
  citeRate: number | null;
  /** ISO. Null means "served, never used" - which is the whole point. */
  lastUsedAt: string | null;
  label: string;
  kind: string;
  /** The live convention or fact id. The join key. */
  entityId: string | null;
  status: string | null;
}

/**
 * Whether the workspace has enough usage for the adaptive default.
 *
 * Days with sessions, not elapsed days, and deliberately not windowed:
 * a 7d window can never hold 30 days, so scoping it to the rendered window
 * would make the flip unreachable.
 */
export interface AtomUsageReadiness {
  daysWithSessions: number;
  readyAfterDays: number;
  ready: boolean;
}

export interface AtomUsageResponse {
  window: AtomUsageWindow;
  windowStart: string;
  windowEnd: string;
  surface: string | null;
  sort: AtomUsageSort;
  /**
   * When the numbers were last WRITTEN, not "now". `CitationObservation` has
   * no HTTP writer; the only producer is the nightly job at `35 4 * * *`, so
   * these are up to 24h stale by design and the screen has to render this
   * rather than implying live counts. Null when the window holds no rows.
   */
  asOf: string | null;
  readiness: AtomUsageReadiness;
  rows: AtomUsageRow[];
  total: number;
  truncated: boolean;
  /** Reported, never silently applied - that is what makes them auditable. */
  excluded: {
    alwaysOnObservations: number;
    nonCitingSessionObservations: number;
  };
}

/**
 * The endpoint's `MAX_PAGE_SIZE` (`atom-usage.service.ts`). Asking for more is
 * clamped down to this silently, so this is the largest honest page.
 */
const ATOM_USAGE_PAGE_SIZE = 200;

/**
 * A runaway bound, not a product limit: `MAX_ATOM_ROWS` (10k) ÷ the page size,
 * rounded up. Reaching it sets `truncated` rather than returning a short list
 * that reads as complete.
 */
const ATOM_USAGE_MAX_REQUESTS = 50;

async function fetchAtomUsagePage(
  workspaceId: string,
  window: AtomUsageWindow,
  sort: AtomUsageSort,
  offset: number,
): Promise<AtomUsageResponse> {
  const res = await api.get<{ success: boolean; data: AtomUsageResponse }>(
    `/workspaces/${workspaceId}/context/overview/atom-usage`,
    { params: { window, sort, limit: ATOM_USAGE_PAGE_SIZE, offset } },
  );
  return res.data.data;
}

/**
 * Every measured atom in the window, not just the first page.
 *
 * The server's default page size is smaller than the corpus, so this pages
 * until it has all rows. `truncated` is also set when `rows.length < total`,
 * so a short read is reported wherever it comes from.
 *
 * Paging is sequential because `offset` is only meaningful against a stable
 * order (`compareBySort` breaks ties on `atomId`). Exported so the paging test
 * can call it outside React.
 */
export async function fetchAtomUsage(
  workspaceId: string,
  window: AtomUsageWindow,
  sort: AtomUsageSort,
): Promise<AtomUsageResponse> {
  const first = await fetchAtomUsagePage(workspaceId, window, sort, 0);
  const rows = [...first.rows];
  let page = first;
  let requests = 1;

  while (
    page.rows.length === ATOM_USAGE_PAGE_SIZE &&
    rows.length < first.total &&
    requests < ATOM_USAGE_MAX_REQUESTS
  ) {
    page = await fetchAtomUsagePage(workspaceId, window, sort, rows.length);
    if (page.rows.length === 0) break;
    rows.push(...page.rows);
    requests += 1;
  }

  return {
    ...first,
    rows,
    truncated: first.truncated || rows.length < first.total,
  };
}

/**
 * `sort` is always sent explicitly. The API's default is `leastUsed`, which
 * is not the screen's default: the screen uses an adaptive sort only the client
 * can compute, and inheriting the server's would greet a new workspace with a
 * page saying everything it owns is dead.
 *
 * This is nightly data, so `staleTime` avoids refetching on every mount; the
 * `asOf` line on screen shows how fresh it is.
 */
export function useAtomUsage(
  window: AtomUsageWindow = "30d",
  sort: AtomUsageSort = "leastUsed",
) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["atom-usage", workspaceId, window, sort],
    queryFn: () => fetchAtomUsage(workspaceId, window, sort),
    enabled: !!workspaceId,
    staleTime: 1000 * 60 * 60,
  });
}

// append-only audit log.
// Powers (a) the History tab in a Convention/Fact drawer
// (filter by entityType + entityId) and (b) the workspace-wide Activity
// feed on /context/overview (no filters). Pagination is cursor-based.
export type ContextEntityType =
  | "CONVENTION"
  | "FACT"
  | "RECOMMENDATION"
  | "KNOWLEDGE_SOURCE";

export type ContextAction =
  | "CREATE"
  | "APPROVE"
  | "DISMISS"
  | "EDIT"
  | "ARCHIVE"
  | "RESCOPE"
  | "OWNER_CHANGE";

export interface ContextEvent {
  id: string;
  workspaceId: string;
  actorId: string;
  entityType: ContextEntityType;
  entityId: string;
  action: ContextAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  occurredAt: string;
}

export interface ContextEventsPage {
  events: ContextEvent[];
  nextCursor: string | null;
  knownActions: ContextAction[];
}

async function fetchContextEvents(
  workspaceId: string,
  params: {
    entityType?: ContextEntityType;
    entityId?: string;
    cursor?: string;
    take?: number;
  },
): Promise<ContextEventsPage> {
  const res = await api.get<{ success: boolean; data: ContextEventsPage }>(
    `/workspaces/${workspaceId}/context/overview/events`,
    { params },
  );
  return res.data.data;
}

// REVIEW_CATCH counts per atom.
// `conventions[id]` maps to the per-atom REVIEW_CATCH count
// in the chosen window. Counts are 0 today everywhere - the producer (PR-
// review hook) is forward-compat;
// the chip stays hidden at count=0 so there's no UI noise in the meantime.
export type ReviewCatchWindow = "7d" | "30d";

export interface ReviewCatchCountsResponse {
  window: ReviewCatchWindow;
  conventions: Record<string, number>;
}

async function fetchReviewCatches(
  workspaceId: string,
  window: ReviewCatchWindow,
): Promise<ReviewCatchCountsResponse> {
  const res = await api.get<{
    success: boolean;
    data: ReviewCatchCountsResponse;
  }>(`/workspaces/${workspaceId}/context/overview/review-catches`, {
    params: { window },
  });
  return res.data.data;
}

export function useReviewCatches(window: ReviewCatchWindow = "7d") {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["review-catches", workspaceId, window],
    queryFn: () => fetchReviewCatches(workspaceId, window),
    enabled: !!workspaceId,
    // Counts grow monotonically over the window; refetch on a slower beat
    // than the per-row queries so this never blocks library page paint.
    staleTime: 60_000,
  });
}

// Manager-set char budget for the per-session injection bundle.
export interface CharBudget {
  /** Manager-set value, or null when the workspace uses the server default. */
  budget: number | null;
  /** What actually applies at injection (`budget ?? default`). */
  effectiveBudget: number;
  min: number;
  max: number;
  default: number;
}

async function fetchCharBudget(workspaceId: string): Promise<CharBudget> {
  const res = await api.get<{ success: boolean; data: CharBudget }>(
    `/workspaces/${workspaceId}/context/overview/char-budget`,
  );
  return res.data.data;
}

export function useCharBudget() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";

  return useQuery({
    queryKey: ["context-char-budget", workspaceId],
    queryFn: () => fetchCharBudget(workspaceId),
    enabled: !!workspaceId,
  });
}

export function useSetCharBudget() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (budget: number | null): Promise<CharBudget> => {
      const res = await api.put<{ success: boolean; data: CharBudget }>(
        `/workspaces/${workspaceId}/context/overview/char-budget`,
        { budget },
      );
      return res.data.data;
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["context-char-budget", workspaceId], data);
    },
  });
}

export function useContextEvents(opts: {
  entityType?: ContextEntityType;
  entityId?: string;
  pageSize?: number;
}) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const take = opts.pageSize ?? 50;
  // Drawer-tab use cases need both entityType + entityId. The Activity
  // feed passes neither. Anything in between (entityType alone) is
  // legal - backend filters apply consistently - but no UI uses it.
  return useInfiniteQuery({
    queryKey: [
      "context-events",
      workspaceId,
      opts.entityType ?? null,
      opts.entityId ?? null,
      take,
    ],
    queryFn: ({ pageParam }) =>
      fetchContextEvents(workspaceId, {
        entityType: opts.entityType,
        entityId: opts.entityId,
        cursor: pageParam as string | undefined,
        take,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!workspaceId,
  });
}
