import { ChevronDown, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import type { User, Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

/**
 * The rail's top row in the local edition: the one workspace, and Settings.
 */
export function WorkspaceMenu({
  user,
  workspaces,
}: WorkspaceMenuProps): React.JSX.Element {
  const navigate = useNavigate();
  const workspace = useScopedWorkspace(user, workspaces);

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              className="flex items-center p-1"
              data-testid="user-menu"
            >
              <WorkspaceMark workspace={workspace} />
              <ChevronDown className="opacity-50" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-64 rounded-lg ml-0.5"
            align="start"
            side="bottom"
            sideOffset={4}
          >
            <DropdownMenuItem
              className="gap-2 cursor-pointer"
              onClick={() => navigate("/settings")}
            >
              <Settings className="size-4" />
              <span>Settings</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export interface WorkspaceMenuProps {
  readonly user: User;
  readonly workspaces: Workspace[];
}

/**
 * The workspace the app is scoped to.
 *
 * Read from the store `app/layout.tsx`'s loader filled, before the user's
 * `lastWorkspaceId` preference: another tab can move the preference while this
 * one stays pinned (`lib/workspace-pin.ts`), and a header naming one workspace
 * while every query reads another makes a wrong-workspace write feel deliberate.
 */
export function useScopedWorkspaceId(user: User): string | undefined {
  const storeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id);
  return storeWorkspaceId ?? user.preferences?.lastWorkspaceId;
}

function useScopedWorkspace(
  user: User,
  workspaces: Workspace[],
): Workspace | undefined {
  const scopedId = useScopedWorkspaceId(user);
  return workspaces.find((workspace) => workspace.id === scopedId);
}

/** The workspace's tile and name, as the rail's top row draws them. */
export function WorkspaceMark({
  workspace,
}: {
  workspace: Workspace | null | undefined;
}): React.JSX.Element {
  const { t } = useTranslation("workspace");
  return (
    <div className="flex items-center gap-2 min-w-0">
      <div className="flex size-6 items-center justify-center rounded-sm flex-shrink-0">
        {/* The workspace tile is Coral with a white letter, as the marketing
            site draws this app. */}
        <div className="flex items-center justify-center size-5 rounded-sm bg-sun font-semibold text-sun-foreground">
          {workspace?.name?.[0]?.toUpperCase() || "W"}
        </div>
      </div>
      <span className="truncate font-medium text-sidebar-text-not-active">
        {workspace?.name || t("selectWorkspace")}
      </span>
    </div>
  );
}
