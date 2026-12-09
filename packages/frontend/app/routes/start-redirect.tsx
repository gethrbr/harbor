import { Navigate } from "react-router";

import { KM_PATHS } from "@/components/km/paths";

/**
 * `/start`: the old Get started checklist. The knowledge manager has no
 * checklist (onboarding plan, O3), so an old link or bookmark opens Overview,
 * which leads with Needs you.
 */
export default function StartRedirect(): React.ReactElement {
  return <Navigate to={KM_PATHS.overview} replace />;
}
