import { useEffect, useRef } from "react";

import {
  keepPreviousData,
  type UseQueryResult,
  useQuery,
} from "@tanstack/react-query";

import { type ChangesView, changesBridge, viewOf } from "./changes-model";

/** While the agent works, the changes are read again this often, and no more. */
export const CHANGES_POLL_MS = 5_000;

export const CHANGES_KEY = ["km", "threads", "changes"] as const;

/** Why the tab cannot read changes here, or null when it can. */
export function cannotReadChanges(cwd: string | null): string | null {
  const bridge = changesBridge();
  if (!bridge) return "Open the Harbor app to see what the agent changed.";
  if (!bridge.threadChanges) {
    return "Restart Harbor to see changes here. This copy of the app was opened before they arrived.";
  }
  if (!cwd) return "Harbor does not know which folder this chat ran in.";
  return null;
}

async function readChanges(
  cwd: string,
  focus: readonly string[] | null,
): Promise<ChangesView> {
  const read = changesBridge()?.threadChanges;
  if (!read) throw new Error("This copy of the app cannot read changes.");
  return viewOf(
    await read(
      focus && focus.length > 0 ? { cwd, focus: [...focus] } : { cwd },
    ),
  );
}

/**
 * The uncommitted changes in a chat's folder. Read when the chat opens, when
 * the window comes back into focus, every 5 seconds while the agent runs in
 * this chat, and once more when that run ends.
 *
 * `focus` is the files this chat changed: the app gives their diffs the 200 KB
 * cap first, so a folder full of other work never leaves this chat's out.
 * Every caller for one chat passes the same list, so they share one read.
 */
export function useThreadChanges(
  cwd: string | null,
  running: boolean,
  focus: readonly string[] | null = null,
): UseQueryResult<ChangesView> {
  const query = useQuery({
    queryKey: [...CHANGES_KEY, cwd, focus ? [...focus].sort().join("\n") : ""],
    queryFn: () => readChanges(cwd ?? "", focus),
    // A new focus (the agent touched one more file) keeps the list on screen while it reads.
    placeholderData: keepPreviousData,
    enabled: cannotReadChanges(cwd) === null,
    refetchInterval: running ? CHANGES_POLL_MS : false,
    refetchOnWindowFocus: true,
    staleTime: 1_000,
    retry: false,
  });
  const wasRunning = useRef(running);
  const { refetch } = query;
  useEffect(() => {
    if (wasRunning.current && !running && cwd) void refetch();
    wasRunning.current = running;
  }, [running, cwd, refetch]);
  return query;
}
