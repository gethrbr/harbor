/**
 * `/settings/profile`: a redirect to the Account dialog's Profile section.
 *
 * The body lives in `components/account/profile-settings.tsx`. The address
 * stays alive because /start links to it.
 */
import { Navigate } from "react-router";

export function meta() {
  return [{ title: "Profile | Harbor" }];
}

export default function ProfileSettingsRedirect(): React.ReactElement {
  return <Navigate to="/home?account=profile" replace />;
}
