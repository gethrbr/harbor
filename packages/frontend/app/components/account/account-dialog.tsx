/**
 * Account: Profile and Coding agents in one dialog, opened
 * from the account row at the bottom of the rail (`nav-user.tsx`) on top of
 * whatever page you are on.
 *
 * The open section is the URL (`?account=`, see `account-link.ts`), so a
 * reload keeps it and Back closes it. The sections render without page
 * chrome: a page title would rename the page underneath the dialog.
 *
 * Each section is its own lazy chunk and loads on first open, because
 * Profile pulls in account flows that no other page in the shell needs.
 */
import { lazy, Suspense, useRef, useState } from "react";

import { Cable, User as UserIcon } from "lucide-react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { SettingsSkeleton } from "@/routes/app/settings/_components/settings-primitives";

import {
  ACCOUNT_SECTIONS,
  useAccountDialog,
  type AccountSection,
} from "./account-link";

const ProfileSettings = lazy(() =>
  import("./profile-settings").then((m) => ({ default: m.ProfileSettings })),
);
// On a local install `harbor local` already connected every agent, so the
// section shows their status and the commands, with no token cards.
const LocalAgentsSettings = lazy(() =>
  import("./local-agents-settings").then((m) => ({
    default: m.LocalAgentsSettings,
  })),
);

interface SectionCopy {
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  Body: React.ComponentType;
}

const SECTIONS: Record<AccountSection, SectionCopy> = {
  profile: {
    label: "Profile",
    description: "Manage your account info.",
    icon: UserIcon,
    Body: ProfileSettings,
  },
  agents: {
    label: "Coding agents",
    description:
      "The agents on this machine, and whether Harbor is set up in each: its hooks and tools are in the agent's config.",
    icon: Cable,
    Body: LocalAgentsSettings,
  },
};

const shownSections = (): readonly AccountSection[] => ACCOUNT_SECTIONS;

export function AccountDialog(): React.ReactElement {
  const { section, switchTo, close } = useAccountDialog();
  // The section a closing dialog keeps drawing: the param is gone the moment
  // close is pressed, and the exit animation still has a frame to fill.
  const [shown, setShown] = useState<AccountSection>(section ?? "profile");
  if (section && section !== shown) setShown(section);
  const { label, description, Body } = SECTIONS[section ?? shown];
  const content = useRef<HTMLDivElement>(null);

  return (
    <Dialog
      open={section !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="flex h-[min(760px,88vh)] max-h-[88vh] max-w-4xl flex-col gap-0 overflow-hidden p-0 outline-none sm:flex-row"
        // Radix focuses the first control, the section you are already on,
        // and Chrome rings it as if you had tabbed there. The dialog takes
        // focus instead: Tab still reaches the nav first, and nothing is lit
        // that you did not ask for.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus();
        }}
        ref={content}
      >
        <nav
          aria-label="Account"
          className="flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-sidebar p-2 sm:w-[180px] sm:flex-col sm:overflow-visible sm:border-b-0 sm:border-r sm:p-3"
        >
          <div className="hidden px-2 py-1 text-xs font-medium text-sidebar-text-not-active sm:block">
            Account
          </div>
          {shownSections().map((id) => {
            const { label: itemLabel, icon: Icon } = SECTIONS[id];
            const current = id === (section ?? shown);
            return (
              <button
                aria-current={current ? "page" : undefined}
                className={cn(
                  "flex shrink-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors duration-fast ease-apple",
                  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60",
                  current
                    ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                    : "text-text-secondary hover:bg-sidebar-accent/60",
                )}
                key={id}
                onClick={() => switchTo(id)}
                type="button"
              >
                <Icon className="size-3.5" />
                <span className="truncate">{itemLabel}</span>
              </button>
            );
          })}
        </nav>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 pb-8 pt-5 sm:px-8">
          {/* `pr-8` keeps the title clear of the dialog's own close X. */}
          <div className="mb-6 flex flex-col gap-1 pr-8">
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription className="text-text-secondary">
              {description}
            </DialogDescription>
          </div>
          <Suspense
            fallback={
              <SettingsSkeleton sections={[{ titled: true, rows: 3 }]} />
            }
          >
            <Body />
          </Suspense>
        </div>
      </DialogContent>
    </Dialog>
  );
}
