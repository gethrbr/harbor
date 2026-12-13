// The memory meter's last 7 days, day by day, for the line on Home.
// Backend: `GET /workspaces/:id/context/memory-week?utcOffset=`
// (`services/memory-week.service.ts`, which holds every definition).

import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface MemoryWeekDay {
  /** The viewer's calendar day, `YYYY-MM-DD`. */
  date: string;
  /** Agent chats Harbor sent rules into that day. */
  chats: number;
  /** Rules put into an agent's context, one per rule per send. */
  rulesDelivered: number;
  /** Guard stops: refused (Block) or held for an OK (Hold). */
  mistakesStopped: number;
  /** Your captures (not undone) and preferences saved. */
  correctionsLearned: number;
}

export interface MemoryWeek {
  asOf: string;
  /** Oldest first, today last. */
  days: MemoryWeekDay[];
  /** The served read was cut, so chats and rules may be low. */
  truncated: boolean;
}

async function fetchMemoryWeek(workspaceId: string): Promise<MemoryWeek> {
  // Minutes east of UTC: the opposite sign of `getTimezoneOffset`.
  const utcOffset = -new Date().getTimezoneOffset();
  const res = await api.get<{ success: boolean; data: MemoryWeek }>(
    `/workspaces/${workspaceId}/context/memory-week`,
    { params: { utcOffset } },
  );
  return res.data.data;
}

/** The last 7 days of the meter for the active workspace. */
export function useMemoryWeek() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["memory-week", workspaceId],
    queryFn: () => fetchMemoryWeek(workspaceId),
    enabled: !!workspaceId,
    staleTime: 1000 * 60,
  });
}
