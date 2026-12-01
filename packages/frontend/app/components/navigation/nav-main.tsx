import {
  ArrowRightLeft,
  Boxes,
  FolderOpen,
  House,
  Layers,
  Network,
  ShieldCheck,
} from "lucide-react";
import { useLocation } from "react-router";

import { useContextInboxCount } from "@/lib/api/context-inbox-count";
import {
  APP_HOME_PATH,
  CONTEXT_REVIEW_PATH,
  SPACES_SETTINGS_PATH,
} from "@/lib/constants/routes";

import { BrainNavButton } from "./brain-nav-button";
import { SidebarNavRow } from "./sidebar-nav-row";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuItem,
} from "../ui/sidebar";

/**
 * A titled section of the sidebar. Sections are plain headings, not drawers:
 * the tour points at rows inside them, and a collapsed drawer unmounts its rows.
 */
function NavSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <SidebarGroup className="mt-4 p-0">
      <SidebarGroupLabel>{title}</SidebarGroupLabel>
      <SidebarMenu>{children}</SidebarMenu>
    </SidebarGroup>
  );
}

/**
 * The three verbs, at the top of the one sidebar.
 *
 * One navigation, not a second rail inside the content area: a second rail
 * made the brain read as a settings section.
 *
 * Hooks live in this child rather than in `NavMain` so the inbox-count queries
 * only run for workspaces that actually have the context layer.
 */
function BrainNav(): React.ReactElement {
  const location = useLocation();
  const pendingCount = useContextInboxCount();

  return (
    <>
      <NavSection title="Brain">
        <SidebarMenuItem key="context-inbox">
          <BrainNavButton
            to={CONTEXT_REVIEW_PATH}
            // "Review" names the act; "Inbox" names the notification row.
            label="Review"
            icon={Layers}
            isActive={location.pathname.startsWith(CONTEXT_REVIEW_PATH)}
            badge={pendingCount}
          />
        </SidebarMenuItem>
        <SidebarMenuItem key="knowledge">
          <BrainNavButton
            to="/knowledge"
            label="Knowledge"
            icon={FolderOpen}
            // A how-to is a kind of knowledge, so
            // its page at `/knowledge/how-tos/:id` lights this row too.
            isActive={location.pathname.startsWith("/knowledge")}
          />
        </SidebarMenuItem>
        {/* Graph is its own row, under Knowledge because it draws the same
          atoms: one list, one canvas. */}
        <SidebarMenuItem key="graph">
          <BrainNavButton
            to="/graph"
            label="Graph"
            icon={Network}
            isActive={location.pathname.startsWith("/graph")}
          />
        </SidebarMenuItem>
        {/* Spaces, where knowledge is filed: created, renamed and deleted on
          the settings page this row opens. */}
        <SidebarMenuItem key="spaces">
          <BrainNavButton
            to={SPACES_SETTINGS_PATH}
            label="Spaces"
            icon={Boxes}
            isActive={location.pathname.startsWith(SPACES_SETTINGS_PATH)}
          />
        </SidebarMenuItem>
      </NavSection>
      <NavSection title="Agents">
        {/* **a top-level row, not a drawer under
          Connections.** Connections is the supply line ("Sources feed the
          brain; Agents & MCP read it") and this is the other half of the
          product: the brain's rules bound to the actions they govern, enforced
          in the PreToolUse arm. Filing the control plane under a collapsed
          group about connectors would say it is plumbing. */}
        <SidebarMenuItem key="guardrails">
          <BrainNavButton
            to="/guardrails"
            label="Guardrails"
            icon={ShieldCheck}
            isActive={location.pathname.startsWith("/guardrails")}
          />
        </SidebarMenuItem>
        <SidebarMenuItem key="handoffs">
          <BrainNavButton
            to="/handoffs"
            label="Handoffs"
            icon={ArrowRightLeft}
            isActive={location.pathname.startsWith("/handoffs")}
          />
        </SidebarMenuItem>
      </NavSection>
    </>
  );
}

export function NavMain() {
  const location = useLocation();

  return (
    <>
      <SidebarMenu className="mt-4">
        {/* Home, the page the app opens on. */}
        <SidebarMenuItem key="home">
          <SidebarNavRow
            label="Home"
            icon={House}
            isActive={location.pathname === APP_HOME_PATH}
            to={APP_HOME_PATH}
          />
        </SidebarMenuItem>
      </SidebarMenu>
      <BrainNav />
    </>
  );
}
