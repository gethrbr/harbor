/**
 * "Your AI setup": what each agent reads in each place, worked out from the
 * rules, skills and open decisions the app already loads. Pure functions, so
 * the gap rules are tested on their own (`setup-model.test.ts`).
 *
 * A place is Everywhere (the main files in your home folder, and anything with
 * no project) or one project. A cell is one agent in one place.
 */
import type {
  AgentId,
  Finding,
  KnowledgeItemView,
  SkillView,
  SourceKind,
} from "@/lib/api/knowledge-contract";

import { EVERYWHERE, kindOf, missingFor } from "../manager";
import { AGENTS, baseName } from "../model";
import { ALL_PROJECTS, homePath } from "../paths";
import {
  countSkills,
  countUniqueSkills,
  countUnused,
  isInstalledSkill,
} from "../skills";

/** Per project, per agent, how many chats in the last 30 days. Optional until the server sends it. */
export type UsageByRepo = Readonly<
  Record<string, Partial<Record<AgentId, number>>>
>;

/** One rules file in one place, with its rules in file order. */
export interface SetupFile {
  path: string;
  kind: SourceKind;
  /** "CLAUDE.md", "packages/frontend/CLAUDE.md", "~/.claude/CLAUDE.md". */
  name: string;
  rules: KnowledgeItemView[];
  /** Agents that read it, here or only in its folder, in the app's order. */
  readers: AgentId[];
}

export interface SetupGap {
  /** Rules this agent never gets here. */
  missed: number;
  /** Rules written here for agents to read. */
  of: number;
  /** One plain sentence: "No AGENTS.md here, so Codex gets none of your 36 rules." */
  reason: string;
  /** The files it does not read. */
  files: SetupFile[];
  /** The open Needs you card about it, when there is one. */
  findingId: string | null;
}

/**
 * - `all`: it reads every rule written here.
 * - `gap`: it misses some or all of them.
 * - `empty`: nothing is written here for agents to read.
 * - `no-main`: All projects, when nothing is written there and the agent
 *   reads no file for all projects of its own (Cursor, Copilot).
 */
export type CellState = "all" | "gap" | "empty" | "no-main";

export interface SetupCell {
  agent: AgentId;
  placeId: string;
  state: CellState;
  /** The rules files it reads here. */
  files: SetupFile[];
  /** Rules it gets here: from files and from Harbor. */
  rules: number;
  /** Harbor's own rules for this place, which every agent gets. */
  harborRules: number;
  /** Notes this agent wrote itself here. */
  notes: number;
  skills: number;
  /** Skills not used in 30 days (unknown use does not count). */
  unusedSkills: number;
  /** Chats in 30 days here, or null when Harbor does not know. */
  uses: number | null;
  gap: SetupGap | null;
}

export interface SetupRow {
  /** `everywhere`, or the project's id. */
  id: string;
  name: string;
  files: SetupFile[];
  /** Rules written here (files and Harbor rules), whoever reads them. */
  rules: number;
  notes: number;
  skills: number;
  cells: SetupCell[];
}

export interface AgentStatus {
  agent: AgentId;
  /** Every rule it gets, all places together. */
  rules: number;
  /** Projects with rules written for agents. */
  projects: number;
  /** Of those, the ones where it gets every rule. */
  covered: number;
  /** Names of the places where it misses rules, Everywhere first. */
  missingIn: string[];
  /** True when it gets every rule in every place. */
  allClear: boolean;
}

export interface SetupInput {
  agents: readonly AgentId[];
  items: readonly KnowledgeItemView[];
  skills: readonly SkillView[];
  findings: readonly Finding[];
  /** Project ids and names; projects with nothing on them still get a row. */
  repos: readonly { id: string; name: string }[];
  isOpen: (finding: Finding) => boolean;
  usage?: UsageByRepo;
  /** Chats per agent anywhere, for the Everywhere row. */
  usageAll?: Partial<Record<AgentId, number>>;
}

/** The file an agent would need in a project to get rules there. */
const PROJECT_FILE: Record<AgentId, string> = {
  claude: "CLAUDE.md",
  codex: "AGENTS.md",
  cursor: "AGENTS.md",
  copilot: "AGENTS.md",
  gemini: "GEMINI.md",
  opencode: "AGENTS.md",
  antigravity: "AGENTS.md",
};

/** The main file in your home folder each agent reads; Cursor and Copilot have none Harbor reads. */
const MAIN_FILE: Partial<Record<AgentId, string>> = {
  claude: "CLAUDE.md",
  codex: "AGENTS.md",
  gemini: "GEMINI.md",
  opencode: "AGENTS.md",
  antigravity: "GEMINI.md",
};

const NOTE_KIND: Partial<Record<AgentId, SourceKind>> = {
  claude: "claude-memory",
  codex: "codex-memory",
};

/** A rule's agents: the ones that read it, here or only in its folder. */
function readsIt(item: KnowledgeItemView, agent: AgentId): boolean {
  return (
    item.source.kind === "harbor" ||
    item.loadedBy.includes(agent) ||
    (item.onlyInFolder ?? []).includes(agent)
  );
}

function placeOf(item: { repoId: string | null }): string {
  return item.repoId ?? EVERYWHERE;
}

export { homePath };

/**
 * Chats an agent had in a place in 30 days, or null when Harbor cannot say.
 * Once the server counts per project, a project it does not list had none.
 * Cursor's chats name no folder, so a Cursor 0 means "not seen", not "not
 * used": null.
 */
export function usesOf(
  agent: AgentId,
  placeId: string,
  input: Pick<SetupInput, "usage" | "usageAll">,
): number | null {
  const counted =
    placeId === EVERYWHERE
      ? input.usageAll?.[agent]
      : input.usage
        ? (input.usage[placeId]?.[agent] ?? 0)
        : undefined;
  if (counted === undefined) return null;
  if (counted === 0 && agent === "cursor") return null;
  return counted;
}

/** A file's name as the person knows it: relative to its project's root file. */
function fileName(
  path: string,
  kind: SourceKind,
  rootDirs: ReadonlySet<string>,
): string {
  if (kind === "global-claude-md" || kind === "global-agents-md") {
    return homePath(path);
  }
  const dir = path.slice(0, path.lastIndexOf("/"));
  // The project root is the shallowest folder with a rules file in it.
  let root: string | null = null;
  for (const candidate of rootDirs) {
    if (
      (dir === candidate || dir.startsWith(`${candidate}/`)) &&
      (root === null || candidate.length < root.length)
    ) {
      root = candidate;
    }
  }
  if (root === null || root === dir) return baseName(path);
  return path.slice(root.length + 1);
}

/** The rules files of one place, biggest first. */
function filesOf(
  items: readonly KnowledgeItemView[],
  agents: readonly AgentId[],
): SetupFile[] {
  const byPath = new Map<string, KnowledgeItemView[]>();
  for (const item of items) {
    const list = byPath.get(item.source.path) ?? [];
    list.push(item);
    byPath.set(item.source.path, list);
  }
  const dirs = new Set(
    [...byPath.keys()].map((p) => p.slice(0, p.lastIndexOf("/"))),
  );
  return [...byPath.entries()]
    .map(([path, rules]): SetupFile => {
      const kind = rules[0].source.kind;
      return {
        path,
        kind,
        name: fileName(path, kind, dirs),
        rules: [...rules].sort(
          (a, b) => (a.source.line ?? 0) - (b.source.line ?? 0),
        ),
        readers: agents.filter((a) => rules.some((r) => readsIt(r, a))),
      };
    })
    .sort(
      (a, b) => b.rules.length - a.rules.length || a.name.localeCompare(b.name),
    );
}

function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Why an agent misses rules in one place, in one sentence. */
export function gapReason(
  agent: AgentId,
  everywhere: boolean,
  missed: number,
  of: number,
  missedFiles: readonly SetupFile[],
): string {
  const name = AGENTS[agent].name;
  const files = namesInWords(missedFiles.map((f) => f.name));
  if (everywhere) {
    // "Codex doesn't read ~/.claude/CLAUDE.md, so it gets none of your 44
    // rules for All projects." The file it misses, named by its path.
    const none =
      missed === of
        ? of === 1
          ? "misses your 1 rule"
          : `gets none of your ${of} rules`
        : `misses ${missed} of your ${plural(of, "rule")}`;
    return `${name} doesn't read ${files || ALL_PROJECTS}, so it ${none} for ${ALL_PROJECTS}.`;
  }
  if (missed === of) {
    const file = PROJECT_FILE[agent];
    return of === 1
      ? `No ${file} here, so ${name} misses your 1 rule.`
      : `No ${file} here, so ${name} gets none of your ${of} rules.`;
  }
  return `${name} doesn't read ${files}, so it misses ${missed} of your ${plural(of, "rule")}.`;
}

/**
 * The open Needs you card about this gap: one in the same place whose rules
 * this agent does not read. A card about Claude never reading AGENTS.md
 * (`missed`) wins over the general "only some agents know" one (`share`).
 */
export function gapFinding(
  findings: readonly Finding[],
  placeId: string,
  agent: AgentId,
  isOpen: (finding: Finding) => boolean,
): string | null {
  const repoId = placeId === EVERYWHERE ? null : placeId;
  const matches = findings.filter(
    (f) =>
      (f.kind === "missed" || f.kind === "share") &&
      f.repoId === repoId &&
      isOpen(f) &&
      f.evidence.some((e) => e.loadedBy && !e.loadedBy.includes(agent)),
  );
  const missed = matches.find((f) => f.kind === "missed");
  return (missed ?? matches[0])?.id ?? null;
}

function cellOf(
  agent: AgentId,
  placeId: string,
  files: readonly SetupFile[],
  harborRules: number,
  items: readonly KnowledgeItemView[],
  skills: readonly SkillView[],
  input: SetupInput,
): SetupCell {
  const everywhere = placeId === EVERYWHERE;
  const written = files.flatMap((f) => f.rules);
  const missed = written.filter((r) => missingFor(r, agent));
  const reads = files.filter((f) => f.readers.includes(agent));
  const missedFiles = files.filter((f) => !f.readers.includes(agent));
  // Skills the person installed: a plugin's and a built-in one are not counted.
  const own = skills.filter((s) => s.agent === agent && isInstalledSkill(s));
  const noteKind = NOTE_KIND[agent];
  const uses = usesOf(agent, placeId, input);

  let state: CellState;
  if (written.length === 0) {
    state = everywhere && !MAIN_FILE[agent] ? "no-main" : "empty";
  } else if (missed.length === 0) {
    state = "all";
  } else {
    // Cursor and Copilot read no file for all projects, so the rules there
    // miss them like any other gap: the grid, the agent cards and the Agents
    // page all say so (first-time audit, 2026-12-07).
    state = "gap";
  }

  return {
    agent,
    placeId,
    state,
    files: reads,
    rules: written.length - missed.length + harborRules,
    harborRules,
    notes: noteKind
      ? items.filter((i) => i.source.kind === noteKind).length
      : 0,
    skills: own.length,
    unusedSkills: own.filter((s) => s.uses30 === 0).length,
    uses,
    gap:
      state === "gap"
        ? {
            missed: missed.length,
            of: written.length,
            reason: gapReason(
              agent,
              everywhere,
              missed.length,
              written.length,
              missedFiles,
            ),
            files: missedFiles,
            findingId: gapFinding(input.findings, placeId, agent, input.isOpen),
          }
        : null,
  };
}

/** Everywhere first, then every project by name. */
export function setupRows(input: SetupInput): SetupRow[] {
  const names = new Map(input.repos.map((r) => [r.id, r.name]));
  const ids = new Set<string>(input.repos.map((r) => r.id));
  for (const item of input.items) if (item.repoId) ids.add(item.repoId);
  for (const skill of input.skills) if (skill.repoId) ids.add(skill.repoId);
  const projects = [...ids].sort((a, b) =>
    (names.get(a) ?? a).localeCompare(names.get(b) ?? b),
  );

  return [EVERYWHERE, ...projects].map((id): SetupRow => {
    const items = input.items.filter((i) => placeOf(i) === id);
    const ruleItems = items.filter((i) => kindOf(i.source.kind) === "files");
    const harborRules = items.filter((i) => i.source.kind === "harbor").length;
    const skills = input.skills.filter((s) => placeOf(s) === id);
    const files = filesOf(ruleItems, input.agents);
    return {
      id,
      name: id === EVERYWHERE ? ALL_PROJECTS : (names.get(id) ?? id),
      files,
      rules: ruleItems.length + harborRules,
      notes: items.filter((i) => kindOf(i.source.kind) === "notes").length,
      // Each skill once, however many agents read it.
      skills: countSkills(skills),
      cells: input.agents.map((agent) =>
        cellOf(agent, id, files, harborRules, items, skills, input),
      ),
    };
  });
}

/** The line per agent at the top: what it gets in total and where it misses out. */
export function agentStatuses(
  rows: readonly SetupRow[],
  agents: readonly AgentId[],
): AgentStatus[] {
  return agents.map((agent): AgentStatus => {
    const cells = rows.map((row) => ({
      row,
      cell: row.cells.find((c) => c.agent === agent),
    }));
    const projectCells = cells.filter(
      ({ row, cell }) =>
        row.id !== EVERYWHERE && cell && cell.state !== "empty",
    );
    const missingIn = cells
      .filter(({ cell }) => cell?.state === "gap")
      .map(({ row }) => (row.id === EVERYWHERE ? ALL_PROJECTS : row.name));
    return {
      agent,
      rules: cells.reduce((sum, { cell }) => sum + (cell?.rules ?? 0), 0),
      projects: projectCells.length,
      covered: projectCells.filter(({ cell }) => cell?.state === "all").length,
      missingIn,
      allClear: missingIn.length === 0,
    };
  });
}

/**
 * The agent's one status line: "Gets every rule, everywhere", or where it
 * misses rules the others get ("Misses rules in All projects, harbor and 2
 * more"). One line, so a card can never say both "all" and "missing".
 */
export function statusLine(status: AgentStatus): string {
  const parts = statusParts(status);
  if (parts.places.length === 0) return parts.lead;
  const tail = parts.more > 0 ? ` and ${parts.more} more` : "";
  const names =
    parts.more > 0 ? parts.places.join(", ") : namesInWords(parts.places);
  return `${parts.lead} ${names}${tail}`;
}

/**
 * The status line in pieces, so a page can mark each place it names (a found
 * project gets a grey "Harbor off"): the words before the places, the
 * places shown, and how many more there are.
 */
export function statusParts(status: AgentStatus): {
  lead: string;
  places: string[];
  more: number;
} {
  if (status.allClear) {
    return {
      lead:
        status.projects === 0 && status.rules === 0
          ? "No rules written for agents yet"
          : "Gets every rule, everywhere",
      places: [],
      more: 0,
    };
  }
  const places = status.missingIn;
  if (places.length <= 3) return { lead: "Misses rules in", places, more: 0 };
  return {
    lead: "Misses rules in",
    places: places.slice(0, 2),
    more: places.length - 2,
  };
}

/** Per place and per agent, how many skills and how many sat unused. */
export interface SkillPlace {
  /** `everywhere`, `plugins`, or a project's id. */
  id: string;
  name: string;
  /** For a project: its id, so the Skills list can narrow to it. */
  repoId: string | null;
  byAgent: { agent: AgentId; skills: number; unused: number }[];
  total: number;
  unused: number;
  /** For Plugins: how many plugins the skills come from. */
  plugins?: number;
}

export const PLUGINS = "plugins";

/**
 * Skills by where they apply: Everywhere and each project count the skills
 * the person installed; Plugins, last, counts what the plugins bring. A
 * built-in skill is not counted anywhere. Only places with skills.
 */
export function installedSkills(
  all: readonly SkillView[],
  agents: readonly AgentId[],
  repoNames: ReadonlyMap<string, string>,
): SkillPlace[] {
  const skills = all.filter((s) => s.source !== "built-in");
  const place = (s: SkillView): string =>
    s.source === "plugin" ? PLUGINS : placeOf(s);
  const ids = [
    ...new Set(
      skills.map(place).filter((p) => p !== EVERYWHERE && p !== PLUGINS),
    ),
  ].sort((a, b) =>
    (repoNames.get(a) ?? a).localeCompare(repoNames.get(b) ?? b),
  );
  return [EVERYWHERE, ...ids, PLUGINS]
    .map((id): SkillPlace => {
      const here = skills.filter((s) => place(s) === id);
      const byAgent = agents
        .map((agent) => {
          const own = here.filter((s) => s.agent === agent);
          return {
            agent,
            skills: own.length,
            unused: own.filter((s) => s.uses30 === 0).length,
          };
        })
        .filter((a) => a.skills > 0);
      return {
        id,
        name:
          id === EVERYWHERE
            ? ALL_PROJECTS
            : id === PLUGINS
              ? "From plugins"
              : (repoNames.get(id) ?? id),
        repoId: id === EVERYWHERE || id === PLUGINS ? null : id,
        byAgent,
        // Each skill once, however many agents read it; per agent above.
        total: id === PLUGINS ? countUniqueSkills(here) : countSkills(here),
        unused:
          id === PLUGINS
            ? countUniqueSkills(here.filter((s) => s.uses30 === 0))
            : countUnused(here),
        ...(id === PLUGINS
          ? { plugins: new Set(here.map((s) => s.plugin)).size }
          : {}),
      };
    })
    .filter((p) => p.total > 0);
}

/** A rules file's rules, grouped under their headings, in file order. */
export function rulesByHeading(
  file: SetupFile,
): { heading: string | null; rules: KnowledgeItemView[] }[] {
  const groups: { heading: string | null; rules: KnowledgeItemView[] }[] = [];
  for (const rule of file.rules) {
    const last = groups[groups.length - 1];
    if (last && last.heading === rule.heading) last.rules.push(rule);
    else groups.push({ heading: rule.heading, rules: [rule] });
  }
  return groups;
}
