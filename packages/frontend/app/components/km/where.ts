/**
 * The WHERE pages (Projects, Agents, Machines): one repo's row of the setup
 * grid opened up, one agent's column opened up, and this Mac. Pure functions
 * over `setupRows` (`setup/setup-model.ts`), the one place the per repo x
 * agent coverage is worked out, so Overview and these pages never disagree.
 * Tested in `where.test.ts`.
 */
import type {
  AgentId,
  ContextPart,
  Finding,
  KnowledgeItemView,
  SkillView,
} from "@/lib/api/knowledge-contract";
import { AGENT_IDS } from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";

import { EVERYWHERE, kindOf } from "./manager";
import { AGENTS } from "./model";
import { ALL_PROJECTS, needsPath, missingPath } from "./paths";
import { plural } from "./setup/parts";
import type { SetupCell, SetupRow } from "./setup/setup-model";

/** The WHERE pages' addresses. */
export const WHERE_PATHS = {
  projects: "/projects",
  agents: "/agents",
  machines: "/machines",
} as const;

export function projectPath(repoId: string): string {
  return `${WHERE_PATHS.projects}/${encodeURIComponent(repoId)}`;
}

export function agentPath(agent: AgentId): string {
  return `${WHERE_PATHS.agents}/${agent}`;
}

export function isAgentId(value: string | undefined): value is AgentId {
  return (AGENT_IDS as readonly string[]).includes(value ?? "");
}

/**
 * How much of what is written in one place an agent gets:
 * - `all`: every rule written there.
 * - `some`: it misses some files.
 * - `none`: it reads none of the files written there (it gets no rules there).
 * - `empty`: nothing is written there for agents.
 */
export type Reach = "all" | "some" | "none" | "empty";

export function reachOf(cell: SetupCell): Reach {
  if (cell.state === "all") return "all";
  if (cell.state === "gap") {
    return cell.gap && cell.gap.missed === cell.gap.of ? "none" : "some";
  }
  return "empty";
}

/**
 * One agent in one place, in a few words for a card: "Gets no rules here",
 * "Misses 2 of 36 rules", "Reads all 36 rules", "Nothing to read here". The
 * full sentence is the "Fix this first" box's and the cell sheet's.
 */
export function shortReach(cell: SetupCell): string {
  switch (reachOf(cell)) {
    case "none":
      return cell.gap && cell.gap.of > 0
        ? `Gets none of the ${plural(cell.gap.of, "rule")} here`
        : "Gets no rules here";
    case "some":
      return `Misses ${cell.gap?.missed ?? 0} of ${plural(cell.gap?.of ?? 0, "rule")}`;
    case "all":
      return `Reads all ${plural(cell.rules, "rule")}`;
    case "empty":
      return "Nothing to read here";
  }
}

/** Where a gap's fix lives: its Needs you card, or Knowledge's "Missing for" list. */
export function fixPath(cell: SetupCell): string | null {
  if (!cell.gap) return null;
  return cell.gap.findingId
    ? needsPath(cell.gap.findingId)
    : missingPath(cell.agent, cell.placeId);
}

// ===== Projects =====

export interface ProjectSummary {
  id: string;
  name: string;
  /** Agents that read at least one rules file here. */
  readers: AgentId[];
  /** Agents that read none of the files written here. */
  blind: AgentId[];
  /** Agents that read some of the files here, not all. */
  partial: AgentId[];
  rules: number;
  notes: number;
  skills: number;
  /** Open Needs you cards for this project. */
  findings: number;
  /** Chats here in 30 days, all agents; null when Harbor does not know. */
  uses: number | null;
}

/** Every project, in the grid's order (by name), with who reads what there. */
export function projectSummaries(
  rows: readonly SetupRow[],
  openFindings: readonly Finding[],
): ProjectSummary[] {
  return rows
    .filter((row) => row.id !== EVERYWHERE)
    .map((row): ProjectSummary => {
      const known = row.cells.filter((c) => c.uses !== null);
      return {
        id: row.id,
        name: row.name,
        readers: row.cells
          .filter((c) => c.files.length > 0)
          .map((c) => c.agent),
        blind: row.cells
          .filter((c) => reachOf(c) === "none")
          .map((c) => c.agent),
        partial: row.cells
          .filter((c) => reachOf(c) === "some")
          .map((c) => c.agent),
        rules: row.rules,
        notes: row.notes,
        skills: row.skills,
        findings: openFindings.filter((f) => f.repoId === row.id).length,
        uses:
          known.length > 0
            ? known.reduce((sum, c) => sum + (c.uses ?? 0), 0)
            : null,
      };
    });
}

/** Open findings in one place (`everywhere` is the ones for no project). */
export function findingsIn(
  openFindings: readonly Finding[],
  placeId: string,
): Finding[] {
  const repoId = placeId === EVERYWHERE ? null : placeId;
  return openFindings.filter((f) => f.repoId === repoId);
}

// ===== Agents =====

export interface AgentPlace {
  row: SetupRow;
  cell: SetupCell;
  reach: Reach;
}

export interface AgentView {
  agent: AgentId;
  /** Its main files in your home folder. */
  everywhere: AgentPlace | null;
  /** Projects with something written for agents: blind first, then partial, then all, by name inside. */
  projects: AgentPlace[];
  /** Names of projects with nothing written for agents. */
  emptyProjects: string[];
  /** Rules it gets, all places together. */
  rules: number;
  blindIn: number;
  partialIn: number;
}

const REACH_ORDER: Record<Reach, number> = {
  none: 0,
  some: 1,
  all: 2,
  empty: 3,
};

/** One agent's column of the grid, opened up. */
export function agentView(
  rows: readonly SetupRow[],
  agent: AgentId,
): AgentView {
  const places: AgentPlace[] = [];
  for (const row of rows) {
    const cell = row.cells.find((c) => c.agent === agent);
    if (cell) places.push({ row, cell, reach: reachOf(cell) });
  }
  const everywhere = places.find((p) => p.row.id === EVERYWHERE) ?? null;
  const inProjects = places.filter((p) => p.row.id !== EVERYWHERE);
  const projects = inProjects
    .filter((p) => p.reach !== "empty")
    .sort(
      (a, b) =>
        REACH_ORDER[a.reach] - REACH_ORDER[b.reach] ||
        a.row.name.localeCompare(b.row.name),
    );
  return {
    agent,
    everywhere,
    projects,
    emptyProjects: inProjects
      .filter((p) => p.reach === "empty")
      .map((p) => p.row.name),
    rules: places.reduce((sum, p) => sum + p.cell.rules, 0),
    blindIn: projects.filter((p) => p.reach === "none").length,
    partialIn: projects.filter((p) => p.reach === "some").length,
  };
}

/**
 * Open cards about rules this agent does not get: a missed file or a rule
 * only some agents know, whose evidence it does not read.
 */
export function agentFindings(
  openFindings: readonly Finding[],
  agent: AgentId,
): Finding[] {
  return openFindings.filter(
    (f) =>
      (f.kind === "missed" || f.kind === "share") &&
      f.evidence.some((e) => e.loadedBy && !e.loadedBy.includes(agent)),
  );
}

export interface SkillSpread {
  /** The skills the person installed for it: their own folder and each project's. */
  total: number;
  /** Your own skills, in every project. */
  yours: number;
  /** Not counted in `total`: the skills plugins bring, and the built-in ones. */
  plugins: number;
  builtIn: number;
  /** Skills that live in one project, by project id. */
  byProject: Record<string, number>;
  /** Of `total`, not used in 30 days (unknown use does not count). */
  unused: number;
}

/** Where one agent's skills come from. */
export function skillSpread(
  skills: readonly SkillView[],
  agent: AgentId,
): SkillSpread {
  const own = skills.filter((s) => s.agent === agent);
  const byProject: Record<string, number> = {};
  for (const skill of own) {
    if (skill.source === "project" && skill.repoId) {
      byProject[skill.repoId] = (byProject[skill.repoId] ?? 0) + 1;
    }
  }
  const installed = own.filter(
    (s) => s.source === "user" || s.source === "project",
  );
  return {
    total: installed.length,
    yours: own.filter((s) => s.source === "user").length,
    plugins: own.filter((s) => s.source === "plugin").length,
    builtIn: own.filter((s) => s.source === "built-in").length,
    byProject,
    unused: installed.filter((s) => s.uses30 === 0).length,
  };
}

// ===== Tools =====

const SERVER_SUFFIX = " tools";
/** The part the scan adds when an agent has tool servers it could not measure. */
const UNMEASURED_TOOLS = "MCP tool lists";

export interface ToolsSeen {
  /** Tool servers the agent was last sent here, by name. */
  servers: string[];
  /** It has tool servers here Harbor could not name. */
  unnamed: boolean;
}

/** The tool servers in one agent's "before every message" parts. */
export function toolsOf(parts: readonly ContextPart[]): ToolsSeen {
  return {
    servers: parts
      .filter(
        (p) => p.label.endsWith(SERVER_SUFFIX) && p.label !== UNMEASURED_TOOLS,
      )
      .map((p) => p.label.slice(0, -SERVER_SUFFIX.length))
      .sort((a, b) => a.localeCompare(b)),
    unnamed: parts.some((p) => p.label === UNMEASURED_TOOLS),
  };
}

// ===== Machines =====

/** The backend's provider key for each agent (Settings > Coding agents). */
export const PROVIDER_OF: Record<AgentId, string> = {
  claude: "claude_code",
  codex: "codex",
  cursor: "cursor",
  copilot: "copilot",
  gemini: "gemini_cli",
  opencode: "opencode",
  antigravity: "antigravity",
};

/**
 * Which agents Harbor is set up in. Its per-agent "last active" time is not
 * used: it is the same connection time for every agent, not each one's use.
 */
export interface Connection {
  providers: readonly string[];
}

/** An agent's newest session in any project, from `sessions.lastAt`; null when none is known. */
export function lastUsedAt(
  lastAt: Record<string, Partial<Record<AgentId, string>>> | undefined,
  agent: AgentId,
): string | null {
  let newest: string | null = null;
  for (const byAgent of Object.values(lastAt ?? {})) {
    const at = byAgent[agent];
    if (at && (newest === null || Date.parse(at) > Date.parse(newest))) {
      newest = at;
    }
  }
  return newest;
}

export interface MachineAgent {
  agent: AgentId;
  /** The last scan found it on this Mac. */
  found: boolean;
  /** Harbor's hooks and tools are set up in it; null when Harbor could not tell. */
  connected: boolean | null;
  /** Its newest session in any project; null when Harbor does not know. */
  lastUsedAt: string | null;
  /** Rules it reads from files on this Mac, Harbor's own not counted. */
  rules: number;
  notes: number;
  skills: number;
  /** Chats in the scan's window; null when Harbor does not know. */
  sessions: number | null;
}

const NOTE_KIND: Partial<Record<AgentId, string>> = {
  claude: "claude-memory",
  codex: "codex-memory",
};

/** Every agent Harbor knows, found ones first, with what this Mac has of each. */
export function machineAgents(input: {
  found: readonly AgentId[];
  items: readonly KnowledgeItemView[];
  skills: readonly SkillView[];
  sessions: Partial<Record<AgentId, number>> | null;
  /** `summary.sessions.lastAt`: newest session per repo per agent. */
  lastAt?: Record<string, Partial<Record<AgentId, string>>>;
  connection: Connection | null;
}): MachineAgent[] {
  const rows = AGENT_IDS.map((agent): MachineAgent => {
    const provider = PROVIDER_OF[agent];
    const notes = NOTE_KIND[agent];
    return {
      agent,
      found: input.found.includes(agent),
      connected: input.connection
        ? input.connection.providers.includes(provider)
        : null,
      lastUsedAt: lastUsedAt(input.lastAt, agent),
      rules: input.items.filter(
        (i) => i.loadedBy.includes(agent) && kindOf(i.source.kind) === "files",
      ).length,
      notes: notes
        ? input.items.filter((i) => i.source.kind === notes).length
        : 0,
      // Skills the person installed, not the ones plugins bring or the built-in ones.
      skills: input.skills.filter(
        (s) =>
          s.agent === agent && (s.source === "user" || s.source === "project"),
      ).length,
      sessions: input.sessions ? (input.sessions[agent] ?? 0) : null,
    };
  });
  return [...rows.filter((r) => r.found), ...rows.filter((r) => !r.found)];
}

// ===== Words =====

export function agentNames(agents: readonly AgentId[]): string {
  const names = agents.map((a) => AGENTS[a].name);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "Codex and Cursor get none of the rules here", or null when every agent reads them all. */
export function projectGapLine(project: ProjectSummary): string | null {
  const parts: string[] = [];
  if (project.blind.length > 0) {
    parts.push(
      `${agentNames(project.blind)} ${project.blind.length === 1 ? "gets" : "get"} none of the rules`,
    );
  }
  if (project.partial.length > 0) {
    parts.push(
      `${agentNames(project.partial)} ${project.partial.length === 1 ? "misses" : "miss"} some`,
    );
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * One short line that leads with the answer: "Misses 14 rules in myhealth.",
 * "Misses 124 rules in All projects and 4 projects.", or "Reads all 139 of
 * your rules." The rules for all projects count like any project's
 * (`setup-model.ts`), so Overview's cards and this line agree. Which rules
 * and where is the agent's own page.
 */
export function agentLine(view: AgentView): string {
  const places = (view.everywhere ? [view.everywhere] : [])
    .concat(view.projects)
    .filter((place) => (place.cell.gap?.missed ?? 0) > 0);
  if (places.length === 0) {
    return view.rules === 0
      ? "No rules written for it yet."
      : view.rules === 1
        ? "Reads your one rule."
        : `Reads all ${view.rules.toLocaleString("en-US")} of your rules.`;
  }
  const missed = places.reduce(
    (sum, place) => sum + (place.cell.gap?.missed ?? 0),
    0,
  );
  const [only] = places;
  const inProjects = places.filter((place) => place !== view.everywhere);
  const where =
    places.length === 1 && only
      ? only === view.everywhere
        ? ALL_PROJECTS
        : only.row.name
      : inProjects.length < places.length
        ? `${ALL_PROJECTS} and ${plural(inProjects.length, "project")}`
        : plural(inProjects.length, "project");
  return `Misses ${plural(missed, "rule")} in ${where}.`;
}

/** True when an agent gets every rule written for it, all projects included. */
export function agentClear(view: AgentView): boolean {
  return (
    view.blindIn === 0 && view.partialIn === 0 && !view.everywhere?.cell.gap
  );
}

/**
 * "12 skills you installed: 8 everywhere, 4 in projects. 3 not used in 30 days.
 * Plugins bring 30 more; 6 are built in."
 */
export function skillLine(spread: SkillSpread): string {
  const extra: string[] = [];
  if (spread.plugins > 0) extra.push(`plugins bring ${spread.plugins} more`);
  if (spread.builtIn > 0) {
    extra.push(
      `${spread.builtIn} ${spread.builtIn === 1 ? "is" : "are"} built in`,
    );
  }
  const also =
    extra.length > 0
      ? ` ${extra.join("; ").replace(/^./, (c) => c.toUpperCase())}.`
      : "";
  if (spread.total === 0) {
    return extra.length > 0
      ? `No skills you installed.${also}`
      : `No skills found for it on ${thisComputer()}.`;
  }
  const from: string[] = [];
  if (spread.yours > 0) from.push(`${spread.yours} everywhere`);
  const inProjects = Object.values(spread.byProject).reduce((a, b) => a + b, 0);
  if (inProjects > 0) from.push(`${inProjects} in projects`);
  const unused =
    spread.unused > 0 ? ` ${spread.unused} not used in 30 days.` : "";
  return `${plural(spread.total, "skill")} you installed: ${from.join(", ")}.${unused}${also}`;
}

/** The project to show its tools in: where it is used most, else its first project. */
export function toolsPlace(
  view: AgentView,
): { id: string; name: string; busiest: boolean } | null {
  const used = [...view.projects]
    .filter((p) => (p.cell.uses ?? 0) > 0)
    .sort((a, b) => (b.cell.uses ?? 0) - (a.cell.uses ?? 0))[0];
  if (used) return { id: used.row.id, name: used.row.name, busiest: true };
  const first = view.projects[0];
  return first
    ? { id: first.row.id, name: first.row.name, busiest: false }
    : null;
}

// ===== The loudest gap =====

/** A gap and how much it matters: chats here, then chats anywhere, then blind before partial. */
export interface LoudGap {
  row: SetupRow;
  cell: SetupCell;
  /** Chats in this place in 30 days; null when Harbor does not know. */
  usesHere: number | null;
  /** Chats on this Mac in 30 days; null when Harbor does not know. */
  usesAnywhere: number | null;
}

function weigh(gap: LoudGap): number[] {
  return [
    gap.usesHere ?? 0,
    (gap.usesAnywhere ?? 0) > 0 ? 1 : 0,
    reachOf(gap.cell) === "none" ? 1 : 0,
    gap.cell.gap?.missed ?? 0,
  ];
}

function louder(a: LoudGap, b: LoudGap): number {
  const wa = weigh(a);
  const wb = weigh(b);
  for (let i = 0; i < wa.length; i++) {
    if (wa[i] !== wb[i]) return wb[i] - wa[i];
  }
  return 0;
}

/**
 * The gap to fix first, among the given places and agents: the one in a place
 * the agent is used most, then one whose agent is used at all, then a blind
 * spot over a partial one, then the most rules missed. Null when none.
 */
export function loudestGap(
  places: readonly { row: SetupRow; cell: SetupCell }[],
  usageAll: Partial<Record<AgentId, number>> | null,
): LoudGap | null {
  const gaps = places
    .filter((p) => p.cell.gap !== null)
    .map(
      (p): LoudGap => ({
        row: p.row,
        cell: p.cell,
        usesHere: p.cell.uses,
        usesAnywhere: usageAll ? (usageAll[p.cell.agent] ?? 0) : null,
      }),
    )
    .sort(louder);
  return gaps[0] ?? null;
}

/** Why this gap matters, in one line: how much the agent is used. */
export function loudLine(gap: LoudGap): string | null {
  const name = AGENTS[gap.cell.agent].name;
  // All projects' files are read in every chat: its count is this Mac's.
  if (gap.row.id === EVERYWHERE && (gap.usesHere ?? 0) > 0) {
    return `You used ${name} ${plural(gap.usesHere ?? 0, "time")} in 30 days on ${thisComputer()}.`;
  }
  if ((gap.usesHere ?? 0) > 0) {
    return `You used ${name} here ${plural(gap.usesHere ?? 0, "time")} in 30 days.`;
  }
  if ((gap.usesAnywhere ?? 0) > 0) {
    return `You used ${name} ${plural(gap.usesAnywhere ?? 0, "time")} in 30 days on ${thisComputer()}.`;
  }
  return null;
}
