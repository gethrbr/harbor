/**
 * The data the WHERE pages share: the setup grid's rows built from what the
 * app already loads (summary, rules, skills, findings), and the open
 * findings as this window sees them.
 */
import { useMemo } from "react";

import type { AgentId, Finding } from "@/lib/api/knowledge-contract";

import { useFindings, useKnowledgeItems, useSkills, useSummary } from "./api";
import { statusOf, useDecisions } from "./session-store";
import { setupRows, type SetupRow } from "./setup/setup-model";
import { useFoundAgents } from "./summary";

export interface WhereData {
  rows: SetupRow[];
  /** Findings still open in this window. */
  open: Finding[];
  /** False while anything loads. */
  ready: boolean;
  /** Something failed to load. */
  error: boolean;
  retry: () => void;
  /** Chats per agent on this Mac in 30 days; null when Harbor does not know. */
  usageAll: Partial<Record<AgentId, number>> | null;
}

export function useWhereData(): WhereData {
  const summary = useSummary();
  const items = useKnowledgeItems();
  const skills = useSkills();
  const findings = useFindings();
  const found = useFoundAgents();
  const done = useDecisions((s) => s.done);

  const ready =
    found.ready && Boolean(items.data && skills.data && findings.data);
  const error = items.isError || skills.isError || findings.isError;

  const { rows, open } = useMemo((): Pick<WhereData, "rows" | "open"> => {
    if (!items.data || !skills.data || !findings.data) {
      return { rows: [], open: [] };
    }
    const isOpen = (f: Finding): boolean => statusOf(f, done) === "open";
    const sessions = summary.data?.sessions;
    return {
      rows: setupRows({
        agents: found.agents,
        items: items.data,
        skills: skills.data,
        findings: findings.data,
        repos: summary.data?.repos ?? [],
        isOpen,
        usage: sessions?.byRepo,
        usageAll: sessions?.byAgent,
      }),
      open: findings.data.filter(isOpen),
    };
  }, [
    items.data,
    skills.data,
    findings.data,
    summary.data,
    found.agents,
    done,
  ]);

  return {
    rows,
    open,
    usageAll: summary.data?.sessions.byAgent ?? null,
    ready,
    error,
    retry: () => {
      void items.refetch();
      void skills.refetch();
      void findings.refetch();
    },
  };
}
