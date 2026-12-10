/**
 * The sidebar: a project picker on top, then one row per thing you manage,
 * named as the `harbor` CLI names its commands' subjects.
 *
 * - To fix: what needs a decision, with the amber count of what is open.
 * - What agents know: Rules, Notes, Skills and Tools, each its own page.
 * - What agents may not do: Blocked commands. Then Spaces: which repos
 *   share which learnings.
 * - Views and records: Who gets what, Graph, Changes and Handoffs.
 *
 * A thin gap parts the three groups; no headings and no nesting, so every
 * row is one click and no page has a second row of tabs saying the same.
 * First look shows until it has been seen. Settings is the rail's footer.
 * Project and agent pages stay reachable by address (`/projects/<id>`,
 * `/agents/<id>`). Old addresses light the row they moved to (`places.ts`).
 */
import { useMemo } from "react";

import {
  ArrowRightLeft,
  Boxes,
  Check,
  ChevronsUpDown,
  FolderGit2,
  History,
  House,
  Lightbulb,
  ListChecks,
  MessagesSquare,
  NotebookPen,
  ScrollText,
  ShieldCheck,
  Share2,
  Table2,
  Sparkles,
  Wrench,
  Zap,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router";

import { NavCountBadge } from "@/components/navigation/nav-count-badge";
import {
  KNOWLEDGE_HINTS,
  placeAt,
  SPACES_LINE,
  type PlaceTabId,
} from "@/components/navigation/places";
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
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import { thisComputer } from "@/lib/platform-words";

import { useFindings, useKnowledgeItems } from "./api";
import { AddProjectIconButton } from "./connect-project";
import { useFirstLookSeen } from "./first-look-seen";
import { inPlace, mergeRules, tabKind } from "./manager";
import { reposOf } from "./model";
import {
  ALL_PROJECTS,
  KM_NAMES,
  KM_PATHS,
  kmCount,
  knowledgePath,
} from "./paths";
import {
  PROJECT_PARAM,
  projectIn,
  useKeepProject,
  usePickedProject,
  withProject,
} from "./picked-project";
import { statusOf, useDecisions } from "./session-store";

type RowIcon = React.ComponentType<{ className?: string }>;

/** The thin gap between the sidebar's groups. */
function Gap(): React.ReactElement {
  return <SidebarMenuItem aria-hidden className="h-3" />;
}

/** A row's count, with what it counts on hover and for screen readers. */
function Count({
  n,
  page,
}: {
  n: number;
  page: "learnings" | "instructions" | "memory";
}): React.ReactElement {
  const words = kmCount(n, page);
  return (
    <span
      title={words}
      aria-label={words}
      className="ml-auto text-xs tabular-nums text-text-tertiary"
    >
      {n.toLocaleString("en-US")}
    </span>
  );
}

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
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[7px] border border-[hsl(var(--edge))] px-2 text-left text-[13px] text-sidebar-foreground outline-none transition-colors duration-fast ease-apple hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring"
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
  const project = projectIn(location.search);
  const items = useKnowledgeItems();
  const findings = useFindings();
  const done = useDecisions((s) => s.done);
  const list = useMemo(() => items.data ?? [], [items.data]);
  const firstLookSeen = useFirstLookSeen((s) => s.seen);
  const spaceCount = useKnowledgeTree().data?.spaces.length;
  const repos = useMemo(() => reposOf(list), [list]);
  // The same rules the Rules and Notes tabs count (`mergeRules`), in the
  // picked project when there is one, as the tabs show them.
  const { merged, places } = useMemo(() => {
    const { rules, places: where } = mergeRules(list);
    return {
      merged: project ? rules.filter((r) => inPlace(r, project)) : rules,
      places: where,
    };
  }, [list, project]);
  const byKind = useMemo(() => {
    let learnings = 0;
    let rules = 0;
    let notes = 0;
    for (const rule of merged) {
      const kind = tabKind(rule, places);
      if (kind === "harbor") learnings += 1;
      else if (kind === "files") rules += 1;
      else if (kind === "notes") notes += 1;
    }
    return { learnings, rules, notes };
  }, [merged, places]);
  const open = (findings.data ?? []).filter(
    (f) => statusOf(f, done) === "open",
  ).length;
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const place = placeAt(path, location.search);
  const tabOn = (id: PlaceTabId): boolean =>
    place?.place.id === "knowledge" && place.tab.id === id;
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
        // A notification count: solid red with white digits (decided 2026-12-09).
        <NavCountBadge count={open} tone="alert" label="need you" />,
      )}
      <Gap />
      {/* One row per source (decided 2026-12-08), each named for where its
          rows come from, with a hover line on what it holds. */}
      {row(
        "learnings",
        knowledgePath("learnings"),
        KM_NAMES.learnings,
        Lightbulb,
        tabOn("learnings"),
        items.data ? (
          <Count n={byKind.learnings} page="learnings" />
        ) : undefined,
        KNOWLEDGE_HINTS.learnings,
      )}
      {row(
        "rules",
        KM_PATHS.knowledge,
        KM_NAMES.instructions,
        ScrollText,
        tabOn("rules"),
        items.data ? <Count n={byKind.rules} page="instructions" /> : undefined,
        KNOWLEDGE_HINTS.rules,
      )}
      {row(
        "notes",
        knowledgePath("notes"),
        KM_NAMES.memory,
        NotebookPen,
        tabOn("notes"),
        items.data ? <Count n={byKind.notes} page="memory" /> : undefined,
        KNOWLEDGE_HINTS.notes,
      )}
      {/* No count on Skills: the page lists each skill per agent, and two
          numbers for one row would disagree. */}
      {row(
        "skills",
        knowledgePath("skills"),
        KM_NAMES.skills,
        Zap,
        tabOn("skills"),
      )}
      {row("tools", KM_PATHS.tools, KM_NAMES.tools, Wrench, tabOn("tools"))}
      {row(
        "blocked",
        KM_PATHS.blocked,
        KM_NAMES.blocked,
        ShieldCheck,
        at(KM_PATHS.blocked),
      )}
      {/* Which repos share which learnings, always shown, also with one
          Space: binding repos is in plain sight (decided 2026-12-08). */}
      {row(
        "spaces",
        KM_PATHS.spaces,
        KM_NAMES.spaces,
        Boxes,
        at(KM_PATHS.spaces),
        spaceCount !== undefined ? (
          <span
            title={`${spaceCount} ${spaceCount === 1 ? "Space" : "Spaces"}`}
            className="ml-auto text-xs tabular-nums text-text-tertiary"
          >
            {spaceCount.toLocaleString("en-US")}
          </span>
        ) : undefined,
        SPACES_LINE,
      )}
      <Gap />
      {/* Where Harbor is on: each project, connected or found (`harbor
          projects`, `harbor bind`). */}
      {row("projects", "/projects", "Projects", FolderGit2, at("/projects"))}
      {row(
        "coverage",
        KM_PATHS.coverage,
        KM_NAMES.coverage,
        Table2,
        at(KM_PATHS.coverage),
      )}
      {/* Everything drawn. Its own row, so the Graph is found without
          knowing the List | Graph switch on Rules and Notes. */}
      {row(
        "graph",
        `${KM_PATHS.knowledge}?view=graph`,
        KM_NAMES.graph,
        Share2,
        tabOn("graph"),
      )}
      {row(
        "changes",
        KM_PATHS.history,
        KM_NAMES.history,
        History,
        at(KM_PATHS.history),
      )}
      {row(
        "handoffs",
        KM_PATHS.handoffs,
        KM_NAMES.handoffs,
        ArrowRightLeft,
        at(KM_PATHS.handoffs),
      )}
    </SidebarMenu>
  );
}
