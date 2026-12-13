/**
 * The one read of the desktop app's `doctor()` on Settings, Coding agents.
 * "Is Harbor working" and "Your agents" both draw it, from one cached query,
 * so the card and the list can never say different things about an agent
 * (they did, 12-13: six "not fully set up" rows over six "Set up" rows).
 */
import { useQuery, type UseQueryResult } from "@tanstack/react-query";

import { HEALTH_IN_APP_HINT } from "@/components/km/doctor-health";
import { useMainCapabilities } from "@/components/km/project-menu";
import type { SetupReport } from "@/components/km/setup-checks";
import { RESTART_HARBOR } from "@/lib/desktop-ipc";

export const DOCTOR_KEY = ["km", "doctor-health"] as const;

/** Why the check cannot run here, or null when it can. */
function useLockedWhy(): string | null {
  const capabilities = useMainCapabilities();
  const bridge = typeof window === "undefined" ? undefined : window.harbor;
  if (!bridge) return HEALTH_IN_APP_HINT;
  if (!bridge.doctor || capabilities === "failed") return RESTART_HARBOR;
  if (Array.isArray(capabilities) && !capabilities.includes("doctor")) {
    return RESTART_HARBOR;
  }
  return null;
}

async function askDoctor(): Promise<SetupReport> {
  const bridge = window.harbor;
  const doctor = bridge?.doctor?.bind(bridge);
  if (!doctor) throw new Error(RESTART_HARBOR);
  return doctor();
}

export interface DoctorRead {
  /** Why the check cannot run here, or null when it can. */
  lockedWhy: string | null;
  query: UseQueryResult<SetupReport>;
}

/** doctor's report, once per visit; "Check again" (`refetch`) asks again. */
export function useDoctorReport(): DoctorRead {
  const lockedWhy = useLockedWhy();
  const capabilities = useMainCapabilities();
  const query = useQuery({
    queryKey: DOCTOR_KEY,
    queryFn: askDoctor,
    // Not before the app says which calls it answers: an older one has no doctor.
    enabled: lockedWhy === null && capabilities !== null,
    // A look at Settings checks once; "Check again" is the way to ask twice.
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  return { lockedWhy, query };
}
