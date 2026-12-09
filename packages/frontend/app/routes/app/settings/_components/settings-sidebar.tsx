import { Cable } from "lucide-react";
import { NavLink } from "react-router";

import { useSidebarOptional } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

/**
 * The settings sections, drawn inside the app's own sidebar while you are under
 * /settings (`app-sidebar.tsx`). That sidebar is the only place it renders, on
 * a phone too, so it has no panel of its own: no fill, width or corner.
 */
export function SettingsSidebar(): React.ReactElement {
  // One person on one machine: no account menu, so Coding agents is a row here.
  const sectionTitle = "Settings";
  // General and How Harbor learns are hidden on the local edition: one person
  // on one Mac has nothing to set there (RELEASE_SCOPE_PLAN). Their addresses
  // open Coding agents (`moved.tsx`). Spaces is not here: it is a row of the
  // app's own sidebar, so binding repos is in plain sight (decided 2026-12-08),
  // and its old address opens that page.
  const workspaceItems: NavItem[] = [
    { to: "/settings/agents", label: "Coding agents", icon: Cable },
  ];

  // No "Back to app" row in here: settings replaces the app rail
  // (`app-sidebar.tsx`), and that rail draws the one back row above these
  // sections, in the phone sheet as well.

  return (
    // A div: the app rail wraps these rows in its one "Main" `<nav>`.
    <div className="flex flex-col gap-6">
      <Section title={sectionTitle} items={workspaceItems} />
    </div>
  );
}

function Section({ title, items }: { title: string; items: NavItem[] }) {
  // On a phone these rows sit in the app sidebar's sheet over the page they
  // open, so a tap closes the sheet the way `SidebarNavRow` does.
  const sidebar = useSidebarOptional();
  const closeSheet = (): void => {
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="text-xs font-medium text-sidebar-text-not-active px-2 py-1 truncate">
        {title}
      </div>
      {items.map(({ to, label, icon: Icon }) => (
        <NavLink
          key={to}
          to={to}
          end
          onClick={closeSheet}
          className={({ isActive }) =>
            cn(
              "flex items-center gap-2 px-2 py-1.5 rounded-lg text-sm transition-colors",
              isActive
                ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
                : "text-text-secondary hover:bg-sidebar-accent/60",
            )
          }
        >
          <Icon className="size-3.5" />
          <span className="truncate font-normal">{label}</span>
        </NavLink>
      ))}
    </div>
  );
}
