/**
 * The sidebar: a project picker on top, then five rows (Roei, 2026-12-11:
 * "coding + memory management", trimmed to the minimum so nothing confuses).
 *
 * - Home, Threads (every agent chat), and To fix with its count.
 * - Memory: what agents know and may not do, and what Harbor did with it.
 * - Projects: where Harbor is on, its Spaces, and who gets what.
 *
 * Memory's and Projects' pages are tabs in the bar (`places.ts`); no page is
 * removed, each keeps its own address.
 * First look shows until it has been seen. Settings is the rail's footer.
 * Project and agent pages stay reachable by address (`/projects/<id>`,
 * `/agents/<id>`). Old addresses light the row they moved to (`places.ts`).
 */
import { useMemo } from "react";

import {
  Brain,
  Check,
  ChevronsUpDown,
  FolderGit2,
  House,
  ListChecks,
  MessagesSquare,
  Sparkles,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router";

import { NavCountBadge } from "@/components/navigation/nav-count-badge";
import { placeAt } from "@/components/navigation/places";
import { SidebarNavRow } from "@/components/navigation/sidebar-nav-row";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenu, SidebarMenuItem } from "@/components/ui/sidebar";
import { thisComputer } from "@/lib/platform-words";

import { useFindings, useKnowledgeItems, useSummary } from "./api";
import { AddProjectIconButton } from "./connect-project";
import { useFirstLookSeen } from "./first-look-seen";
import { reposOf } from "./model";
import { ALL_PROJECTS, KM_NAMES, KM_PATHS } from "./paths";
import {
  PROJECT_PARAM,
  projectIn,
  useKeepProject,
  usePickedProject,
  withProject,
} from "./picked-project";
import { statusOf, useDecisions } from "./session-store";

type RowIcon = React.ComponentType<{ className?: string }>;

/**
 * Which project the pages show: All projects, or one. It sets `?project=` on
 * the page you are on, so you stay where you are.
 */
function ProjectPicker({
  projects,
}: {
  projects: readonly string[];
}): React.ReactElement {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const current = projectIn(search);
  const remember = usePickedProject((s) => s.pick);
  const pick = (id: string | null): void => {
    remember(id);
    const next = new URLSearchParams(search);
    if (id) next.set(PROJECT_PARAM, id);
    else next.delete(PROJECT_PARAM);
    next.delete("item");
    const query = next.toString();
    navigate(query ? `${pathname}?${query}` : pathname);
  };
  return (
    <SidebarMenuItem className="flex items-center gap-0.5">
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`Showing ${current ?? ALL_PROJECTS}. Pick a project`}
          // Borderless, like a nav row: one bordered field (Search) above it
          // is enough, and two stacked boxes read as a form.
          className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-xs text-sidebar-foreground outline-none transition-colors duration-fast ease-apple hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          <span className="min-w-0 flex-1 truncate">
            {current ?? ALL_PROJECTS}
          </span>
          <ChevronsUpDown
            aria-hidden
            className="size-3.5 flex-none text-text-tertiary"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[220px]">
          <DropdownMenuItem onSelect={() => pick(null)}>
            <span className="flex-1">{ALL_PROJECTS}</span>
            {current === null && <Check aria-hidden className="size-3.5" />}
          </DropdownMenuItem>
          {projects.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs font-normal text-text-tertiary">
                Projects on {thisComputer()}
              </DropdownMenuLabel>
              {projects.map((id) => (
                <DropdownMenuItem key={id} onSelect={() => pick(id)}>
                  <span className="min-w-0 flex-1 truncate">{id}</span>
                  {current === id && <Check aria-hidden className="size-3.5" />}
                </DropdownMenuItem>
              ))}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <AddProjectIconButton />
    </SidebarMenuItem>
  );
}

export function KnowledgeManagerNav(): React.ReactElement {
  useKeepProject();
  const location = useLocation();
  const items = useKnowledgeItems();
  const findings = useFindings();
  // Warm summary cache alongside items & findings so /fix, /projects, and /agents render instantly.
  useSummary();
  const done = useDecisions((s) => s.done);
  const list = useMemo(() => items.data ?? [], [items.data]);
  const firstLookSeen = useFirstLookSeen((s) => s.seen);
  const repos = useMemo(() => reposOf(list), [list]);
  const open = (findings.data ?? []).filter(
    (f) => statusOf(f, done) === "open",
  ).length;
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const place = placeAt(path, location.search);
  const at = (to: string): boolean => path === to;

  const row = (
    key: string,
    to: string,
    label: string,
    icon: RowIcon,
    isActive: boolean,
    trailing?: React.ReactNode,
    hint?: string,
  ): React.ReactElement => (
    <SidebarMenuItem key={key}>
      <SidebarNavRow
        label={label}
        icon={icon}
        isActive={isActive}
        to={withProject(to, location.search)}
        trailing={trailing}
        hint={hint}
      />
    </SidebarMenuItem>
  );

  return (
    <SidebarMenu className="mt-3 gap-px">
      <ProjectPicker projects={repos} />
      <SidebarMenuItem aria-hidden className="h-2" />
      {(!firstLookSeen || at(KM_PATHS.firstOpen)) &&
        row(
          "first-look",
          KM_PATHS.firstOpen,
          KM_NAMES.firstOpen,
          Sparkles,
          at(KM_PATHS.firstOpen),
        )}
      {/* What Harbor did for you: the proof page (`harbor home`). */}
      {row("home", "/home", "Home", House, at("/home"))}
      {/* Every agent chat here and what Harbor did in it (HARBOR_CODE_PLAN.md). */}
      {row(
        "threads",
        KM_PATHS.threads,
        KM_NAMES.threads,
        MessagesSquare,
        at(KM_PATHS.threads),
      )}
      {row(
        "fix",
        KM_PATHS.overview,
        KM_NAMES.overview,
        ListChecks,
        place?.place.id === "overview",
        // A standing count, not a notification: 22 items to fix can sit for
        // days, and a red pill that never clears teaches the eye to skip red.
        // The bare number, as Linear counts its views (design review 2026-12-12;
        // it was solid red from 2026-12-09).
        <NavCountBadge count={open} tone="quiet" label="need you" />,
      )}
      {/* Obsidian-style Memory vault, Graph, and Blocked commands (`places.ts`). */}
      {row(
        "memory",
        KM_PATHS.knowledge,
        "Memory",
        Brain,
        place?.place.id === "memory",
        undefined,
        "Your agents' memory vault: learnings, rules files, notes, skills, graph and blocked commands.",
      )}
      {row(
        "projects",
        "/projects",
        "Projects",
        FolderGit2,
        place?.place.id === "projects",
        undefined,
        "Each project Harbor is on, its Spaces, and which agent gets what.",
      )}
    </SidebarMenu>
  );
}
