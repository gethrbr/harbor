/**
 * `/settings/agents`: a redirect to the Account dialog's Coding agents section.
 *
 * The body lives in `components/account/coding-agents-settings.tsx`. The
 * address stays alive because notification emails and /start link to it.
 */
import { Navigate } from "react-router";

export function meta() {
  return [{ title: "Coding agents | Harbor" }];
}

export default function CodingAgentsSettingsRedirect(): React.ReactElement {
  return <Navigate to="/home?account=agents" replace />;
}
