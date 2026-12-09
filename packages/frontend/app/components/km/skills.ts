/**
 * The Skills screen's model: which group a skill sits in, how its name and
 * use read, whether Harbor can switch it or change its file, and where it can
 * go. Pure, so the screen and its tests share one answer.
 */
import {
  AGENT_IDS,
  type AgentId,
  type Finding,
  type FindingOption,
  SKILL_NAME,
  type SkillUse,
  type SkillView,
} from "@/lib/api/knowledge-contract";

import { ALL_PROJECTS } from "./paths";

/** "release-notes" reads "Release notes"; a plugin's "suite:deploy" reads "Deploy". */
export function skillTitle(name: string): string {
  const own = name.slice(name.lastIndexOf(":") + 1) || name;
  const words = own.replace(/[-_]+/g, " ").trim();
  if (!words) return name;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** "suite@market" is "suite": the marketplace is noise on a row. */
export function pluginName(plugin: string | null): string | null {
  if (!plugin) return null;
  return plugin.split("@")[0] || plugin;
}

/** On unless the agent's settings turn it off ("name-only" still lists it). */
export function skillIsOn(skill: SkillView): boolean {
  return skill.override !== "off";
}

/** "12 uses", "Unused" or "Not measured": the row's short use. */
export function usesWord(uses30: number | null): string {
  if (uses30 === null) return "Not measured";
  if (uses30 === 0) return "Unused";
  return uses30 === 1 ? "1 use" : `${uses30} uses`;
}

/** The panel's long use: "Used 12 times in 30 days". */
export function usesSentence(uses30: number | null): string {
  if (uses30 === null)
    return "Not measured: Harbor has not read 30 days of chats yet";
  if (uses30 === 0) return "Not used in 30 days";
  return `Used ${uses30 === 1 ? "once" : `${uses30} times`} in 30 days`;
}

/**
 * Why Harbor cannot switch this skill, said to the person; null when it can.
 * The server refuses the same ones (`skillLocked` in the backend).
 */
export function lockReason(skill: SkillView): string | null {
  if (skill.source === "built-in") {
    return "Built into the agent, so it can't be turned off.";
  }
  if (skill.agent !== "claude") {
    return "Harbor can turn skills on and off for Claude Code only.";
  }
  if (skill.source === "plugin") {
    return "Claude Code turns a plugin's skills on and off with the plugin. Turn the plugin off in Claude Code.";
  }
  if (!skill.path.includes("/.claude/skills/")) {
    return "This skill is not in a .claude/skills folder, so Harbor doesn't know where to turn it off.";
  }
  return null;
}

/** `<base>/.claude/skills/<name>/SKILL.md`: the folder form Harbor can change. */
const SKILL_FOLDER = /\/\.claude\/skills\/[^/.][^/]*\/SKILL\.md$/;

/**
 * Why Harbor cannot edit, move or remove this skill, said to the person; null
 * when it can. The server says it (`readOnly`); an older server does not, so
 * the same answer is worked out here.
 */
export function writeLock(skill: SkillView): string | null {
  if (skill.readOnly !== undefined) return skill.readOnly;
  if (skill.source === "built-in") {
    return "This skill is built into the agent and has no file to change.";
  }
  if (skill.source === "plugin") {
    return "This skill comes with a plugin, which puts it back on every update. Change it in the plugin instead.";
  }
  if (skill.agent !== "claude") {
    return "Harbor can change Claude Code skills only, for now. Open the file to change it.";
  }
  if (!SKILL_FOLDER.test(skill.path)) {
    return "This skill is not in its own folder under .claude/skills, so Harbor leaves it as it is. Open the file to change it.";
  }
  return null;
}

/**
 * Why Harbor will not move or remove this skill's folder, said to the person;
 * null when it can. A skill reached through a link (`realPath`) can be edited
 * at the shared file but is never moved or removed: that would move or break
 * the link. An older server does not say it, so it is worked out here too.
 */
export function folderLock(skill: SkillView): string | null {
  const locked = writeLock(skill);
  if (locked !== null) return locked;
  if (skill.folderLocked !== undefined) return skill.folderLocked;
  if (skill.realPath === undefined) return null;
  const shared = skill.realPath.replace(/\/SKILL\.md$/, "");
  return `This skill is a link to ${shared}, which other agents can read too. Harbor saves edits to that file, but will not move or remove the link. Remove it with the tool that added it, such as npx skills.`;
}

/**
 * The line under a skill's name when it has no description: a built-in
 * skill ships with its agent and has no file; a file skill just has no
 * description in its SKILL.md.
 */
export function noDescription(skill: SkillView, agent: string): string {
  return skill.source === "built-in"
    ? `Ships with ${agent}; it has no file of its own.`
    : "No description in its SKILL.md.";
}

/** Where a skill applies, in words: "All projects", "Only in shop-web", a plugin, the agent. */
export function whereLine(
  skill: SkillView,
  repoNames: ReadonlyMap<string, string>,
  agentName: string,
): string {
  switch (skill.source) {
    case "user":
      return ALL_PROJECTS;
    case "project":
      return skill.repoId
        ? `Only in ${repoNames.get(skill.repoId) ?? skill.repoId}`
        : "One project";
    case "plugin":
      return `From the plugin ${pluginName(skill.plugin) ?? ""}`.trim();
    case "built-in":
      return `Built into ${agentName}`;
  }
}

/** A place a skill can go: all projects (`repoId` null) or one project. */
export interface SkillPlace {
  repoId: string | null;
  label: string;
}

/** All projects, then each project by name: where a skill can live. */
export function skillPlaces(
  repos: readonly { id: string; name: string }[],
): SkillPlace[] {
  return [
    { repoId: null, label: ALL_PROJECTS },
    ...[...repos]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((r) => ({ repoId: r.id, label: r.name })),
  ];
}

/** What is wrong with a new skill's name, or null when it is fine. */
export function skillNameProblem(
  name: string,
  taken: readonly string[],
): string | null {
  if (name === "") return "Give it a name.";
  if (name.length > 64) return "Keep the name to 64 characters.";
  if (!SKILL_NAME.test(name)) {
    return "Use lowercase letters, digits and single hyphens, like release-notes.";
  }
  if (taken.includes(name))
    return "There is already a skill with this name here.";
  return null;
}

/** What a person types, as a skill name: lowercase, spaces as hyphens. */
export function asSkillName(typed: string): string {
  return typed.toLowerCase().replace(/[\s_]+/g, "-");
}

export interface SkillGroup {
  /** Stable key: "everywhere", "project:<repoId>", "plugins", "built-in". */
  key: string;
  label: string;
  skills: SkillView[];
}

/**
 * Where each skill applies, in the order a person asks it: everywhere first,
 * then each project by name, then plugins, then what ships with the agent.
 * Empty groups are left out; inside a group, by name.
 */
export function groupSkills(
  skills: readonly SkillView[],
  repoNames: ReadonlyMap<string, string>,
): SkillGroup[] {
  const byName = (a: SkillView, b: SkillView): number =>
    skillTitle(a.name).localeCompare(skillTitle(b.name)) ||
    a.agent.localeCompare(b.agent);
  const of = (pick: (s: SkillView) => boolean): SkillView[] =>
    skills.filter(pick).sort(byName);
  const projectName = (id: string): string => repoNames.get(id) ?? id;
  const projects = [
    ...new Set(
      skills.flatMap((s) =>
        s.source === "project" && s.repoId ? [s.repoId] : [],
      ),
    ),
  ].sort((a, b) => projectName(a).localeCompare(projectName(b)));
  const groups: SkillGroup[] = [
    {
      key: "everywhere",
      label: ALL_PROJECTS,
      // A project skill the scan could not tie to a project still applies somewhere: here.
      skills: of(
        (s) => s.source === "user" || (s.source === "project" && !s.repoId),
      ),
    },
    ...projects.map((id) => ({
      key: `project:${id}`,
      label: projectName(id),
      skills: of((s) => s.source === "project" && s.repoId === id),
    })),
    {
      key: "plugins",
      label: "From plugins",
      skills: of((s) => s.source === "plugin"),
    },
    {
      key: "built-in",
      label: "Built into the agent",
      skills: of((s) => s.source === "built-in"),
    },
  ];
  return groups.filter((g) => g.skills.length > 0);
}

export interface SkillFilter {
  agent: AgentId | null;
  /** A project shows what an agent sees there: its own skills and every shared one. */
  repoId: string | null;
  unusedOnly: boolean;
}

/**
 * The filter a link asks for: `?agent=codex&repo=harbor&unused=1` (Overview's
 * "See them"). Anything it does not name stays off.
 */
export function skillFilterFrom(params: URLSearchParams): SkillFilter {
  const agent = AGENT_IDS.find((id) => id === params.get("agent")) ?? null;
  return {
    agent,
    repoId: params.get("repo") || null,
    unusedOnly: params.get("unused") === "1",
  };
}

export function filterSkills(
  skills: readonly SkillView[],
  filter: SkillFilter,
): SkillView[] {
  return skills.filter(
    (s) =>
      (filter.agent === null || s.agent === filter.agent) &&
      (filter.repoId === null ||
        s.repoId === null ||
        s.repoId === filter.repoId) &&
      (!filter.unusedOnly || s.uses30 === 0),
  );
}

/**
 * What the shown skills that are on add before every message: the ones that
 * apply everywhere, plus the picked project's own. Counted pieces, like the
 * rows' `tokens`.
 */
export function everyMessageTokens(
  skills: readonly SkillView[],
  repoId: string | null,
): number {
  return skills
    .filter((s) => skillIsOn(s) && (s.repoId === null || s.repoId === repoId))
    .reduce((sum, s) => sum + s.tokens, 0);
}

/**
 * The skills card's "turn them off" choice: the server's one way to turn the
 * unused skills off, so "Turn off the unused ones" is that same decision,
 * with its History entry and Undo. Null when no card is open.
 */
export function unusedCard(
  findings: readonly Finding[],
  isOpen: (finding: Finding) => boolean,
): { finding: Finding; option: FindingOption } | null {
  for (const finding of findings) {
    if (finding.kind !== "cost" || !isOpen(finding)) continue;
    const option = finding.options.find(
      (o) =>
        o.changes.length > 0 &&
        o.changes.every((c) => c.type === "skill-setting" && c.value === "off"),
    );
    if (option) return { finding, option };
  }
  return null;
}

/**
 * One skill, whichever agents read it: its SKILL.md as it is on disk (the
 * real path, past any link), so Codex and Cursor reading the same
 * `.agents/skills` file is one skill. A built-in skill has no file: it is
 * its agent's own.
 */
export function skillKey(
  skill: Pick<SkillUse, "agent" | "source" | "path" | "realPath">,
): string {
  return skill.source === "built-in"
    ? `${skill.agent}:${skill.path}`
    : (skill.realPath ?? skill.path);
}

/**
 * A skill the person installed: one in their own skills folder or a
 * project's, for any agent. A plugin's skills come with the plugin, and a
 * built-in one ships with the agent: neither is counted as a skill.
 */
export function isInstalledSkill(skill: Pick<SkillUse, "source">): boolean {
  return skill.source === "user" || skill.source === "project";
}

/** Each skill once, however many agents read it, whatever its source. */
export function countUniqueSkills(
  skills: readonly Pick<SkillUse, "agent" | "source" | "path" | "realPath">[],
): number {
  return new Set(skills.map(skillKey)).size;
}

/**
 * How many skills the person installed, by name: a person thinks "I
 * installed apple-design", not "I installed it 4 times", so one name in
 * several places, or read by several agents, is one skill. Never a plugin's
 * or a built-in one. Every screen that says "N skills" counts with this.
 */
export function countSkills(
  skills: readonly Pick<SkillUse, "name" | "source">[],
): number {
  return new Set(skills.filter(isInstalledSkill).map((s) => s.name)).size;
}

/**
 * How many of the skills the person installed (by name) nobody used in 30
 * days: measured at 0 somewhere, and used by no copy and no agent.
 */
export function countUnused(all: readonly SkillUse[]): number {
  const skills = all.filter(isInstalledSkill);
  const used = new Set(
    skills.filter((s) => (s.uses30 ?? 0) > 0).map((s) => s.name),
  );
  return new Set(
    skills
      .filter((s) => s.uses30 === 0)
      .map((s) => s.name)
      .filter((name) => !used.has(name)),
  ).size;
}

/** Where one installed skill's copies are, and whether they differ. */
export interface SkillCopies {
  /** Its own folder, every agent's alike ("everywhere"). */
  everywhere: boolean;
  /** Projects that have a copy. */
  projects: number;
  /** Separate SKILL.md files (a link to another counts as that one). */
  copies: number;
  /** Different texts among them; 0 when not known. */
  versions: number;
}

/** Each installed skill's copies, by name. */
export function skillCopies(
  skills: readonly SkillView[],
): Map<string, SkillCopies> {
  const by = new Map<string, SkillView[]>();
  for (const skill of skills.filter(isInstalledSkill)) {
    const list = by.get(skill.name);
    if (list) list.push(skill);
    else by.set(skill.name, [skill]);
  }
  const out = new Map<string, SkillCopies>();
  for (const [name, rows] of by) {
    out.set(name, {
      everywhere: rows.some((s) => s.source === "user" || !s.repoId),
      projects: new Set(
        rows.flatMap((s) =>
          s.source === "project" && s.repoId ? [s.repoId] : [],
        ),
      ).size,
      copies: new Set(rows.map(skillKey)).size,
      versions: new Set(rows.flatMap((s) => (s.version ? [s.version] : [])))
        .size,
    });
  }
  return out;
}

/**
 * The row's note for a skill with copies in several places: "in 4
 * projects", "everywhere and in 2 projects", and "4 copies, 2 versions"
 * when they differ, so they can be cleaned up. Null for a single place.
 */
export function copiesWord(copies: SkillCopies | undefined): string | null {
  if (!copies) return null;
  const places = copies.projects + (copies.everywhere ? 1 : 0);
  if (places <= 1 && copies.versions <= 1) return null;
  const projects =
    copies.projects === 1 ? "1 project" : `${copies.projects} projects`;
  const where =
    places <= 1
      ? null
      : copies.everywhere
        ? `everywhere and in ${projects}`
        : `in ${projects}`;
  const differ =
    copies.versions > 1
      ? `${copies.copies} copies, ${copies.versions} versions`
      : null;
  return [where, differ].filter((part) => part !== null).join(", ");
}

/** The Skills screen's numbers, each with its own meaning. */
export interface SkillCounts {
  /**
   * The skills the person installed (their own folder or a project's), each
   * once however many agents read it: the one number "N skills" means.
   */
  all: number;
  /** Rows, one per agent and skill: what the list shows. */
  rows: number;
  /** Not counted in `all`: the plugins, and the skills inside them. */
  pluginCount: number;
  plugins: number;
  /** Not counted in `all`: what an agent ships with, and which agents. */
  builtIn: number;
  builtInAgents: AgentId[];
  /** Of `all`, the ones nobody used in 30 days (measured as 0 uses). */
  unused: number;
  /**
   * Claude Code skills it lists by name only, their description cut for
   * room: the same skills as Needs you's "lists N skills by name only".
   */
  nameOnly: number;
}

/** One answer for every count the Skills screen shows. */
export function skillCounts(skills: readonly SkillView[]): SkillCounts {
  const cut = new Set(
    skills
      .filter((s) => s.agent === "claude" && s.descriptionCut === true)
      .map((s) => s.path),
  );
  const of = (pick: (s: SkillView) => boolean): SkillView[] =>
    skills.filter(pick);
  const plugins = of((s) => s.source === "plugin");
  const builtIn = of((s) => s.source === "built-in");
  return {
    all: countSkills(skills),
    rows: skills.length,
    pluginCount: new Set(plugins.map((s) => s.plugin)).size,
    plugins: countUniqueSkills(plugins),
    builtIn: countUniqueSkills(builtIn),
    builtInAgents: AGENT_IDS.filter((id) =>
      builtIn.some((s) => s.agent === id),
    ),
    unused: countUnused(skills),
    nameOnly: cut.size,
  };
}

/**
 * The Skills headline: one count, the skills the person installed. Plugins
 * and built-in skills are not added to it or set beside it; each is listed
 * inside its own group below (blank-user test F14, 2026-12-07: "113 skills,
 * 8 plugins (195 skills inside), 13 built in" left no one sure which number
 * counted).
 */
export function skillsSplitLine(counts: SkillCounts): string {
  const n = counts.all.toLocaleString("en-US");
  return `${counts.all === 1 ? "1 skill" : `${n} skills`} you installed`;
}

/** One plugin as the Skills screen lists it: a row of its own, opening to its skills. */
export interface PluginRow {
  /** "name@marketplace", as Claude Code keys it. */
  key: string;
  name: string;
  /** The marketplace it came from. */
  from: string | null;
  /** Its skills, each once. */
  skills: number;
  /** Uses of its skills in 30 days; null when not measured. */
  uses30: number | null;
  /** What its skills add to every Claude Code message. */
  tokens: number;
  /** On unless every one of its skills is turned off. */
  on: boolean;
  rows: SkillView[];
}

/** Each plugin once, most tokens a message first. */
export function pluginRows(skills: readonly SkillView[]): PluginRow[] {
  const byKey = new Map<string, SkillView[]>();
  for (const skill of skills) {
    if (skill.source !== "plugin" || !skill.plugin) continue;
    const rows = byKey.get(skill.plugin);
    if (rows) rows.push(skill);
    else byKey.set(skill.plugin, [skill]);
  }
  return [...byKey.entries()]
    .map(([key, rows]): PluginRow => {
      const at = key.indexOf("@");
      const claude = rows.filter((s) => s.agent === "claude");
      return {
        key,
        name: at > 0 ? key.slice(0, at) : key,
        from: at > 0 ? key.slice(at + 1) : null,
        skills: countUniqueSkills(rows),
        uses30: rows.some((s) => s.uses30 === null)
          ? null
          : rows.reduce((sum, s) => sum + (s.uses30 ?? 0), 0),
        tokens: claude.reduce((sum, s) => sum + s.tokens, 0),
        on: rows.some(skillIsOn),
        rows,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
}

/**
 * The "Worth cleaning up" list: each open plugin card, costliest first as
 * the server ranks them, with its plugin and its one-line why.
 */
export function cleanupCards(
  findings: readonly Finding[],
  isOpen: (finding: Finding) => boolean,
): Finding[] {
  return findings.filter((f) => f.kind === "plugin-unused" && isOpen(f));
}
