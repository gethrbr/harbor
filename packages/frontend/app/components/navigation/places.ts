/**
 * The sidebar's places that hold more than one page. Each page stays its own
 * route (old links keep working); the place shows them as tabs in the toolbar
 * and lights its one sidebar row for all of them (decided 2026-12-06: the
 * sidebar was too full, but nothing is removed or hidden under "More").
 *
 * A pure table over pathnames: no React, no router.
 */
import {
  KM_NAMES,
  KM_PATHS,
  knowledgePath,
  knowledgeTypeOf,
} from "@/components/km/paths";
import {
  CONTEXT_REVIEW_PATH,
  HOW_TOS_PATH,
  LIBRARY_PATH,
} from "@/lib/constants/routes";

/**
 * The sidebar's places past Home and Threads (Roei, 2026-12-11: "coding +
 * memory management", trimmed so nothing confuses): To fix, Memory and
 * Projects. Every page is still its own route, now a tab of one of these.
 */
export type PlaceId = "overview" | "memory" | "projects";

export type PlaceTabId =
  | "overview"
  | "learnings"
  | "rules"
  | "notes"
  | "skills"
  | "tools"
  | "graph"
  | "blocked"
  | "spaces"
  | "coverage"
  | "changes"
  | "handoffs"
  | "projects";

export interface PlaceTab {
  readonly id: PlaceTabId;
  readonly label: string;
  /**
   * Where the tab goes: the page's existing route. It may carry a query
   * (`/knowledge?type=notes`); the tab then owns that path only with those
   * values, and a tab with more of them wins over one with fewer.
   */
  readonly to: string;
  /** Other paths this tab owns, with everything below them. */
  readonly alsoUnder?: readonly string[];
  /**
   * Only the exact path, not the pages below it. `/knowledge` is All, while
   * `/knowledge/how-tos/:id` is a page of Harbor rules.
   */
  readonly exact?: boolean;
  /** The one line under the place's name while this tab is open. */
  readonly line?: string;
}

export interface Place {
  readonly id: PlaceId;
  /** The sidebar row's name, and the toolbar's name for the place. */
  readonly label: string;
  readonly tabs: readonly PlaceTab[];
}

/**
 * What each Knowledge page holds, in one line: the toolbar's line under the
 * name, and the sidebar row's hover. Each names where its rows come from, so
 * the three are told apart (decided 2026-12-08).
 */
export const KNOWLEDGE_HINTS = {
  learnings:
    "What Harbor learned from your sessions. Every agent gets it, with no file to edit.",
  rules:
    "Rules written in your files: CLAUDE.md, AGENTS.md, GEMINI.md, Cursor rules and Copilot instructions.",
  notes: "Notes your agents saved on their own while they worked.",
} as const;

/** What a Space is, in one line: the Spaces page's line and its sidebar row's hover. */
export const SPACES_LINE =
  "A Space keeps one project's learnings apart from another's. Each repo you bind gets its Space's learnings.";

export const PLACES: readonly Place[] = [
  {
    // To fix: one tab, so the bar says its name once (fresh-eyes F3). The id
    // stays "overview", the page's old name, so its links keep lighting it.
    id: "overview",
    label: "To fix",
    tabs: [
      {
        id: "overview",
        label: "To fix",
        to: KM_PATHS.overview,
        line: "What needs a decision. Each has one fix, and every fix can be undone.",
      },
    ],
  },
  {
    // Everything agents know and may not do, and what Harbor did with it:
    // one sidebar row, a tab per page. The tabs are drawn in this order.
    id: "memory",
    label: "Memory",
    tabs: [
      {
        // Harbor's rules page, a how-to's page and Review (what Harbor
        // learned, waiting for you) belong with what Harbor learned.
        id: "learnings",
        label: KM_NAMES.learnings,
        to: knowledgePath("learnings"),
        exact: true,
        line: KNOWLEDGE_HINTS.learnings,
        alsoUnder: [LIBRARY_PATH, HOW_TOS_PATH, CONTEXT_REVIEW_PATH],
      },
      {
        id: "rules",
        label: KM_NAMES.instructions,
        to: KM_PATHS.knowledge,
        exact: true,
        line: KNOWLEDGE_HINTS.rules,
      },
      {
        id: "notes",
        label: KM_NAMES.memory,
        to: knowledgePath("notes"),
        exact: true,
        line: KNOWLEDGE_HINTS.notes,
      },
      {
        id: "skills",
        label: "Skills",
        to: knowledgePath("skills"),
        exact: true,
        line: "Extra abilities an agent can load, like a how-to it reads when needed.",
        alsoUnder: [KM_PATHS.skills],
      },
      {
        id: "tools",
        label: "Tools",
        to: KM_PATHS.tools,
        exact: true,
        line: "What each agent loads before every message.",
      },
      {
        id: "blocked",
        label: "Blocked commands",
        to: KM_PATHS.blocked,
        line: "Commands your agents are stopped from running, or must ask you about first.",
      },
      {
        id: "handoffs",
        label: "Handoffs",
        to: KM_PATHS.handoffs,
        line: "Where you left off, saved by your agent, so you can pick it up in any agent.",
      },
      {
        id: "changes",
        label: "Changes",
        to: KM_PATHS.history,
        line: "Every change Harbor made to your rules, memories and skills, newest first. Undo puts any of them back.",
      },
      {
        // Everything drawn. `/knowledge?view=graph&type=notes` is the Graph
        // and not Notes: a `view` wins a tie (`bySpecificity`).
        id: "graph",
        label: "Graph",
        to: `${KM_PATHS.knowledge}?view=graph`,
        exact: true,
        line: "Everything your agents know, drawn: what is shared, read twice, or disagrees.",
      },
    ],
  },
  {
    // Where Harbor is on, and which repos share what.
    id: "projects",
    label: "Projects",
    tabs: [
      {
        // Not "Projects": the bar already names the place, and "Projects
        // Projects" read as a stutter. Memory's tabs avoid it the same way.
        id: "projects",
        label: "Overview",
        to: "/projects",
        line: "Each project Harbor is on, connected or found on this computer.",
      },
      {
        id: "spaces",
        label: KM_NAMES.spaces,
        to: KM_PATHS.spaces,
        line: SPACES_LINE,
      },
      {
        id: "coverage",
        label: "Who gets what",
        to: KM_PATHS.coverage,
        line: "Every rules file and skill against every agent: who reads it, and who misses it.",
      },
    ],
  },
];

function isAtOrUnder(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** Strips a trailing slash, so `/overview/` is `/overview`. */
function normalize(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

/** A tab's address split into its path and its query. */
function split(to: string): { path: string; params: URLSearchParams } {
  const at = to.indexOf("?");
  return at < 0
    ? { path: to, params: new URLSearchParams() }
    : { path: to.slice(0, at), params: new URLSearchParams(to.slice(at + 1)) };
}

/** Every value `wanted` names is in `params` too. */
function hasAll(params: URLSearchParams, wanted: URLSearchParams): boolean {
  return [...wanted].every(([key, value]) => params.get(key) === value);
}

function tabOwns(
  tab: PlaceTab,
  pathname: string,
  params: URLSearchParams,
): boolean {
  const to = split(tab.to);
  const onPath = tab.exact
    ? pathname === to.path
    : isAtOrUnder(pathname, to.path);
  if (onPath && hasAll(params, to.params)) return true;
  return (tab.alsoUnder ?? []).some((path) => isAtOrUnder(pathname, path));
}

/** How specific a tab's address is: each query value counts, and a `view` a little more. */
function specificity(tab: PlaceTab): number {
  const { params } = split(tab.to);
  return [...params].length + (params.has("view") ? 0.5 : 0);
}

/**
 * The most specific tab first: `/knowledge?type=notes` is Notes, not All,
 * and `/knowledge?view=graph&type=notes` is the Graph.
 */
function bySpecificity(tabs: readonly PlaceTab[]): PlaceTab[] {
  return [...tabs].sort((a, b) => specificity(b) - specificity(a));
}

export interface PlaceAt {
  place: Place;
  tab: PlaceTab;
}

/** The place and tab a location belongs to, or null for a page on its own. */
export function placeAt(pathname: string, search = ""): PlaceAt | null {
  const path = normalize(pathname);
  const params = new URLSearchParams(search);
  // An old `?type=` word (`harbor`, `rules`) lights the tab it opens.
  const raw = params.get("type");
  const type = knowledgeTypeOf(raw);
  if (type !== null && type !== raw) params.set("type", type);
  for (const place of PLACES) {
    const tab = bySpecificity(place.tabs).find((candidate) =>
      tabOwns(candidate, path, params),
    );
    if (tab) return { place, tab };
  }
  return null;
}

/** Whether a pathname is one of a place's pages, so its sidebar row lights. */
export function isInPlace(pathname: string, id: PlaceId): boolean {
  return placeAt(pathname)?.place.id === id;
}
