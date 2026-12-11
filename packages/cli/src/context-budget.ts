// What this machine pays for on every turn, before anybody types anything.
//
// Skills, agent definitions, MCP tool schemas and agent files all add tokens to
// every turn. Every number here is read off this machine's own disk; what a
// model does with a skill is invisible from here and is never guessed at.
//
// The dash rule: a line that cannot be measured renders ` - `, never `0`. An MCP
// server's tool descriptions cost tokens but cannot be read without connecting,
// so servers are counted and their cost is a dash with the reason attached.
//
// `measuredTokens` is a floor, not a total. Callers must render it as such
// wherever any line is unmeasured, as `renderContext` does.

import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { distinctServers, readAgentInventory } from './agent-inventory.js';
import { parseManifest } from './documents/manifest.js';
import { findManifestFile, readManifestFile } from './documents/manifest-file.js';
import { resolveCodexPaths } from './providers/codex.js';
import { detectAgents, type AgentPresence } from './providers/detect.js';
import {
  AGENT_ROOT,
  REPO_AGENT_DIR,
  SKILL_FILE,
  resolveRepoSkillRoots,
  resolveSkillRoots,
} from './providers/surfaces.js';

/**
 * Who put this in the budget.
 *
 * `harbor` is what a manifest claims; `other-tool` is what another installer's
 * directory proves; `nobody` is the residue, such as a file someone dropped in a
 * home directory.
 *
 * An owner is never guessed from a filename. Only two things are evidence: our
 * manifest, and the directory another installer owns.
 */
export type Owner = 'harbor' | 'other-tool' | 'nobody';

/** One line of the meter. */
export interface BudgetLine {
  readonly id:
    | 'skills'
    | 'skills-dark'
    | 'agents'
    | 'agent-files'
    | 'mcp'
    | 'injected';
  readonly label: string;
  /** How many things - skills, servers, files. `null` when even that is unknown. */
  readonly count: number | null;
  /** Estimated tokens charged on every turn, or `null` when unmeasurable. */
  readonly tokens: number | null;
  /** Present iff `tokens` is `null` - WHY it is a dash. Rendered in its place. */
  readonly unmeasured?: string;
  /** `4 servers, 2 of them ours` - the line's own sentence, when it has one. */
  readonly note?: string;
}

/** One discoverable skill, and what its index row costs. */
export interface SkillEntry {
  readonly name: string;
  /** The absolute file. Support reads it; nothing keys on it. */
  readonly path: string;
  readonly owner: Owner;
  /** Estimated tokens this skill adds to the system prompt on every turn. */
  readonly tokens: number;
  /**
   * No `description` in its frontmatter: it costs a row and can never be
   * chosen. Such a row looks cheap only because there is nothing to read, so an
   * agent cannot tell when the skill applies.
   */
  readonly undiscoverable: boolean;
  /**
   * How many agent roots hold a copy of this skill. One entry stands for all of
   * them, because a session with one agent is charged for one copy, not one per
   * root.
   *
   * Copies are collapsed on `(name, owner)`, never on `name` alone. Ownership is
   * evidence per copy: a skill that is ours in the home root and unowned in the
   * checkout is two findings.
   */
  readonly copies: number;
}

export interface ContextBudget {
  readonly lines: readonly BudgetLine[];
  /**
   * The sum of the lines we could measure.
   *
   * A floor. `unmeasuredLines > 0` means the real number is larger by an
   * amount nobody on this machine can compute, and every renderer must say so.
   */
  readonly measuredTokens: number;
  readonly unmeasuredLines: number;
  readonly skills: readonly SkillEntry[];
  readonly ownership: Record<Owner, number>;
  /** How many skills carry no `description` - see `SkillEntry.undiscoverable`. */
  readonly undiscoverable: number;
}

/**
 * Rule of thumb, not a tokenizer: about 4 characters per token. Every surface
 * that prints it says `~`.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * What one skill costs just by existing.
 *
 * The body is not in the always-on budget; the frontmatter is. An agent reads
 * `name` and `description` for every skill on every turn and opens the body only
 * for the one it picks, so a large and a small skill cost the same per turn.
 *
 * `INDEX_ROW_OVERHEAD` is the scaffolding around the two values: separators,
 * the path, quoting.
 */
const INDEX_ROW_OVERHEAD = 6;

export function indexCost(name: string, description: string): number {
  return estimateTokens(name) + estimateTokens(description) + INDEX_ROW_OVERHEAD;
}

/**
 * `name` and `description` out of a `SKILL.md`'s YAML frontmatter.
 *
 * Deliberately not a YAML parser: the two keys are plain scalars at the top of
 * the file, and a parser could fail on a file an agent reads fine. A file with
 * no frontmatter yields empty strings and never throws.
 */
export function readFrontmatter(content: string): {
  name: string;
  description: string;
} {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith('---')) return { name: '', description: '' };
  const end = trimmed.indexOf('\n---', 3);
  const block = end === -1 ? trimmed : trimmed.slice(0, end);

  const scalar = (key: string): string => {
    const match = block.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
    // Group 1 is optional to the type-checker even though the pattern makes
    // it unconditional: under `noUncheckedIndexedAccess` `match[1]` is
    // `string | undefined`.
    return unquoted(match?.[1] ?? '');
  };

  return { name: scalar('name'), description: scalar('description') };
}

/**
 * One frontmatter value as YAML reads it, the same way as the backend's
 * `frontmatterOf`. A double-quoted value has its escapes read (Harbor writes
 * `"it's \"x\""` for a description holding both quotes); a single-quoted one
 * turns `''` back into `'`. Anything else has its outer quotes dropped.
 */
function unquoted(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // A YAML escape JSON lacks (`\x41`): read it as before, quotes dropped.
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value.replace(/^["']|["']$/g, '');
}

/**
 * Every skill file under one root.
 *
 * Both layouts are read: the standard `<name>/SKILL.md`, and the flat
 * `~/.claude/skills/<slug>.md` form. Counting only the standard would undercount.
 */
async function skillsUnder(dir: string, owner: Owner): Promise<SkillEntry[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return [];

  const found: SkillEntry[] = [];
  for (const entry of entries) {
    const path = entry.isDirectory()
      ? join(dir, entry.name, SKILL_FILE)
      : join(dir, entry.name);
    if (!entry.isDirectory() && !entry.name.endsWith('.md')) continue;

    const content = await fsp.readFile(path, 'utf8').catch(() => null);
    if (content === null) continue;

    const { name, description } = readFrontmatter(content);
    found.push({
      // The directory (or filename) is the discovery key, and the standard says
      // `name` must equal it - so a disagreement is the file's problem, not the
      // meter's. We report what the agent will index it under.
      name: entry.isDirectory() ? entry.name : basename(entry.name, '.md'),
      path,
      owner,
      tokens: indexCost(name || entry.name, description),
      undiscoverable: description.trim().length === 0,
      copies: 1,
    });
  }
  return found;
}

/**
 * Which files in a root our manifest claims. The manifest is the only evidence
 * that a file is ours.
 */
async function ourFiles(dir: string): Promise<Set<string>> {
  const raw = await readManifestFile(dir);
  if (raw === null) return new Set();
  return new Set(parseManifest(raw).files);
}

/**
 * Where another installer keeps its skills.
 *
 * A skill under `~/.claude/plugins/` was put there by the plugin machinery, which
 * is another installer, so it counts as evidence of ownership just as our
 * manifest does. Anything outside both is `nobody`.
 */
const PLUGIN_DIR = 'plugins';

export async function pluginSkillRoots(claudeDir: string): Promise<string[]> {
  const root = join(claudeDir, PLUGIN_DIR);
  const found: string[] = [];

  // Two levels: `plugins/<plugin>/skills` and `plugins/marketplaces/<repo>/skills`
  // both exist on a real install, and neither is worth a recursive walk of a
  // directory that also holds caches and git checkouts.
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (entries === null) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'skills') {
        found.push(join(dir, entry.name));
        continue;
      }
      if (depth > 0) await walk(join(dir, entry.name), depth - 1);
    }
  };

  await walk(root, 2);
  return found;
}

/** Every `.md` in an agent-definitions directory, costed like a skill row. */
async function agentDefinitions(dir: string): Promise<number[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return [];

  const costs: number[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() || !entry.name.endsWith('.md')) continue;
    const content = await fsp.readFile(join(dir, entry.name), 'utf8').catch(() => null);
    if (content === null) continue;
    const { name, description } = readFrontmatter(content);
    costs.push(indexCost(name || entry.name, description));
  }
  return costs;
}

/** The whole file, because an agent file is read in full on every turn. */
async function wholeFileTokens(path: string): Promise<number | null> {
  const content = await fsp.readFile(path, 'utf8').catch(() => null);
  return content === null ? null : estimateTokens(content);
}

/**
 * How many MCP servers this machine is wired to: the same count `harbor scan` prints.
 *
 * Servers, never tools: `tools/list` is what costs tokens and it lives on the far
 * end of a connection, so the cost line is a dash.
 *
 * Both commands share one reader (`agent-inventory.ts`). A file it cannot parse
 * contributes nothing here; `scan` names it.
 */
async function countMcpServers(home: string, repoPath: string | null): Promise<number> {
  const { servers } = await readAgentInventory({ home, repoPath });
  return distinctServers(servers).length;
}

/**
 * Fold the copies of one skill into one entry.
 *
 * An inventory is a set of skills, not of files, so a skill held in several roots
 * is named once.
 *
 * `tokens` is the max across the copies, not the sum: the floor for one turn is
 * the dearest copy.
 *
 * `undiscoverable` survives only if every copy lacks a description, since one
 * selectable copy makes the skill selectable.
 */
export function collapseCopies(skills: readonly SkillEntry[]): SkillEntry[] {
  const byKey = new Map<string, SkillEntry>();
  for (const skill of skills) {
    const key = `${skill.name}\u0000${skill.owner}`;
    const seen = byKey.get(key);
    if (seen === undefined) {
      byKey.set(key, skill);
      continue;
    }
    byKey.set(key, {
      ...seen,
      tokens: Math.max(seen.tokens, skill.tokens),
      undiscoverable: seen.undiscoverable && skill.undiscoverable,
      copies: seen.copies + skill.copies,
    });
  }
  return Array.from(byKey.values());
}

export interface ContextBudgetOptions {
  readonly home?: string;
  /** The checkout the user is standing in, so its lane counts too. `null` = none. */
  readonly repoPath?: string | null;
  readonly agents?: AgentPresence;
}

/**
 * Measure the always-on budget on this machine.
 *
 * Home and repo are both read, because a session inside a checkout pays for
 * `~/.claude/skills`, `<repo>/.claude/skills` and both `CLAUDE.md` files.
 */
export async function measureContext(
  options: ContextBudgetOptions = {}
): Promise<ContextBudget> {
  const home = options.home ?? homedir();
  const repoPath = options.repoPath ?? null;
  const present = options.agents ?? (await detectAgents(home));
  const claudeDir = AGENT_ROOT.claude(home);

  const found: SkillEntry[] = [];

  for (const root of await resolveSkillRoots(home, present)) {
    const ours = await ourFiles(root.dir);
    for (const skill of await skillsUnder(root.dir, 'nobody')) {
      // The manifest records root-relative paths, in both layouts.
      const rel = skill.path.slice(root.dir.length + 1);
      found.push(ours.has(rel) ? { ...skill, owner: 'harbor' } : skill);
    }
  }

  if (repoPath) {
    for (const root of await resolveRepoSkillRoots(repoPath, { home, agents: present })) {
      // The repo lane marks ownership per skill DIRECTORY, not per root - see
      // `resolveRepoSkillRoots`. So the claim is checked one level down.
      for (const skill of await skillsUnder(root.dir, 'nobody')) {
        const marked = (await findManifestFile(join(root.dir, skill.name))) !== null;
        found.push(marked ? { ...skill, owner: 'harbor' } : skill);
      }
    }
  }

  for (const pluginRoot of await pluginSkillRoots(claudeDir)) {
    found.push(...(await skillsUnder(pluginRoot, 'other-tool')));
  }

  const agentCosts = [
    ...(await agentDefinitions(join(claudeDir, 'agents'))),
    ...(repoPath
      ? await agentDefinitions(join(repoPath, REPO_AGENT_DIR.claude, 'agents'))
      : []),
  ];

  const agentFilePaths = [
    join(claudeDir, 'CLAUDE.md'),
    join(resolveCodexPaths(home).codexDir, 'AGENTS.md'),
    ...(repoPath ? [join(repoPath, 'CLAUDE.md'), join(repoPath, 'AGENTS.md')] : []),
  ];
  const agentFileTokens: number[] = [];
  for (const path of agentFilePaths) {
    const tokens = await wholeFileTokens(path);
    if (tokens !== null) agentFileTokens.push(tokens);
  }

  const mcpServers = await countMcpServers(home, repoPath);

  // Collapse before anything is counted or priced, so every number below is
  // derived from the same array.
  const skills = collapseCopies(found);
  const indexed = skills.filter((skill) => !skill.undiscoverable);
  const undiscoverable = skills.length - indexed.length;

  // Over the indexed subset, because that is what the line it annotates counts.
  const ownership: Record<Owner, number> = {
    harbor: indexed.filter((s) => s.owner === 'harbor').length,
    'other-tool': indexed.filter((s) => s.owner === 'other-tool').length,
    nobody: indexed.filter((s) => s.owner === 'nobody').length,
  };

  const lines: BudgetLine[] = [
    {
      id: 'skills',
      label: 'skills index',
      // Only discoverable skills are counted and priced here. A file with no
      // frontmatter is not offered to the model, and we cannot price what we
      // cannot confirm is loaded, so it is counted on its own line.
      count: indexed.length,
      tokens: indexed.reduce((sum, skill) => sum + skill.tokens, 0),
      note: `${ownership.harbor} managed by harbor · ${ownership.nobody} unowned · ${ownership['other-tool']} from other tools`,
    },
    {
      id: 'skills-dark',
      label: 'skill files not indexed',
      count: undiscoverable,
      // `null`, and `0` would be the lie in BOTH directions. These files
      // are in a skills root and have no `description`, so an agent has nothing
      // to select them by - but whether a given reader charges a row for them
      // anyway is that reader's business and not visible from disk. `0` would
      // claim we checked and they are free; a number would claim we checked and
      // they are not.
      tokens: null,
      unmeasured:
        undiscoverable > 0
          ? 'no description: nothing can select them, and nothing here can price them'
          : 'none',
    },
    {
      id: 'agents',
      label: 'agent definitions',
      count: agentCosts.length,
      tokens: agentCosts.reduce((sum, cost) => sum + cost, 0),
    },
    {
      id: 'agent-files',
      label: 'agent files',
      count: agentFileTokens.length,
      tokens: agentFileTokens.reduce((sum, cost) => sum + cost, 0),
    },
    {
      id: 'mcp',
      label: 'MCP tools',
      count: mcpServers,
      tokens: null,
      unmeasured:
        'tool descriptions live on the server: connect to price them',
      note: `${mcpServers} server${mcpServers === 1 ? '' : 's'} configured`,
    },
    {
      id: 'injected',
      label: 'injected context',
      // `null`, not `0`. Harbor's own `<prior_knowledge>` block is real tokens
      // on the turns it fires and nothing on the turns it does not, and that is a
      // per-session fact with no file on disk to read. Printing our own line as
      // free while counting every other line's would be the least credible number on
      // the screen.
      count: null,
      tokens: null,
      unmeasured: 'varies per session: no on-disk record to read',
    },
  ];

  return {
    lines,
    measuredTokens: lines.reduce((sum, line) => sum + (line.tokens ?? 0), 0),
    unmeasuredLines: lines.filter((line) => line.tokens === null).length,
    skills,
    ownership,
    undiscoverable,
  };
}
