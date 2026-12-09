import { Navigate } from "react-router";

import { useSummary } from "@/components/km/api";
import { useFirstLookSeen } from "@/components/km/first-look-seen";
import { KM_PATHS } from "@/components/km/paths";

/**
 * Where the app opens: what Harbor found on this Mac.
 *
 * - The first time there is a scan, First look (it marks itself seen).
 * - After that, Overview: Needs you on top, then what each agent reads
 *   where, with the gaps marked. Its sidebar row carries the Needs you count.
 *
 * If the summary cannot be read (no session yet, the app still starting), it
 * opens What your AI knows: the app shell shows the sign-in page when there is
 * no session, and that screen says what is wrong when there is one.
 */
export function startPath(
  summary: { findingsOpen: number } | null | undefined,
  firstLookSeen: boolean,
): string {
  if (!summary) return KM_PATHS.instructions;
  if (!firstLookSeen) return KM_PATHS.firstOpen;
  return KM_PATHS.overview;
}

export default function LocalIndex(): React.ReactElement | null {
  const summary = useSummary();
  const seen = useFirstLookSeen((s) => s.seen);
  // A blank frame for the moment it takes, not a flash of the wrong page.
  if (summary.isPending) return null;
  return <Navigate to={startPath(summary.data, seen)} replace />;
}
