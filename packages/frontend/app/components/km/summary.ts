/**
 * The agents found on this Mac, and the session counts, in one place. They
 * come from `GET /summary`; only when the server has no such route (404) are
 * the agents worked out from the items, and then there are no session counts.
 */
import { useMemo } from "react";

import type { AgentId, KnowledgeSummary } from "@/lib/api/knowledge-contract";

import { useKnowledgeItems, useSummary } from "./api";
import { agentsFound } from "./model";

export interface FoundAgents {
  /** Claude Code first, then the order of `AGENT_IDS`. One entry is one-agent mode. */
  agents: AgentId[];
  /** Null when the server has no summary route. */
  sessions: KnowledgeSummary["sessions"] | null;
  /** False until the summary, or the fallback's items, have loaded. */
  ready: boolean;
}

export function useFoundAgents(): FoundAgents {
  const summary = useSummary();
  const fallback = summary.isSuccess && summary.data === null;
  const items = useKnowledgeItems();
  return useMemo((): FoundAgents => {
    if (summary.data) {
      return {
        agents: agentsFound([{ loadedBy: summary.data.agents }]),
        sessions: summary.data.sessions,
        ready: true,
      };
    }
    // While the summary loads, or if it failed, the items still tell the
    // agents; only a 404 makes them the answer for good.
    return {
      agents: agentsFound(items.data ?? []),
      sessions: null,
      ready: fallback
        ? Boolean(items.data)
        : summary.isError && Boolean(items.data),
    };
  }, [summary.data, summary.isError, fallback, items.data]);
}
