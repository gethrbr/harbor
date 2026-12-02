import { useState, useRef, useEffect } from "react";

import { ArrowLeft, Settings } from "lucide-react";
import { useLocation } from "react-router";

import { APP_HOME_PATH } from "@/lib/constants/routes";
import { SettingsSidebar } from "@/routes/app/settings/_components/settings-sidebar";

import { NavGettingStarted } from "./nav-getting-started";
import { NavMain } from "./nav-main";
import { SidebarNavRow } from "./sidebar-nav-row";
import type { User, Workspace } from "../../lib/types/interfaces";
import { cn } from "../../lib/utils";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
  SidebarRail,
  SidebarTrigger,
} from "../ui/sidebar";

/**
 * The local edition's rail: one person and one workspace on one machine, so no
 * workspace menu and no account menu. The rail names Harbor at the top and ends
 * with Settings.
 */
function LocalRailTitle(): React.ReactElement {
  return (
    <div className="flex h-8 items-center gap-2 px-2 text-sm font-medium text-text-primary">
      <img src="/icon.svg" alt="" className="size-5" />
      Harbor
    </div>
  );
}

function LocalSettingsRow({ active }: { active: boolean }): React.ReactElement {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarNavRow
          label="Settings"
          icon={Settings}
          isActive={active}
          to="/settings"
        />
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

// The layout passes the person and workspaces; the local rail shows neither.
export function AppSidebar(_props: { user: User; workspaces: Workspace[] }) {
  const [isScrolled, setIsScrolled] = useState(false);
  const scrollableRef = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const inSettings = location.pathname.startsWith("/settings");
  // Where "Back to app" returns: the last page outside /settings. The sidebar
  // outlives every route change, so a ref is enough.
  const lastAppPath = useRef(APP_HOME_PATH);
  useEffect(() => {
    if (!inSettings) {
      lastAppPath.current = `${location.pathname}${location.search}`;
    }
  }, [inSettings, location.pathname, location.search]);

  useEffect(() => {
    const scrollableElement = scrollableRef.current;
    if (!scrollableElement) return;

    const handleScroll = () => {
      setIsScrolled(scrollableElement.scrollTop > 0);
    };

    scrollableElement.addEventListener("scroll", handleScroll);
    return () => scrollableElement.removeEventListener("scroll", handleScroll);
  }, []);

  return (
    // `variant="inset"`: the rail sits on the window background and the content is a rounded card
    // floating beside it in an even 8px gutter. The rail's own `p-2` (see
    // `ui/sidebar.tsx`) is the left half of that gutter, which is why the card
    // takes `ml-0` - two 8px margins meeting would read as 16px on that seam
    // alone.
    <Sidebar
      data-testid="sidebar"
      className="flex h-full flex-col"
      variant="inset"
    >
      {/* The header is the workspace switcher only. Both nav groups live in
          `SidebarContent`, so the rail is one list and the scroll edge fires
          when it outgrows the window. */}
      <SidebarHeader
        className={cn(
          "border-b border-transparent p-2 transition-colors duration-base ease-apple",
          // The rail's own scroll edge - the same rule as the shell's toolbar
          // (`.material-bar` in app.css): a hairline is separation from content
          // that is actually passing under it, so it arrives on scroll rather
          // than sitting there permanently dividing the switcher from a gap.
          isScrolled && "border-border",
        )}
      >
        {/* The rail's own toggle sits beside the switcher. The page's bar keeps
            a copy only while the rail is out of view, since a collapsed rail
            cannot reopen itself. */}
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <LocalRailTitle />
          </div>
          <SidebarTrigger className="shrink-0" />
        </div>
      </SidebarHeader>
      {/* The 8px gutter is the only one the rows get: under `variant="inset"`
          the rail already sits inside the wrapper's own `p-2`. Header, content
          and footer carry the same 8px so rows do not step in and out. */}
      <SidebarContent
        ref={scrollableRef}
        // `gap-0` and no `pt`: the groups carry their own `mt-4`, and stacking
        // the container's gap on top of it makes the seam between the two
        // navigations wider than the switcher's clearance above them.
        className="flex-1 gap-0 overflow-y-auto px-2 pb-2"
      >
        {/* The rows are a `<nav>` landmark. Flex, like the `SidebarContent`
            around it, so the groups' `mt-4` still adds up. The switcher above
            and the account row below are actions, so they stay outside. */}
        <nav aria-label="Main" className="flex flex-col">
          {/* Settings replaces the app rows: under /settings the rail carries
              one way back and the settings sections. */}
          {inSettings ? (
            <>
              <SidebarMenu className="mt-4">
                <SidebarMenuItem>
                  <SidebarNavRow
                    label="Back to app"
                    icon={ArrowLeft}
                    isActive={false}
                    to={lastAppPath.current}
                  />
                </SidebarMenuItem>
              </SidebarMenu>
              <div className="mt-4">
                <SettingsSidebar />
              </div>
            </>
          ) : (
            <>
              <NavMain />
            </>
          )}
        </nav>
      </SidebarContent>
      {/* Pinned between the scrolling nav and the footer, and `null` for
          everyone it does not concern (someone without manage rights, finished workspaces,
          anyone who pressed Hide). See its own header for why it is not inside
          `SidebarContent`. */}
      <NavGettingStarted />
      {/* The rail ends with the account menu (`nav-user.tsx`). The top border
          marks it as a footer rather than a drifted nav row. No Settings row
          here: Settings opens from the workspace menu. */}
      <SidebarFooter className="border-t border-sidebar-border p-2">
        <LocalSettingsRow active={inSettings} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
