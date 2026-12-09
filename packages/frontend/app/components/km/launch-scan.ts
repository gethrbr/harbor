/**
 * Where the Harbor app's scan of this Mac stands, from the bridge's `onScan`
 * (desktop `bridge.ts`). First look waits on it, so its report never plays
 * over an empty or old snapshot.
 */
import { useEffect, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import { kmKeys } from "./api";

/** The desktop's `ScanState`: `seq` grows with every change. */
export type ScanState = { seq: number } & (
  | { state: "idle" }
  | { state: "reading" }
  | { state: "done"; agents: Record<string, number> }
  | { state: "failed"; error: string }
);

/** The bridge's scan events. An older Harbor app has none. */
export interface ScanEvents {
  onScan?(listener: (state: ScanState) => void): () => void;
}

/** The bridge's `onScan`, or null in a plain browser or an app too old to have it. */
function scanEvents(): ScanEvents["onScan"] | null {
  if (typeof window === "undefined") return null;
  const bridge = window.harbor;
  return bridge?.onScan ? bridge.onScan.bind(bridge) : null;
}

/** Whether this page can hear the app's scan; read once, the bridge never changes. */
export function hearsScan(): boolean {
  return scanEvents() !== null;
}

/**
 * The scan's state, or null when the page cannot hear it (then poll the
 * summary). When a scan finishes, every knowledge read is fetched again.
 */
export function useLaunchScan(): ScanState | null {
  const client = useQueryClient();
  const [state, setState] = useState<ScanState | null>(null);
  useEffect(() => {
    const onScan = scanEvents();
    if (!onScan) return undefined;
    return onScan((next) => {
      if (next.state === "done") {
        void client.invalidateQueries({ queryKey: kmKeys.all });
      }
      setState(next);
    });
  }, [client]);
  return state;
}
