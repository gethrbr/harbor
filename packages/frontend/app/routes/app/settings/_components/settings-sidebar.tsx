import { Cable, MessagesSquare } from "lucide-react";
import { useLocation } from "react-router";

import { SidebarNavRow } from "@/components/navigation/sidebar-nav-row";
import { SidebarMenu, SidebarMenuItem } from "@/components/ui/sidebar";

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

// General and How Harbor learns are hidden on the local edition: one person
// on one Mac has nothing to set there (RELEASE_SCOPE_PLAN). Their addresses
// open Coding agents (`moved.tsx`). Spaces is not here: it is a row of the
// app's own sidebar, so binding repos is in plain sight (decided 2026-12-08),
// and its old address opens that page.
const SETTINGS_ITEMS: readonly NavItem[] = [
  // One person on one machine: no account menu, so Coding agents is a row here.
  { to: "/settings/agents", label: "Coding agents", icon: Cable },
  // How a new chat starts and what tells you about a run (`chats.tsx`).
  { to: "/settings/chats", label: "Chats", icon: MessagesSquare },
];

/**
 * The settings sections, drawn inside the app's own sidebar while you are under
 * /settings (`app-sidebar.tsx`). That sidebar is the only place it renders, on
 * a phone too, so it has no panel of its own: no fill, width or corner.
 *
 * The rows are the app rail's own (`SidebarNavRow`): 30px, a 15px icon, 13px
 * words, the sliding pill, the sheet closing on a phone. So leaving the app
 * for Settings moves nothing. No group label: the rail's rows have none, and
 * the lit Settings row at the foot and the bar already name the place.
 *
 * No "Back to app" row in here: settings replaces the app rail, and that rail
 * draws the one back row above these sections, in the phone sheet as well.
 */
export function SettingsSidebar(): React.ReactElement {
  // `/settings/chats/` is Chats too, as `NavLink end` read it.
  const pathname = useLocation().pathname.replace(/\/+$/, "");
  return (
    // No `<nav>`: the app rail wraps these rows in its one "Main" `<nav>`.
    <SidebarMenu className="gap-px">
      {SETTINGS_ITEMS.map(({ to, label, icon }) => (
        <SidebarMenuItem key={to}>
          <SidebarNavRow
            label={label}
            icon={icon}
            to={to}
            isActive={pathname === to}
            pillId="settings-active-row"
          />
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}
