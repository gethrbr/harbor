import { Navigate } from "react-router";

import { APP_HOME_PATH } from "@/lib/constants/routes";

/**
 * The local edition's `/`. The `/` of `app/cloud/` sorts out
 * sign-in links, onboarding and organisations; locally there is one user and one
 * workspace, so it goes straight to Home. The app shell shows the
 * "run `harbor open`" page when the browser has no session.
 */
export default function LocalIndex() {
  return <Navigate to={APP_HOME_PATH} replace />;
}
