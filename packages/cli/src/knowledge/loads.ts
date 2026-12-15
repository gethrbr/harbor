// Which agent reads which kind of file: the loading table.
//
// One table, so the scanner, its tests and any later reader agree on who loads
// what. A kind no agent Harbor knows reads (`.windsurfrules`) maps to
// nobody: it is still listed, and `loadedBy` stays empty.
//
// The table names every agent that reads a kind; `loadedBy` keeps only the agents
// found on this Mac, as the contract asks.

import { posix } from 'node:path';

import { AGENT_IDS, type AgentId, type SourceKind } from './contract.js';

export const LOADED_BY: Readonly<Record<SourceKind, readonly AgentId[]>> = {
  // Cursor reads CLAUDE.md beside AGENTS.md and its own rules.
  'claude-md': ['claude', 'cursor'],
  // Codex, Cursor, Copilot and OpenCode read AGENTS.md. Claude Code reads a repo's
  // AGENTS.md only where no CLAUDE.md wins over it: see `claudeReadsAgentsMd`, applied
  // per folder. Antigravity reads AGENTS.md and GEMINI.md by name, in every folder from
  // where it runs up to the repo's top (agy's `rules.md`): see `ANTIGRAVITY_RULE_NAMES`.
  'agents-md': ['codex', 'cursor', 'copilot', 'opencode', 'antigravity'],
  'cursor-rule': ['cursor'],
  cursorrules: ['cursor'],
  'copilot-instructions': ['copilot'],
  'copilot-path-instructions': ['copilot'],
  'gemini-md': ['gemini', 'antigravity'],
  'windsurf-rules': [],
  // `.agents/rules/*.md` in a repo, `~/.gemini/config/rules/*.md` and agy's own global files.
  'antigravity-rule': ['antigravity'],
  // Global files and memory reach their own agent only.
  'global-claude-md': ['claude'],
  'global-agents-md': ['codex'],
  'claude-memory': ['claude'],
  'codex-memory': ['codex'],
  // A skill's loaders depend on the root it sits in; see `skillLoaders`.
  skill: [],
  // Harbor's own rules reach every agent Harbor is wired into.
  harbor: [...AGENT_IDS],
};

/** The agents in `wanted` that were found on this Mac, in the contract's order. */
export function onlyFound(wanted: readonly AgentId[], found: readonly AgentId[]): AgentId[] {
  return AGENT_IDS.filter((agent) => wanted.includes(agent) && found.includes(agent));
}

/** Who loads a file of this kind, of the agents found on this Mac. */
export function loadedBy(kind: SourceKind, found: readonly AgentId[]): AgentId[] {
  return onlyFound(LOADED_BY[kind], found);
}

/**
 * Who loads one repo file, by its repo-relative path. Two CLAUDE.md files are
 * Claude Code's alone: `.claude/CLAUDE.md` and the personal `CLAUDE.local.md`,
 * which Cursor does not read. An AGENTS-kind file not named AGENTS.md
 * (`AGENTS.override.md`, a Codex fallback name) is Codex's alone. Every other file
 * goes by its kind.
 */
export function repoFileLoaders(rel: string, kind: SourceKind): readonly AgentId[] {
  if (/(?:^|\/)\.claude\/CLAUDE\.md$/.test(rel) || /(?:^|\/)CLAUDE\.local\.md$/.test(rel)) return ['claude'];
  if (kind === 'agents-md' && posix.basename(rel) !== 'AGENTS.md') return ['codex'];
  return LOADED_BY[kind];
}

/**
 * Who loads a skill, by the directory its root is named after: `.claude/skills`
 * is Claude's, `.codex/skills` Codex's, `.cursor/skills` Cursor's, and the shared
 * `.agents/skills` is read by Codex and Cursor. OpenCode reads its own
 * `.opencode/skill(s)` and also Claude's and the shared root (OpenCode 2.4,
 * `core/src/skill`), unless `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` is set.
 * Gemini CLI reads `.gemini/skills` and the shared root (its `Storage`, 0.40).
 * Antigravity reads the shared root too, its other spellings (`.agent`, `_agents`,
 * `_agent`) and `~/.gemini/config/skills` (agy's `skills.md`, `agy-customizations`).
 */
export function skillLoaders(root: SkillRoot): readonly AgentId[] {
  if (root === 'agents') return ['codex', 'cursor', 'opencode', 'gemini', 'antigravity'];
  if (root === 'claude') return ['claude', 'opencode'];
  if (root === 'home-agents') return ['opencode', 'gemini'];
  return [root];
}

/**
 * The folder a skill root is named after. `home-agents` is the shared user root,
 * `~/.agents/skills`, which Gemini CLI and OpenCode read (a repo's `.agents/skills` is `agents`).
 */
export type SkillRoot = 'claude' | 'codex' | 'cursor' | 'agents' | 'opencode' | 'gemini' | 'antigravity' | 'home-agents';

/**
 * The rules files Antigravity reads by name in each folder from where it runs up to the
 * repo's top, and in `~/.gemini` and `~/.gemini/config` for every project (agy's
 * `rules.md`). It reads both whatever Gemini CLI's own settings say.
 */
export const ANTIGRAVITY_RULE_NAMES: readonly string[] = ['GEMINI.md', 'AGENTS.md'];

/** The folders Antigravity calls a customization root in a repo: each holds its `rules/` and `skills/`. */
export const ANTIGRAVITY_ROOTS: readonly string[] = ['.agents', '.agent', '_agents', '_agent'];

/**
 * Whether Antigravity puts a `rules/*.md` file in every prompt: its frontmatter `trigger` is
 * `always_on`, or it names none. `model_decision`, `glob` and `manual` rules are read only
 * when the model, a matching file or the person picks them (agy's `agy-customizations`).
 */
export function antigravityAlwaysOn(text: string): boolean {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const trigger = front === null ? null : /^trigger:\s*["']?([\w-]+)["']?\s*$/m.exec(front[1] ?? '');
  return trigger === null || trigger[1] === 'always_on';
}

/**
 * Whether OpenCode reads a repo's CLAUDE.md: it reads `CLAUDE.md` only in a folder
 * that has no `AGENTS.md` (OpenCode 2.4, its rules walk), and not the `.claude/` or
 * `.local` variants.
 */
export function openCodeReadsClaudeMd(rel: string, repoFiles: ReadonlySet<string>): boolean {
  if (posix.basename(rel) !== 'CLAUDE.md' || /(?:^|\/)\.claude\/CLAUDE\.md$/.test(rel)) return false;
  const dir = posix.dirname(rel);
  return !repoFiles.has(dir === '.' ? 'AGENTS.md' : `${dir}/AGENTS.md`);
}

/** The kinds a repo's own rules files come in: the files a person edits for that repo's agents. */
export const REPO_RULES_KINDS: readonly SourceKind[] = [
  'claude-md',
  'agents-md',
  'cursor-rule',
  'cursorrules',
  'copilot-instructions',
  'copilot-path-instructions',
  'gemini-md',
  'windsurf-rules',
  'antigravity-rule',
];

/** Codex's override of AGENTS.md: in a repo folder and in the Codex folder, it is read in place of AGENTS.md. */
export const CODEX_OVERRIDE = 'AGENTS.override.md';

/**
 * Whether an override Codex finds replaces the AGENTS.md beside it. The two places
 * differ, as measured with `codex debug prompt-input` (Codex CLI 0.172.0, scratch
 * CODEX_HOME): in a repo folder any override wins, even an empty one, and that
 * folder then gives Codex nothing; in the Codex folder an override that is empty or
 * only whitespace is skipped and the global AGENTS.md is read.
 */
export function overrides(text: string, where: 'repo' | 'global'): boolean {
  return where === 'repo' || text.trim() !== '';
}

/** The files that make Claude Code read CLAUDE.md in a folder instead of its AGENTS.md. */
const CLAUDE_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'];

/**
 * Whether Claude Code reads a repo's AGENTS.md by itself, by its repo-relative path and
 * the repo's files. By default (Project instructions `claude-md-or-agents-md`) it reads
 * AGENTS.md only when there is no CLAUDE.md, `.claude/CLAUDE.md` or `CLAUDE.local.md` in
 * that folder or any folder above it; with one, it reads AGENTS.md only through an
 * `@AGENTS.md` import or a link, which the scanner adds on its own. Only the name
 * AGENTS.md: not AGENTS.override.md or a Codex fallback name. The global CLAUDE.md does
 * not count, and Codex's own global AGENTS.md is never a repo file, so it is not this.
 * Source: https://code.claude.com/docs/en/memory.md, "When Claude Code reads AGENTS.md".
 * Checked by hand on Claude Code 2.1.337 (`claude -p`, real repos): with AGENTS.md and
 * no CLAUDE.md, Claude answered from AGENTS.md; with a CLAUDE.md that does not import
 * it, Claude did not know a rule only AGENTS.md held. Only folders in the repo count.
 */
export function claudeReadsAgentsMd(rel: string, repoFiles: ReadonlySet<string>): boolean {
  if (posix.basename(rel) !== 'AGENTS.md') return false;
  let dir = posix.dirname(rel);
  for (;;) {
    const prefix = dir === '.' ? '' : `${dir}/`;
    if (CLAUDE_FILES.some((name) => repoFiles.has(`${prefix}${name}`))) return false;
    if (dir === '.') return true;
    dir = posix.dirname(dir);
  }
}
