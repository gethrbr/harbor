/**
 * The account row: you, at the very bottom of the rail, and the menu of
 * what is yours rather than the workspace's.
 *
 * Profile and Coding agents open the Account dialog on their section
 * (`components/account/account-dialog.tsx`); Log out lives here too. The
 * workspace menu keeps only what belongs to the workspace.
 */

import { Cable, ChevronsUpDown, LogOut, User as UserIcon } from "lucide-react";

import {
  useAccountDialog,
  type AccountSection,
} from "@/components/account/account-link";
import { UserAvatar } from "@/components/ui/user-avatar";
import { toastApiError } from "@/lib/api/error-toast";
import { signOutLocally } from "@/lib/local-edition/sign-out";
import type { User } from "@/lib/types/interfaces";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarOptional,
} from "../ui/sidebar";

const ACCOUNT_ITEMS: readonly {
  section: AccountSection;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { section: "profile", label: "Profile", icon: UserIcon },
  { section: "agents", label: "Coding agents", icon: Cable },
];

export function NavUser({ user }: { user: User }): React.ReactElement {
  const logOut = signOutLocally;
  const account = useAccountDialog();
  const sidebar = useSidebarOptional();
  const name = user.name?.trim() || user.email;
  const accountItems = ACCOUNT_ITEMS;

  const openSection = (section: AccountSection) => {
    // On a phone the rail is a sheet over the page; the dialog belongs to the
    // page, so the sheet steps aside as it does for a nav row.
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
    account.open(section);
  };

  return (
    <>
      <SidebarMenu>
        <SidebarMenuItem>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <SidebarMenuButton
                className="text-sidebar-text-not-active"
                data-testid="account-menu"
              >
                <UserAvatar size="xs" user={user} />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <ChevronsUpDown className="ml-auto opacity-50" />
              </SidebarMenuButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-[--radix-dropdown-menu-trigger-width] min-w-56 rounded-lg"
              side="top"
              sideOffset={4}
            >
              <DropdownMenuLabel className="flex items-center gap-2 font-normal">
                <UserAvatar size="sm" user={user} />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-sm font-medium text-text-primary">
                    {name}
                  </span>
                  {name !== user.email && (
                    <span className="truncate text-xs text-text-tertiary">
                      {user.email}
                    </span>
                  )}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {accountItems.map(({ section, label, icon: Icon }) => (
                <DropdownMenuItem
                  className="cursor-pointer gap-2"
                  key={section}
                  onSelect={() => openSection(section)}
                >
                  <Icon className="size-4" />
                  <span>{label}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="cursor-pointer gap-2"
                onSelect={() => {
                  logOut().catch((error: unknown) =>
                    toastApiError("Couldn't log out", error, "sign out"),
                  );
                }}
              >
                <LogOut className="size-4" />
                <span>Log out</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarMenuItem>
      </SidebarMenu>
    </>
  );
}
