// Where "Give" writes a rule for one agent: the rules file that agent reads
// in each project and in every project, whether it is there yet or not.
//
// The server picks a file the agent already reads first; this list is for an
// agent that reads none, so Give makes the file instead of keeping a copy of
// the rule anywhere the person cannot see. In a project, Claude Code reads
// CLAUDE.md, Gemini CLI its context file (GEMINI.md, or AGENTS.md when its
// `context.fileName` names it), and the rest AGENTS.md at the root. For every
// project: `~/.claude/CLAUDE.md`, Codex's `AGENTS.md`, Gemini's `GEMINI.md`,
// OpenCode's `AGENTS.md` and Antigravity's `~/.gemini/GEMINI.md`; Cursor and
// Copilot keep no such file.

import { join } from 'node:path';

import { GEMINI_DEFAULT_CONTEXT } from './agent-settings.js';
import type { AgentId, GiveFile, KnowledgeRepo } from './contract.js';

/** The agents' own folders, as the scan resolved them. */
export interface GiveFolders {
  readonly claudeDir: string;
  readonly codexDir: string;
  readonly geminiDir: string;
  readonly openCodeConfigDir: string;
  /** `~/.gemini`, where Antigravity reads its global GEMINI.md (`antigravityRulesDir`). */
  readonly antigravityDir: string;
}

const AGENTS_MD = 'AGENTS.md';

/** The file Gemini CLI reads by these context names: AGENTS.md when it is one of them, so one file serves both. */
function geminiName(names: readonly string[]): string {
  if (names.includes(AGENTS_MD)) return AGENTS_MD;
  return names[0] ?? GEMINI_DEFAULT_CONTEXT;
}

/** The name `agent` reads at a project's root. */
function repoName(agent: AgentId, geminiNames: readonly string[]): string {
  if (agent === 'claude') return 'CLAUDE.md';
  if (agent === 'gemini') return geminiName(geminiNames);
  return AGENTS_MD;
}

/** The file `agent` reads in every project, or null when it keeps none. */
function globalPath(agent: AgentId, folders: GiveFolders, geminiNames: readonly string[]): string | null {
  if (agent === 'claude') return join(folders.claudeDir, 'CLAUDE.md');
  if (agent === 'codex') return join(folders.codexDir, AGENTS_MD);
  if (agent === 'opencode') return join(folders.openCodeConfigDir, AGENTS_MD);
  if (agent === 'gemini') return join(folders.geminiDir, geminiName(geminiNames));
  // Antigravity reads `~/.gemini/GEMINI.md` whatever Gemini's settings say; never its `config/` folder.
  if (agent === 'antigravity') return join(folders.antigravityDir, GEMINI_DEFAULT_CONTEXT);
  return null;
}

/**
 * Every agent's give file, per project and for every project. `geminiNamesOf`
 * is Gemini's context names in a repo (its own settings win), and
 * `geminiUserNames` the user's.
 */
export function giveFilesOf(
  agents: readonly AgentId[],
  repos: readonly KnowledgeRepo[],
  folders: GiveFolders,
  geminiUserNames: readonly string[],
  geminiNamesOf: ReadonlyMap<string, readonly string[]>
): GiveFile[] {
  const out: GiveFile[] = [];
  for (const agent of agents) {
    const home = globalPath(agent, folders, geminiUserNames);
    if (home !== null) out.push({ agent, repoId: null, path: home });
    for (const repo of repos) {
      const names = geminiNamesOf.get(repo.id) ?? geminiUserNames;
      out.push({ agent, repoId: repo.id, path: join(repo.path, repoName(agent, names)) });
    }
  }
  return out;
}
