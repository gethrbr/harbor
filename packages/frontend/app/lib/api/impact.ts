// The Impact Overview on Home: what Harbor did for this workspace.
// Backend: `GET /workspaces/:id/context/impact` (`services/impact.service.ts`).
// holds every definition.

import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export type AgentVendor =
  | "claude"
  | "cursor"
  | "codex"
  | "copilot"
  | "gemini"
  | "opencode"
  | "unknown";
export type ImpactAtomKind = "CONVENTION" | "FACT";

export interface MetricValue {
  value: number;
  previous: number;
}

export interface ImpactMetrics {
  sessionsHelped: MetricValue;
  delivered: MetricValue;
  reused: MetricValue;
  longTermRecalled: MetricValue;
  oldestRecallDays: number | null;
  usedAcrossAgents: MetricValue;
  agentReportedUsed: MetricValue;
}

export interface ReviewSeriesPoint {
  date: string;
  /** PRs whose latest posted review in the window landed this day. */
  prs: number;
  findings: number;
}

export interface GitHubImpact {
  prsReviewed: MetricValue;
  findingsShown: MetricValue;
  markedHelpful: MetricValue;
  reposCovered: MetricValue;
  /** Daily; sums to the window's tiles. */
  series: ReviewSeriesPoint[];
  /** Every posted review since the App went in. */
  allTime: { prsReviewed: number; since: string | null };
}

export interface ImpactAtomRef {
  atomId: string;
  entityId: string;
  kind: ImpactAtomKind;
  label: string;
}

export type HighlightKind =
  | "cited_long_term"
  | "cross_agent"
  | "long_term"
  | "most_reused";

export interface ImpactHighlight {
  kind: HighlightKind;
  atom: ImpactAtomRef;
  ageDays: number;
  sessions: number;
  vendors: AgentVendor[];
  lastAt: string;
  cited: boolean;
}

export type JourneyStep =
  | { type: "learned"; at: string; origin: string | null }
  | { type: "first_delivered"; at: string; vendor: AgentVendor }
  | {
      type: "recalled";
      at: string;
      vendor: AgentVendor;
      cited: boolean;
      sessionsBetween: number;
    };

export interface ImpactJourney {
  atom: ImpactAtomRef;
  steps: JourneyStep[];
  spanDays: number;
}

export interface SeriesPoint {
  date: string;
  delivered: number;
  reused: number;
  /** Sessions first helped this day; sums to "Sessions helped". */
  newSessions: number;
}

export interface TopKnowledgeRow {
  atom: ImpactAtomRef;
  sessions: number;
  vendors: AgentVendor[];
  people: number;
  citedSessions: number;
  lastUsedAt: string;
}

export interface ImpactCapabilities {
  memory: boolean;
  github: boolean;
  vendors: AgentVendor[];
  rules: number;
}

export interface ImpactHealth {
  possibleConflicts: number;
  contradicted: number;
  neverDelivered: number;
}

export interface Impact {
  windowDays: number;
  asOf: string;
  trackingSince: string | null;
  truncated: boolean;
  features: ImpactCapabilities;
  metrics: ImpactMetrics;
  github: GitHubImpact | null;
  highlight: ImpactHighlight | null;
  journeys: ImpactJourney[];
  series: SeriesPoint[];
  topKnowledge: TopKnowledgeRow[];
  vendorsSeen: AgentVendor[];
  health: ImpactHealth;
}

async function fetchImpact(
  workspaceId: string,
  windowDays: number,
): Promise<Impact> {
  const res = await api.get<{ success: boolean; data: Impact }>(
    `/workspaces/${workspaceId}/context/impact`,
    { params: { windowDays } },
  );
  return res.data.data;
}

/** The Impact Overview for one window (7, 30 or 90 days). */
export function useImpact(windowDays: number) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["impact", workspaceId, windowDays],
    queryFn: () => fetchImpact(workspaceId, windowDays),
    enabled: !!workspaceId,
    staleTime: 1000 * 60,
    // Keep the last window's numbers on screen while the next one loads, but
    // never another workspace's.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === workspaceId ? previous : undefined,
  });
}
