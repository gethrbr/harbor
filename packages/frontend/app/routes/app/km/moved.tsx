/**
 * Old addresses (KNOWLEDGE_UX_REDESIGN_PLAN, R1). Each one opens its new page
 * with its query kept, so a saved link, a bookmark or a link the app still
 * builds keeps working:
 *
 * - `/overview` opens To fix, `/history` Changes and `/guardrails` Blocked
 *   commands.
 * - `/instructions` and `/memory` open Knowledge on Rules or Notes; an
 *   `?item=` that is a note opens on Notes. `/graph` opens Knowledge's Graph
 *   view.
 * - `/skills` and `/knowledge/skills` open Knowledge's Skills tab, where
 *   the switches are; `/cost` opens Tools.
 *
 * Machines is only this Mac, so it opens Agents. Settings' General and How
 * Harbor learns open Coding agents; Settings' Spaces opens the Spaces page.
 */
import { Navigate, useLocation } from "react-router";

import { useKnowledgeItems } from "@/components/km/api";
import { kindOf, typeFrom } from "@/components/km/manager";
import {
  graphPath,
  KM_PATHS,
  knowledgePath,
  moduleRedirect,
  OLD_PATHS,
} from "@/components/km/paths";
import { WHERE_PATHS } from "@/components/km/where";
import { OLD_SPACES_SETTINGS_PATH, SPACES_PATH } from "@/lib/constants/routes";

/** Old addresses, and the page each one opens now. */
const MOVED: Readonly<Record<string, string>> = {
  [OLD_PATHS.overview]: KM_PATHS.overview,
  [OLD_PATHS.history]: KM_PATHS.history,
  [OLD_PATHS.guardrails]: KM_PATHS.blocked,
  [KM_PATHS.skills]: knowledgePath("skills"),
  [`${KM_PATHS.knowledge}/skills`]: knowledgePath("skills"),
  "/cost": KM_PATHS.tools,
  [WHERE_PATHS.machines]: WHERE_PATHS.agents,
  "/settings/workspace/general": "/settings/agents",
  "/settings/workspace/brain": "/settings/agents",
  [OLD_SPACES_SETTINGS_PATH]: SPACES_PATH,
};

/** `to` with the old address's query added; `to` may carry its own. */
function withQuery(to: string, search: string): string {
  const query = search.replace(/^\?/, "");
  if (!query) return to;
  return `${to}${to.includes("?") ? "&" : "?"}${query}`;
}

export default function MovedRoute(): React.ReactElement | null {
  const { pathname, search, hash } = useLocation();
  const params = new URLSearchParams(search);
  const path = pathname.replace(/\/+$/, "");
  const item = params.get("item");
  // Only an old Rules link with a rule open needs the list, to know whether
  // that rule is a note or a learning, which open on their own tabs.
  const needsItems = path === KM_PATHS.instructions && item !== null;
  const items = useKnowledgeItems();

  // Settings' old "Work outside a repo" anchor opens that pane on Spaces.
  if (path === OLD_SPACES_SETTINGS_PATH && hash === "#outside-repos") {
    return <Navigate replace to={`${SPACES_PATH}?open=outside-repos`} />;
  }

  const moved = MOVED[path];
  if (moved) return <Navigate replace to={withQuery(moved, search)} />;
  if (path === KM_PATHS.graph) {
    return <Navigate replace to={graphPath(params, typeFrom(params))} />;
  }
  if (path === KM_PATHS.memory) {
    params.set("type", "notes");
    return <Navigate replace to={moduleRedirect(`?${params.toString()}`)} />;
  }
  if (needsItems && items.isPending) return null;
  const found = needsItems ? items.data?.find((i) => i.id === item) : undefined;
  const kind = found ? kindOf(found.source.kind) : null;
  const itemType =
    kind === "notes" ? "notes" : kind === "harbor" ? "learnings" : null;
  return <Navigate replace to={moduleRedirect(search, itemType)} />;
}
