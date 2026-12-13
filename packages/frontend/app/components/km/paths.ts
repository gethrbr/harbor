import { rulePath } from "@/lib/constants/routes";

/**
 * The knowledge manager's addresses, one top-level word each
 * (KNOWLEDGE_UX_REDESIGN_PLAN, R1): Knowledge, To fix, Blocked commands,
 * Changes and Handoffs. The old addresses (`/overview`, `/instructions`,
 * `/memory`, `/graph`, `/history`, `/guardrails`) open their new page with
 * the query kept (`moved.tsx`).
 */
export const KM_PATHS = {
  /** To fix: what needs a decision, then what each agent reads where. */
  overview: "/fix",
  firstOpen: "/first-open",
  /** Every "Needs you" link opens To fix. */
  needs: "/fix",
  /**
   * Everything agents know, one list with a tab per kind: Rules (the
   * default), Notes, Skills; `?view=graph` draws it.
   */
  knowledge: "/knowledge",
  /** Old address of Rules: the rules files and Harbor's own rules. */
  instructions: "/instructions",
  /** Old address of Notes: what agents wrote on their own. */
  memory: "/memory",
  /** Old address of Skills' own page; it opens Knowledge's Skills tab. */
  skills: "/skills",
  /** What each agent loads before every message: its tool lists and files. */
  tools: "/tools",
  /** Who gets what: rules files and skills against the agents. */
  coverage: "/coverage",
  /** Old address of Tools. */
  cost: "/tools",
  /** Old address of the Graph: Knowledge's Graph view. */
  graph: "/graph",
  /** Old address of the memory graph; it opens the Graph view. */
  map: "/map",
  /** Every change Harbor made, with Undo. */
  history: "/changes",
  /** Commands an agent is stopped from running, or must ask first. */
  blocked: "/blocked",
  /** Spaces and the repos bound to each (`harbor spaces`, `harbor bind`). */
  spaces: "/spaces",
  handoffs: "/handoffs",
  /** Every agent chat on this computer and what Harbor did in it. */
  threads: "/threads",
} as const;

/** Old addresses that open a renamed page, query kept (`moved.tsx`). */
export const OLD_PATHS = {
  overview: "/overview",
  history: "/history",
  guardrails: "/guardrails",
} as const;

/** Overview, with Needs you opened on one decision. */
export function needsPath(findingId: string): string {
  return `${KM_PATHS.needs}?finding=${encodeURIComponent(findingId)}`;
}

/**
 * The group for what applies in every project: global rules files, personal
 * skills, workspace-wide Harbor rules. Never "Everywhere", which reads as
 * "every agent" (first-time audit, 2026-12-07).
 */
export const ALL_PROJECTS = "All projects";

/**
 * A file every project reads, by its path from the home folder, as in
 * "~/.codex/AGENTS.md": short enough for a chip, and the place the person
 * would look.
 */
export function homePath(path: string): string {
  const home = /^\/(?:Users|home)\/[^/]+\//.exec(path);
  return home ? `~/${path.slice(home[0].length)}` : path;
}

/**
 * Which file one copy of a rule is in, short enough for a line under it, so
 * two copies of one rule tell apart: a file in an agent's own folder by its
 * path from home ("~/.config/opencode/AGENTS.md"), a repo file by its name
 * ("style.mdc").
 */
export function fileWhere(path: string): string {
  const fromHome = homePath(path);
  if (fromHome.startsWith("~/.")) return fromHome;
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * The one name for a file every project reads, where there is room:
 * "All projects (~/.claude/CLAUDE.md)". Tight spots say just "All projects".
 * Never "your main CLAUDE.md", "main files" or "Everywhere" (first-time
 * audit, 2026-12-07).
 */
export function allProjectsName(path: string): string {
  return `${ALL_PROJECTS} (${homePath(path)})`;
}

/** The knowledge screen's own title; the sidebar calls it "Knowledge". */
export const KNOWLEDGE_TITLE = "What your agents know";

/** Each screen's name, in the words the sidebar, the toolbar and search use. */
export {
  KM_NAMES,
  KM_ONE,
  kmCount,
  kmMany,
  upperFirst,
} from "@/lib/constants/km-names";

/**
 * Knowledge's type tabs, as the URL names them (`/knowledge?type=notes`), one
 * per source (decided 2026-12-08): Learnings the rules Harbor keeps from your
 * sessions and gives every agent (in no file), Instructions ("Rules files")
 * the rules files agents read (CLAUDE.md, AGENTS.md, Cursor rules, Copilot
 * instructions, GEMINI.md), Notes ("Agent memory") what an agent saved on its
 * own, Skills the skills on this Mac.
 */
export const KNOWLEDGE_TYPES = [
  "instructions",
  "notes",
  "skills",
  "learnings",
] as const;
export type KnowledgeType = (typeof KNOWLEDGE_TYPES)[number];

/**
 * Older `?type=` words that still open their tab: `harbor` was Learnings'
 * first name, `rules` the files' tab.
 */
const TYPE_ALIASES: Readonly<Record<string, KnowledgeType>> = {
  harbor: "learnings",
  rules: "instructions",
};

/** The tab a `?type=` value names, old words included, or null. */
export function knowledgeTypeOf(raw: string | null): KnowledgeType | null {
  if (raw === null) return null;
  return KNOWLEDGE_TYPES.find((t) => t === raw) ?? TYPE_ALIASES[raw] ?? null;
}

/** One type's tab: Rules is Knowledge's default, so it needs no `?type=`. */
export function knowledgePath(type: KnowledgeType | null): string {
  return type && type !== "instructions"
    ? `${KM_PATHS.knowledge}?type=${type}`
    : KM_PATHS.knowledge;
}

/**
 * Knowledge's Graph view with an old Graph link's filters kept:
 * `/graph?type=notes` is `/knowledge?view=graph&type=notes`. An open rule
 * closes; the type stays, so the graph shows what the old view showed.
 */
export function graphPath(
  params: URLSearchParams,
  type: KnowledgeType | null,
): string {
  const next = new URLSearchParams(params);
  next.delete("view");
  next.delete("item");
  if (type && type !== "skills") next.set("type", type);
  else next.delete("type");
  const query = next.toString();
  return `${KM_PATHS.knowledge}?view=graph${query ? `&${query}` : ""}`;
}

/**
 * Where an old module address goes now (`/instructions`, `/memory`), with
 * its query kept: Knowledge on the tab of its `?type=`, Rules files by
 * default. An `?item=` opens on the tab the caller knows it is on (a note on
 * Agent memory, a learning on Learnings), and an old Graph view opens the
 * Graph view.
 */
export function moduleRedirect(
  search: string,
  itemType: KnowledgeType | null = null,
): string {
  const params = new URLSearchParams(search);
  const raw = params.get("type");
  const type = knowledgeTypeOf(raw) ?? itemType;
  if (params.get("view") === "graph" && type !== "skills") {
    return graphPath(params, type);
  }
  params.delete("type");
  params.delete("view");
  if (type && type !== "instructions") params.set("type", type);
  const query = params.toString();
  return query ? `${KM_PATHS.knowledge}?${query}` : KM_PATHS.knowledge;
}

/**
 * A Harbor rule's own page in Harbor's rules (`/library?edit=<id>`), where it
 * is edited, re-scoped and retired. Null for an item that is not a Harbor
 * rule: those live in files, which only the Harbor app opens.
 */
export function harborRulePath(sourcePath: string): string | null {
  if (!sourcePath.startsWith(HARBOR_PREFIX)) return null;
  const id = sourcePath.slice(HARBOR_PREFIX.length);
  return id ? rulePath(id) : null;
}

/** How a Harbor rule names itself in a snapshot: `harbor:<rule id>`. */
const HARBOR_PREFIX = "harbor:";

/** Knowledge narrowed to the rules one agent misses in one place (`everywhere` or a project). */
export function missingPath(agent: string, place: string): string {
  const params = new URLSearchParams({ missing: agent, repo: place });
  return `${KM_PATHS.knowledge}?${params.toString()}`;
}

/** One type's list narrowed to one place, at its module's address. */
export function placePath(place: string, type: KnowledgeType | null): string {
  const params = new URLSearchParams();
  if (type && type !== "instructions") params.set("type", type);
  params.set("repo", place);
  return `${KM_PATHS.knowledge}?${params.toString()}`;
}

/** The Skills list narrowed to an agent, a project, or the unused ones. */
export function skillsPath(filter: {
  agent?: string | null;
  repoId?: string | null;
  unused?: boolean;
}): string {
  const params = new URLSearchParams();
  if (filter.agent) params.set("agent", filter.agent);
  if (filter.repoId) params.set("repo", filter.repoId);
  if (filter.unused) params.set("unused", "1");
  const query = params.toString();
  return query
    ? `${KM_PATHS.knowledge}?type=skills&${query}`
    : `${KM_PATHS.knowledge}?type=skills`;
}
