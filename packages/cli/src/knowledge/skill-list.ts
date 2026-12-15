// The skill list each agent carries in every prompt: one row per skill it can pick.
//
// Claude Code's list follows its docs (code.claude.com/docs/en/skills.md, "Skill
// descriptions are cut short" and the frontmatter reference): a row is the skill's
// name with its `description` and `when_to_use`, the two together cut at 1,536
// characters; the whole list fits in 1% of the model's context window, every name
// always listed, and when it overflows the descriptions go first from the skills used
// least. A skill with `disable-model-invocation: true` is not in the list. Codex and
// Cursor rows are name and description, uncapped.
//
// A row's cost is the same estimate `context-budget.ts` uses (`indexCost`).

import { promises as fsp } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { indexCost } from '../context-budget.js';
import { readInside as readInsideShared } from '../read-inside.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';
import { resolveOpenCodePaths } from '../providers/opencode-paths.js';
import { SKILL_FILE } from '../providers/surfaces.js';
import type { ClaudeContext } from './builtin-skills.js';
import type { AgentId, KnowledgeRepo, SkillOverride } from './contract.js';
import { ANTIGRAVITY_ROOTS } from './loads.js';
import { antigravityRulesDir, globalFileRefusal, readInside, type MachinePaths } from './sources.js';

/** The most of `description` and `when_to_use` together that Claude Code lists per skill. */
export const CLAUDE_DESCRIPTION_CHARS = 1536;
/** The share of the context window Claude Code gives the skill list. */
export const CLAUDE_LIST_SHARE = 0.01;
/** Claude Code's context window: 1M when the model setting asks for it (`opus[1m]`), else 200k. */
export const CLAUDE_WINDOW = 200_000;
export const CLAUDE_WINDOW_1M = 1_000_000;

/** What a skill's frontmatter says about its row. */
export interface SkillMeta {
  readonly name: string;
  readonly description: string;
  readonly whenToUse: string;
  /** `disable-model-invocation: true`: only the person can call it, and it is not listed. */
  readonly modelInvocable: boolean;
  /** The first line with text after the frontmatter: Claude Code's description when there is none. */
  readonly firstLine: string;
}

/**
 * The frontmatter keys a row is made of. Not a YAML parser: top-level keys only, a
 * plain or quoted value on the key's line, or a `|` / `>` block of the lines indented
 * under it. Anything else reads as empty and never throws.
 */
export function readSkillMeta(content: string): SkillMeta {
  const text = content.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const firstLineFrom = (from: number): string => (lines.slice(from).find((line) => line.trim() !== '') ?? '').trim().slice(0, 4096);
  if ((lines[0] ?? '').trim() !== '---') {
    return { name: '', description: '', whenToUse: '', modelInvocable: true, firstLine: firstLineFrom(0) };
  }
  const end = lines.findIndex((line, at) => at > 0 && line.trim() === '---');
  const block = lines.slice(1, end < 0 ? lines.length : end);
  const value = (key: string): string => {
    const at = block.findIndex((line) => line.startsWith(`${key}:`));
    if (at < 0) return '';
    const own = (block[at] ?? '').slice(key.length + 1).trim();
    if (own === '' || /^[|>][+-]?$/.test(own)) {
      const body: string[] = [];
      for (const line of block.slice(at + 1)) {
        if (line.trim() !== '' && !/^\s/.test(line)) break;
        body.push(line.trim());
      }
      const joined = own.startsWith('|') ? body.join('\n') : body.filter((line) => line !== '').join(' ');
      return joined.trim();
    }
    const quoted = /^(["'])(.*)\1$/s.exec(own);
    return (quoted === null ? own : (quoted[2] ?? '')).trim();
  };
  return {
    name: value('name'),
    description: value('description'),
    whenToUse: value('when_to_use'),
    modelInvocable: value('disable-model-invocation').toLowerCase() !== 'true',
    firstLine: end < 0 ? '' : firstLineFrom(end + 1),
  };
}

/** A skill as it stands in one agent's list. */
export interface ListedSkill {
  readonly agent: AgentId;
  /** As the agent calls it: `pdf`, or `plugin:skill` for a Claude plugin skill. */
  readonly name: string;
  readonly source: 'user' | 'project' | 'plugin' | 'built-in';
  /** The SKILL.md; `built-in:<name>` for a skill Claude Code ships with. */
  readonly path: string;
  /** `plugin@marketplace`, for a plugin skill. */
  readonly plugin: string | null;
  /** The repo, for a skill only that repo's sessions list; else `null`. */
  readonly repoId: string | null;
  /** The row with its description, and with the name alone. */
  readonly fullTokens: number;
  readonly nameTokens: number;
  /**
   * Claude's `skillOverrides` value for it now, null when none is set. Undefined for
   * Codex and Cursor, which have no such setting.
   */
  readonly override?: SkillOverride | null;
}

/** A skill row with what it costs in the list as it was fitted. */
export interface PricedSkill extends ListedSkill {
  readonly tokens: number;
}

interface Root {
  readonly dir: string;
  /** The folder every read must stay inside. */
  readonly root: string;
  /** A further check on where a read may land (the home folder's credential folders). */
  readonly refuse?: (real: string, realRoot: string) => string | null;
  readonly source: ListedSkill['source'];
  readonly plugin: string | null;
  readonly repoId: string | null;
}

/** The skills in one root: `<name>/SKILL.md` or a flat `<name>.md`, each read only inside the root's folder. */
async function skillsIn(agent: AgentId, at: Root): Promise<ListedSkill[]> {
  let entries;
  try {
    entries = await fsp.readdir(at.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const found: ListedSkill[] = [];
  for (const entry of entries) {
    const flat = entry.name.endsWith('.md') && !entry.isDirectory();
    // Claude Code loads a skill only as a folder with a SKILL.md.
    if (flat && agent === 'claude') continue;
    const path = flat ? join(at.dir, entry.name) : join(at.dir, entry.name, SKILL_FILE);
    const read = await readInside(path, at.root, at.refuse);
    if (read.kind !== 'ok') continue;
    const parsed = readSkillMeta(read.text);
    // Claude Code lists a skill with no description under the first line of its text.
    const meta = agent === 'claude' && parsed.description === '' ? { ...parsed, description: parsed.firstLine } : parsed;
    // No description: Codex and Cursor cannot pick it, so it is not in their list (as in the part).
    if (meta.description === '') continue;
    if (agent === 'claude' && !meta.modelInvocable) continue;
    const own = meta.name || (flat ? basename(entry.name, '.md') : entry.name);
    const name = at.plugin === null ? own : `${at.plugin.split('@')[0] ?? at.plugin}:${own}`;
    const said =
      agent === 'claude'
        ? [meta.description, meta.whenToUse].filter((part) => part !== '').join(' ').slice(0, CLAUDE_DESCRIPTION_CHARS)
        : meta.description;
    found.push({
      agent,
      name,
      source: at.source,
      path,
      plugin: at.plugin,
      repoId: at.repoId,
      fullTokens: indexCost(name, said),
      nameTokens: indexCost(name, ''),
    });
  }
  return found;
}

/** Every root's skills, a name listed once: the first root that has it wins. */
async function listOf(agent: AgentId, roots: readonly Root[], taken: Set<string> = new Set()): Promise<ListedSkill[]> {
  const out: ListedSkill[] = [];
  for (const root of roots) {
    for (const skill of await skillsIn(agent, root)) {
      if (taken.has(skill.name)) continue;
      taken.add(skill.name);
      out.push(skill);
    }
  }
  return out;
}

/** Where an agent other than Claude Code finds skills: user folders, then repo folder names, first wins. */
interface OtherAgentRoots {
  /** Each user `skills` folder; every read stays inside the folder holding it. */
  readonly machine: readonly string[];
  /** Folders in a repo whose `skills` folder the agent lists (`.codex` for `.codex/skills`). */
  readonly repo: readonly string[];
}

/**
 * The skill folders Codex, Cursor, Gemini CLI, Antigravity and OpenCode list, matching the roots the
 * scan reads (`sources.ts`, `skillLoaders`). Null for Claude Code (its list is fitted to a
 * budget above) or an agent with no skills.
 */
function otherAgentRoots(agent: AgentId, paths: MachinePaths): OtherAgentRoots | null {
  const sharedUser = join(paths.home, '.agents', 'skills');
  if (agent === 'codex') return { machine: [join(paths.codexDir, 'skills')], repo: ['.codex', '.agents'] };
  if (agent === 'cursor') return { machine: [join(paths.cursorDir, 'skills')], repo: ['.cursor', '.agents'] };
  if (agent === 'gemini') {
    const geminiDir = paths.geminiDir ?? resolveGeminiPaths(paths.home, {}).geminiDir;
    return { machine: [join(geminiDir, 'skills'), sharedUser], repo: ['.gemini', '.agents'] };
  }
  if (agent === 'antigravity') {
    return { machine: [join(antigravityRulesDir(paths.home), 'config', 'skills')], repo: [...ANTIGRAVITY_ROOTS] };
  }
  // OpenCode also reads Claude Code's skill folders, but those rows are Claude Code's: listing
  // them again would show each such skill twice in the app. The scan's items still say that
  // OpenCode loads them, so the logos are right; only OpenCode's list cost leaves them out.
  if (agent === 'opencode') {
    return { machine: [resolveOpenCodePaths(paths.home).skillsDir, sharedUser], repo: ['.opencode', '.agents'] };
  }
  return null;
}

/** A JSON file's object, read inside `root`; `{}` when it is not there or not an object. */
async function jsonObject(path: string, root: string, maxBytes = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
  const read = await readInsideShared(path, root, { maxBytes });
  if (read.kind !== 'ok') return {};
  try {
    const parsed: unknown = JSON.parse(read.text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** `enabledPlugins` in one settings file: each plugin set to `true` or `false` there. */
function enabledIn(settings: Record<string, unknown>): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const field = settings['enabledPlugins'];
  if (field === null || typeof field !== 'object' || Array.isArray(field)) return out;
  for (const [key, on] of Object.entries(field as Record<string, unknown>)) if (typeof on === 'boolean') out.set(key, on);
  return out;
}

interface InstalledPlugin {
  readonly scope: string;
  readonly projectPath: string | null;
  readonly installPath: string;
}

/** Claude Code's record of installed plugins (`plugins/installed_plugins.json`, version 2). */
export async function installedPlugins(claudeDir: string): Promise<Map<string, InstalledPlugin[]>> {
  const file = await jsonObject(join(claudeDir, 'plugins', 'installed_plugins.json'), claudeDir);
  const out = new Map<string, InstalledPlugin[]>();
  const plugins = file['plugins'];
  if (plugins === null || typeof plugins !== 'object' || Array.isArray(plugins)) return out;
  for (const [key, list] of Object.entries(plugins as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const installs: InstalledPlugin[] = [];
    for (const each of list as unknown[]) {
      if (each === null || typeof each !== 'object') continue;
      const row = each as Record<string, unknown>;
      if (typeof row['installPath'] !== 'string') continue;
      installs.push({
        scope: typeof row['scope'] === 'string' ? row['scope'] : 'user',
        projectPath: typeof row['projectPath'] === 'string' ? row['projectPath'] : null,
        installPath: row['installPath'],
      });
    }
    out.set(key, installs);
  }
  return out;
}

/** The days a skill's uses are counted over. */
export const USE_DAYS = 30;

/**
 * Whether Claude Code's transcripts hold every skill use of the last `USE_DAYS` days,
 * so a count of 0 is a measured 0: Claude Code was first started before the window
 * (`firstStartTime` in its `.claude.json`), it keeps transcripts at least that long
 * (`cleanupPeriodDays`, 30 by default), and its transcripts folder can be read.
 * Anything it cannot tell counts as not covered.
 */
export async function claudeUsesCovered(
  claudeDir: string,
  claudeConfigFile: { path: string; root: string },
  transcripts: string,
  since: number
): Promise<boolean> {
  try {
    if (!(await fsp.stat(transcripts)).isDirectory()) return false;
  } catch {
    return false;
  }
  const kept = (await jsonObject(join(claudeDir, 'settings.json'), claudeDir))['cleanupPeriodDays'];
  if (kept !== undefined && (typeof kept !== 'number' || kept < USE_DAYS)) return false;
  const config = await jsonObject(claudeConfigFile.path, claudeConfigFile.root, 64 * 1024 * 1024);
  const first = config['firstStartTime'];
  const started = typeof first === 'string' ? Date.parse(first) : typeof first === 'number' ? first : Number.NaN;
  return Number.isFinite(started) && started <= since;
}

const OVERRIDES: ReadonlySet<string> = new Set<SkillOverride>(['on', 'name-only', 'user-invocable-only', 'off']);

/** `skillOverrides` in one settings file: each valid value by skill name. */
function overridesIn(settings: Record<string, unknown>): Map<string, SkillOverride> {
  const raw = settings['skillOverrides'];
  const out = new Map<string, SkillOverride>();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && OVERRIDES.has(value)) out.set(name, value as SkillOverride);
  }
  return out;
}

/**
 * A row as its override leaves it in the list: "name-only" keeps the name alone;
 * "off" and "user-invocable-only" keep it out of what the model sees, so it is
 * kept as a row that costs nothing (the app still sees the setting, and can undo it).
 */
function withOverride(row: ListedSkill, override: SkillOverride | null): ListedSkill {
  if (override === 'off' || override === 'user-invocable-only') return { ...row, override, fullTokens: 0, nameTokens: 0 };
  if (override === 'name-only') return { ...row, override, fullTokens: row.nameTokens };
  return { ...row, override };
}

/**
 * The tokens Claude Code gives its skill list: 1% of its model's window. The window
 * `/context` measured wins; without one, a `[1m]` model setting means 1M, else 200k.
 */
export async function claudeListBudget(claudeDir: string, measuredWindow: number | null = null): Promise<number> {
  return Math.floor((measuredWindow ?? (await claudeWindow(claudeDir))) * CLAUDE_LIST_SHARE);
}

/** The `model` in Claude Code's user settings.json, or null for the default. */
export async function claudeModel(claudeDir: string): Promise<string | null> {
  const model = (await jsonObject(join(claudeDir, 'settings.json'), claudeDir))['model'];
  return typeof model === 'string' && model.trim() !== '' ? model.trim() : null;
}

/** The window Claude Code's model setting asks for. */
async function claudeWindow(claudeDir: string): Promise<number> {
  const settings = await jsonObject(join(claudeDir, 'settings.json'), claudeDir);
  const model = settings['model'];
  return typeof model === 'string' && /\[1m\]\s*$/i.test(model) ? CLAUDE_WINDOW_1M : CLAUDE_WINDOW;
}

/**
 * Fits rows into `budget` tokens the way Claude Code does: every name stays; while the
 * list is over, the description goes from the skill used least (`uses`, unknown as 0;
 * among equals, the one listed last). `spent` is what the list already holds.
 */
export function fitList(
  rows: readonly ListedSkill[],
  budget: number,
  uses: (skill: ListedSkill) => number = () => 0,
  spent = 0
): PricedSkill[] {
  const priced = rows.map((row) => ({ ...row, tokens: row.fullTokens }));
  let total = spent + priced.reduce((sum, row) => sum + row.tokens, 0);
  const order = priced
    .map((row, at) => ({ row, at, used: uses(row) }))
    .sort((a, b) => a.used - b.used || b.at - a.at);
  for (const { row } of order) {
    if (total <= budget) break;
    total -= row.tokens - row.nameTokens;
    row.tokens = row.nameTokens;
  }
  return priced;
}

/** Each agent's skill rows: those every session lists (`repoId: null`) and those one repo adds. */
export interface SkillLists {
  /** Claude's skill list budget in tokens; null when Claude Code is not scanned. */
  readonly claudeBudget: number | null;
  /** Rows by agent, then by repo id (`''` for the rows every session lists). */
  readonly rows: PricedSkill[];
  /** The list's cost for an agent in a repo; `null` when it lists nothing. */
  readonly cost: (agent: AgentId, repoId: string) => number | null;
}

/**
 * The skill list of every agent found, in every repo. Claude's rows every session
 * lists (its own skills, plugins on for every project) are fitted first; a repo's own
 * rows (its skills, plugins it turns on) fill what budget is left, so the rows of one
 * agent in one repo always add up to that repo's "Skills list" part.
 */
export async function skillLists(
  agents: readonly AgentId[],
  repos: readonly KnowledgeRepo[],
  paths: MachinePaths,
  uses: (skill: ListedSkill) => number = () => 0,
  context: ClaudeContext | null = null
): Promise<SkillLists> {
  const builtIns = context?.skills ?? [];
  const { claudeDir } = paths;
  let claudeBudget: number | null = null;
  const rows: PricedSkill[] = [];
  const machineCost = new Map<AgentId, number>();
  const repoCost = new Map<string, number>();
  const listed = new Set<AgentId>();
  const key = (agent: AgentId, repoId: string): string => `${agent}\u0000${repoId}`;

  for (const agent of agents) {
    if (agent === 'claude') {
      const budget = await claudeListBudget(claudeDir, context?.window ?? null);
      claudeBudget = budget;
      const installed = await installedPlugins(claudeDir);
      const userSettings = await jsonObject(join(claudeDir, 'settings.json'), claudeDir);
      const userOn = enabledIn(userSettings);
      const userOverrides = overridesIn(userSettings);
      // `skillOverrides` (user settings.json, then a project's settings.json and settings.local.json,
      // the later winning) applies to user and project skills. Claude Code ignores it for a plugin
      // skill under every key form (checked in a scratch home on 2.1.337), so a plugin row carries none. A project
      // setting for a user skill is not followed: the user rows are fitted once for every repo.
      const claudeList = async (roots: readonly Root[], taken: Set<string>, overrides: Map<string, SkillOverride>): Promise<ListedSkill[]> =>
        (await listOf('claude', roots, taken)).map((row) =>
          row.source === 'plugin' ? { ...row, override: null } : withOverride(row, overrides.get(row.name) ?? null)
        );
      // Built-in skills: priced by Claude Code itself (`builtin-skills.ts`), taken first from the budget.
      const shipped: PricedSkill[] = builtIns.map((skill) => ({
        agent: 'claude',
        name: skill.name,
        source: 'built-in',
        path: `built-in:${skill.name}`,
        plugin: null,
        repoId: null,
        fullTokens: skill.tokens,
        nameTokens: skill.tokens,
        tokens: skill.tokens,
        override: userOverrides.get(skill.name) ?? null,
      }));
      const shippedCost = shipped.reduce((sum, row) => sum + row.tokens, 0);
      rows.push(...shipped);
      if (shipped.length > 0) listed.add('claude');
      const pluginRoot = (plugin: string, repo: KnowledgeRepo | null): Root | null => {
        const installs = installed.get(plugin) ?? [];
        const install =
          (repo === null ? undefined : installs.find((each) => each.projectPath === repo.path)) ??
          installs.find((each) => each.scope === 'user') ??
          installs[0];
        if (install === undefined) return null;
        return { dir: join(install.installPath, 'skills'), root: claudeDir, source: 'plugin', plugin, repoId: repo?.id ?? null };
      };
      // A user skill may be a link into the home folder (a dotfiles checkout): read as the global CLAUDE.md is.
      const machineRoots: Root[] = [
        { dir: join(claudeDir, 'skills'), root: paths.home, refuse: globalFileRefusal, source: 'user', plugin: null, repoId: null },
      ];
      for (const [plugin, on] of [...userOn].sort()) {
        const root = on ? pluginRoot(plugin, null) : null;
        if (root !== null) machineRoots.push(root);
      }
      const machineTaken = new Set<string>(builtIns.map((skill) => skill.name));
      const machine = fitList(await claudeList(machineRoots, machineTaken, userOverrides), budget, uses, shippedCost);
      rows.push(...machine);
      const spent = shippedCost + machine.reduce((sum, row) => sum + row.tokens, 0);
      machineCost.set('claude', spent);
      if (machine.length > 0) listed.add('claude');
      for (const repo of repos) {
        const projectOn = new Map(userOn);
        const projectOverrides = new Map(userOverrides);
        for (const file of ['settings.json', 'settings.local.json']) {
          const settings = await jsonObject(join(repo.path, '.claude', file), repo.path);
          for (const [plugin, on] of enabledIn(settings)) projectOn.set(plugin, on);
          for (const [name, value] of overridesIn(settings)) projectOverrides.set(name, value);
        }
        const repoRoots: Root[] = [{ dir: join(repo.path, '.claude', 'skills'), root: repo.path, source: 'project', plugin: null, repoId: repo.id }];
        for (const [plugin, on] of [...projectOn].sort()) {
          if (!on || userOn.get(plugin) === true) continue;
          const root = pluginRoot(plugin, repo);
          if (root !== null) repoRoots.push(root);
        }
        const own = fitList(await claudeList(repoRoots, new Set(machineTaken), projectOverrides), budget, uses, spent);
        rows.push(...own);
        repoCost.set(key('claude', repo.id), own.reduce((sum, row) => sum + row.tokens, 0));
      }
      continue;
    }
    const where = otherAgentRoots(agent, paths);
    if (where === null) continue;
    const machineTaken = new Set<string>();
    const machine = (
      await listOf(
        agent,
        where.machine.map((dir) => ({ dir, root: dirname(dir), source: 'user' as const, plugin: null, repoId: null })),
        machineTaken
      )
    ).map((row) => ({ ...row, tokens: row.fullTokens }));
    rows.push(...machine);
    machineCost.set(agent, machine.reduce((sum, row) => sum + row.tokens, 0));
    if (machine.length > 0) listed.add(agent);
    for (const repo of repos) {
      const own = (
        await listOf(
          agent,
          where.repo.map((dir) => ({ dir: join(repo.path, dir, 'skills'), root: repo.path, source: 'project' as const, plugin: null, repoId: repo.id })),
          new Set(machineTaken)
        )
      ).map((row) => ({ ...row, tokens: row.fullTokens }));
      rows.push(...own);
      repoCost.set(key(agent, repo.id), own.reduce((sum, row) => sum + row.tokens, 0));
    }
  }

  return {
    claudeBudget,
    rows,
    cost: (agent, repoId) => {
      const own = repoCost.get(key(agent, repoId)) ?? 0;
      if (!listed.has(agent) && own === 0) return null;
      return (machineCost.get(agent) ?? 0) + own;
    },
  };
}
