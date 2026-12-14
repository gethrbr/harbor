// The rules Harbor sent into one chat, each marked: broke, no problem seen, or
// not checked, with what the mark rests on.
// Backend: `GET /workspaces/:id/context/session-rules?sessionIds=a,b`
// (`services/session-rules.service.ts`, which holds every definition).

import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export type SessionRuleStatus = "broke" | "ok" | "unchecked";

export type GuardMode = "OBSERVE" | "WARN" | "BLOCK" | "HOLD";

export type SessionRuleSignal =
  | {
      kind: "guard";
      at: string;
      /** The guard's mode on the machine: BLOCK and HOLD stopped the call. */
      mode: GuardMode;
      /** The program the agent ran, never its arguments. */
      program: string;
    }
  | {
      kind: "correction";
      at: string;
      /** What Harbor wrote down from the person's correction. */
      text: string;
      /** True when the capture named this rule; false when only the words match. */
      named: boolean;
    };

export interface SessionRule {
  atomId: string;
  conventionId: string;
  text: string;
  alwaysOn: boolean;
  timesSent: number;
  /** The first time any of the chat's sessions got it. */
  firstSentAt: string;
  /** The first time each session got it, by session id. Absent from an older server. */
  firstSentAtBySession?: Record<string, string>;
  status: SessionRuleStatus;
  signals: SessionRuleSignal[];
  /** For "ok": the check that ran. */
  checkedBy: "guard" | null;
  /** The guard's names for the rule, as a stop or a file flag names it. */
  guardKeys: string[];
  /** What the agent said about it itself; never the mark's basis. */
  agentSaid: "applied" | "not-relevant" | "out-of-date" | null;
  /** Which of the asked sessions got it. Absent from an older server. */
  sessions?: string[];
  /** The words of the ask it shared the first time it was sent. Absent from an older server. */
  matched?: string[];
  /** The chat it was learned in, when Harbor caught it from one of yours. */
  learnedIn?: RuleOrigin | null;
}

/** Where a rule came from: the agent session it was caught in, and when. */
export interface RuleOrigin {
  sessionId: string;
  at: string;
}

export interface SessionRules {
  rules: SessionRule[];
  truncated: boolean;
}

/** At most this many session ids go in one ask, as the backend bounds it. */
const SESSION_IDS_MAX = 10;

async function fetchSessionRules(
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<SessionRules> {
  const res = await api.get<{ success: boolean; data: SessionRules }>(
    `/workspaces/${workspaceId}/context/session-rules`,
    { params: { sessionIds: sessionIds.join(",") } },
  );
  return res.data.data;
}

/** The rules one chat's agent sessions got. Off with no session ids. */
export function useSessionRules(sessionIds: readonly string[]) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const ids = sessionIds.slice(0, SESSION_IDS_MAX);
  return useQuery({
    queryKey: ["session-rules", workspaceId, ids.join(",")],
    queryFn: () => fetchSessionRules(workspaceId, ids),
    enabled: !!workspaceId && ids.length > 0,
    staleTime: 1000 * 30,
    retry: false,
  });
}

/** At most this many rule ids go in one origins ask, as the backend bounds it. */
const ORIGIN_IDS_MAX = 200;

async function fetchRuleOrigins(
  workspaceId: string,
  conventionIds: readonly string[],
): Promise<Record<string, RuleOrigin>> {
  const res = await api.get<{
    success: boolean;
    data: { origins: Record<string, RuleOrigin> };
  }>(`/workspaces/${workspaceId}/context/session-rules/origins`, {
    params: { conventionIds: conventionIds.join(",") },
  });
  return res.data.data.origins;
}

/**
 * The chat each Harbor rule was learned in (your own captures only), by rule
 * id. Rules with no known origin are absent. Off with no ids.
 */
export function useRuleOrigins(conventionIds: readonly string[]) {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const ids = [...new Set(conventionIds)].sort().slice(0, ORIGIN_IDS_MAX);
  return useQuery({
    queryKey: ["rule-origins", workspaceId, ids.join(",")],
    queryFn: () => fetchRuleOrigins(workspaceId, ids),
    enabled: !!workspaceId && ids.length > 0,
    staleTime: 1000 * 60,
    retry: false,
  });
}
