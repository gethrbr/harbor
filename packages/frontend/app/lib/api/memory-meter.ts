// The memory meter: rules repeated for you, mistakes blocked and corrections
// learned, over the last 7 and 30 days.
// Backend: `GET /workspaces/:id/context/memory-meter`
// (`services/memory-meter.service.ts`, which holds every definition).

import { useQuery } from "@tanstack/react-query";

import api from "./axios";
import { useWorkspaceStore } from "../../stores/workspaces";

export interface MemoryMeterWindow {
  days: 7 | 30;
  /** Rule deliveries to a later session than the rule's first one. */
  rulesRepeated: number;
  mistakesBlocked: {
    /** Refused outright (Block). */
    denied: number;
    /** Held for the person's OK (Hold). */
    asked: number;
  };
  correctionsLearned: {
    /** Learnings staged from your sessions, not undone. */
    captures: number;
    /** Your own preferences saved. */
    preferences: number;
  };
}

export interface MemoryMeter {
  asOf: string;
  windows: MemoryMeterWindow[];
  /** Oldest serve the repeat count reached, or null when there were none. */
  trackingSince: string | null;
  /** The serve read hit its cap, so the repeat count may be low. */
  truncated: boolean;
}

async function fetchMemoryMeter(workspaceId: string): Promise<MemoryMeter> {
  const res = await api.get<{ success: boolean; data: MemoryMeter }>(
    `/workspaces/${workspaceId}/context/memory-meter`,
  );
  return res.data.data;
}

/** The memory meter for the active workspace. */
export function useMemoryMeter() {
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  return useQuery({
    queryKey: ["memory-meter", workspaceId],
    queryFn: () => fetchMemoryMeter(workspaceId),
    enabled: !!workspaceId,
    staleTime: 1000 * 60,
  });
}
