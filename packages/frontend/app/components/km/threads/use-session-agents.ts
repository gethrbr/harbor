/**
 * Which agent ran each chat this Mac knows, read from the Threads page's own
 * list (never fetched again here) and the switches between agents. Used to
 * say which agent a rule was learned with.
 */
import { useCallback, useMemo } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router";

import type { AgentId } from "@/lib/api/knowledge-contract";

import { sessionAgents } from "./memory-reach";
import type { AgentThread } from "./model";
import { useSwitchGroups } from "./switches";

/** The Threads page's list key (`routes/app/km/threads.tsx`). */
export const THREADS_LIST_KEY = ["km", "threads"] as const;

/** The chats the Threads page listed, from its cache; this never asks the app itself. */
export function useListedThreads(): readonly AgentThread[] {
  const client = useQueryClient();
  const { data } = useQuery<AgentThread[]>({
    queryKey: THREADS_LIST_KEY,
    queryFn: () => client.getQueryData<AgentThread[]>(THREADS_LIST_KEY) ?? [],
    enabled: false,
  });
  return data ?? [];
}

/** Each known session's agent. */
export function useSessionAgents(): ReadonlyMap<string, AgentId> {
  const threads = useListedThreads();
  const groups = useSwitchGroups();
  return useMemo(() => sessionAgents(threads, groups), [threads, groups]);
}

/** Open another chat on the Threads page, as a click on it in the list does (`?thread=`). */
export function useOpenChat(): (sessionId: string) => void {
  const [, setParams] = useSearchParams();
  return useCallback(
    (sessionId: string) =>
      setParams((was) => {
        const next = new URLSearchParams(was);
        next.set("thread", sessionId);
        return next;
      }),
    [setParams],
  );
}
