// What each agent loads before the person types, per repo and per file.
//
// Built from `context-budget.ts`'s own measures (`estimateTokens`, the skill index
// cost) and `agent-inventory.ts`'s MCP reader. A whole rules file is charged in
// full; a skill is charged its index row; Claude's memory is charged its
// MEMORY.md index, the first 200 lines, which is what a session loads. Claude
// Code's MCP tool lists are read from what its newest session in the repo was
// sent (`mcp-sent.ts`), one part per server; with no such transcript, and for the
// other agents, whose transcripts do not record their tool lists, they are on the
// far end of a connection: listed as `measured: false`, never guessed. A part is
// listed only when its file is there.
//
// Every file is read through `readInside`, as the scanner reads them: only a
// regular file, under the size cap, whose real path is inside its own folder (the
// repo for a repo's files, the home folder for the global files, the agent's
// folder for memory and skills). A cloned repo's link to `/dev/zero`, a huge
// file or a file elsewhere on the Mac drops that part instead of hanging the scan.

import { promises as fsp } from 'node:fs';
import { join, relative } from 'node:path';

import { readAgentInventory, type McpServerFound } from '../agent-inventory.js';
import { estimateTokens } from '../context-budget.js';
import { realOf } from '../read-inside.js';
import type { AgentId, ContextCost, ContextPart, KnowledgeRepo } from './contract.js';
import { codexSettings } from './codex-config.js';
import { ANTIGRAVITY_ROOTS, ANTIGRAVITY_RULE_NAMES, antigravityAlwaysOn, CODEX_OVERRIDE, overrides } from './loads.js';
import { claudeMcpSent, serverLabel, type McpServerSent } from './mcp-sent.js';
import { skillLists, type SkillLists } from './skill-list.js';
import {
  antigravityRulesDir,
  CLAUDE_MEMORY_INDEX,
  CODEX_MEMORY_SUMMARY,
  globalFileRefusal,
  readInside,
  repoImportOpener,
  walkImports,
  type ImportedText,
  type MachinePaths,
} from './sources.js';

/** How much of MEMORY.md Claude Code loads into a session. */
const MEMORY_INDEX_LINES = 200;

type Refuse = (real: string, realRoot: string) => string | null;

async function readText(path: string, root: string, refuse?: Refuse): Promise<string | null> {
  const found = await readInside(path, root, refuse);
  return found.kind === 'ok' ? found.text : null;
}

/**
 * A file's tokens: from its text, or for a file too big to read, from its size on
 * disk (about 4 bytes a token), so the biggest cost a person has still shows. Null
 * when it is not there, not text, or not ours to read.
 */
async function fileTokens(path: string, root: string, refuse?: Refuse): Promise<{ tokens: number; text: string | null } | null> {
  const found = await readInside(path, root, refuse);
  if (found.kind === 'ok') return { tokens: estimateTokens(found.text), text: found.text };
  if (found.kind === 'too-big') return { tokens: Math.ceil(found.bytes / 4), text: null };
  return null;
}

async function filePart(label: string, path: string, root: string, refuse?: Refuse): Promise<ContextPart[]> {
  const found = await fileTokens(path, root, refuse);
  return found === null ? [] : [{ label, path, tokens: found.tokens, measured: true }];
}

/**
 * The one AGENTS file Codex reads in `dir`. In the Codex folder: AGENTS.override.md when it
 * has text (`overrides`), else AGENTS.md. In a repo: the first of AGENTS.override.md,
 * AGENTS.md and the fallback names that is there, even an empty one.
 */
async function codexAgentsPart(
  prefix: string,
  dir: string,
  root: string,
  where: 'repo' | 'global',
  fallbacks: readonly string[] = [],
  refuse?: Refuse
): Promise<ContextPart[]> {
  const names = where === 'repo' ? [CODEX_OVERRIDE, 'AGENTS.md', ...fallbacks] : [CODEX_OVERRIDE, 'AGENTS.md'];
  for (const name of names) {
    const path = join(dir, name);
    const found = await fileTokens(path, root, refuse);
    // A too-big override is taken as having text: it is there and not empty.
    if (found === null || (name === CODEX_OVERRIDE && found.text !== null && !overrides(found.text, where))) continue;
    return [{ label: `${prefix}${name}`, path, tokens: found.tokens, measured: true }];
  }
  return [];
}

/** `.cursor/rules` files that apply to every prompt (`alwaysApply: true`), and `.cursorrules`. */
async function cursorRulesParts(repoPath: string): Promise<ContextPart[]> {
  const dir = join(repoPath, '.cursor', 'rules');
  let tokens = 0;
  let any = false;
  const walk = async (at: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) await walk(path, depth - 1);
        continue;
      }
      if (!/\.mdc?$/.test(entry.name)) continue;
      const text = await readText(path, repoPath);
      if (text === null || !/^alwaysApply:\s*true\s*$/m.test(text.split(/\n---\s*\n/)[0] ?? '')) continue;
      any = true;
      tokens += estimateTokens(text);
    }
  };
  await walk(dir, 3);
  return [
    ...(any ? [{ label: '.cursor/rules', path: dir, tokens, measured: true }] : []),
    ...(await filePart('.cursorrules', join(repoPath, '.cursorrules'), repoPath)),
  ];
}

/**
 * Antigravity's rule files at a repo's top, `<root>/rules/*.md` in each of its customization
 * roots (`.agents` and its other spellings), charged whole as one part. A rule whose
 * frontmatter `trigger` is not `always_on` is read only when the model or the person picks
 * it, so it is not charged.
 */
async function antigravityRulesParts(repoPath: string): Promise<ContextPart[]> {
  const out: ContextPart[] = [];
  for (const root of ANTIGRAVITY_ROOTS) {
    const dir = join(repoPath, root, 'rules');
    let names: string[];
    try {
      names = (await fsp.readdir(dir)).filter((name) => name.endsWith('.md')).sort();
    } catch {
      continue;
    }
    let tokens = 0;
    let any = false;
    for (const name of names) {
      const text = await readText(join(dir, name), repoPath);
      if (text === null || !antigravityAlwaysOn(text)) continue;
      any = true;
      tokens += estimateTokens(text);
    }
    if (any) out.push({ label: `${root}/rules`, path: dir, tokens, measured: true });
  }
  return out;
}

/** The CLAUDE.md files Claude Code loads at a repo's top on every message (its first three parts). */
const CLAUDE_ROOTS = [['CLAUDE.md'], ['.claude', 'CLAUDE.md'], ['CLAUDE.local.md']] as const;

/**
 * What the repo's top CLAUDE.md files import, as Claude Code loads it on every message:
 * one part per file, each once, to its hop limit (`walkImports`). An import from outside
 * the repo counts only where the person said yes to it in Claude Code (`externalImports`),
 * as the scanner reads it. Claude Code alone follows imports, so no other agent gets these.
 */
async function claudeImportParts(repoPath: string, home: string, externalImports: boolean): Promise<ContextPart[]> {
  const realRoot = (await realOf(repoPath)) ?? repoPath;
  const roots: { path: string; content: string }[] = [];
  for (const rest of CLAUDE_ROOTS) {
    const path = join(repoPath, ...rest);
    const text = await readText(path, repoPath);
    if (text !== null) roots.push({ path, content: text });
  }
  const reached = await walkImports(roots, home, repoImportOpener(repoPath, realRoot, home, externalImports));
  return reached.map((file) => importPart(file, home, repoPath));
}

/** One imported file as a part: shown by its path in the repo, else in the home folder. */
function importPart(file: ImportedText, home: string, repoPath: string | null): ContextPart {
  const inRepo = repoPath === null ? '..' : relative(repoPath, file.path);
  const inHome = relative(home, file.path);
  const shown = !inRepo.startsWith('..') ? inRepo : !inHome.startsWith('..') ? `~/${inHome}` : file.path;
  return { label: `Imported: ${shown}`, path: file.path, tokens: estimateTokens(file.text), measured: true };
}

/**
 * What the global CLAUDE.md imports, as Claude Code loads it in every project: read as the
 * global file is (markdown in the home folder, outside the credential folders). It is the
 * person's own file, so Claude Code asks no project's yes for these.
 */
async function globalImportParts(claudeDir: string, home: string): Promise<ContextPart[]> {
  const path = join(claudeDir, 'CLAUDE.md');
  const text = await readText(path, home, globalFileRefusal);
  if (text === null) return [];
  const open = async (target: string): Promise<ImportedText | null> => {
    const found = await readText(target, home, globalFileRefusal);
    return found === null ? null : { path: target, text: found };
  };
  return (await walkImports([{ path, content: text }], home, open)).map((file) => importPart(file, home, null));
}

const MCP_PART: ContextPart = { label: 'MCP tool lists', path: null, tokens: null, measured: false };

function mcpPart(servers: readonly McpServerFound[], agent: AgentId, repoPath: string): ContextPart[] {
  const reaches = servers.some(
    (server) => server.agent === agent && server.enabled && (server.scope !== 'project' || server.project === repoPath)
  );
  return reaches ? [MCP_PART] : [];
}

/**
 * Each server Claude Code's newest session here was sent, as a measured part. None sent is no
 * part. A label is a part's key on the screen, so two servers that read the same keep their
 * own names.
 */
function mcpSentParts(sent: readonly McpServerSent[]): ContextPart[] {
  const labels = sent.map((server) => serverLabel(server.server));
  return sent.map((server, index) => ({
    label: `${labels.indexOf(labels[index]!) === labels.lastIndexOf(labels[index]!) ? labels[index] : server.server} tools`,
    path: null,
    tokens: Math.ceil(server.chars / 4),
    measured: true,
  }));
}

/** Every agent found, in every repo: what it loads on each prompt. */
export async function contextCosts(
  agents: readonly AgentId[],
  repos: readonly KnowledgeRepo[],
  paths: MachinePaths,
  claudeProjectOf: (repo: KnowledgeRepo) => string,
  lists?: SkillLists,
  /** Whether Claude Code loads a CLAUDE.md import from outside this repo (`externalImportsApproved`). */
  externalImports: (repoPath: string) => boolean = () => false
): Promise<ContextCost[]> {
  const out: ContextCost[] = [];
  const { home, claudeDir, codexDir, cursorDir } = paths;
  const skills = lists ?? (await skillLists(agents, repos, paths));
  /** The agent's skill list in this repo, as one part (see `skill-list.ts`). */
  const skillsPart = (agent: AgentId, repoId: string, shownPath: string): ContextPart[] => {
    const tokens = skills.cost(agent, repoId);
    return tokens === null ? [] : [{ label: 'Skills list', path: shownPath, tokens, measured: true }];
  };
  const { memories: codexMemoriesOn, fallbackNames } = await codexSettings(codexDir);
  /** The global CLAUDE.md's imports, read once for every repo. */
  let globalImports: ContextPart[] | undefined;
  for (const repo of repos) {
    const repoPath = repo.path;
    const inRepo = (label: string, ...rest: string[]): Promise<ContextPart[]> => filePart(label, join(repoPath, ...rest), repoPath);
    const { servers } = await readAgentInventory({ home, repoPath, codexDir });
    for (const agent of agents) {
      const parts: ContextPart[] = [];
      if (agent === 'claude') {
        parts.push(...(await inRepo('CLAUDE.md', 'CLAUDE.md')));
        parts.push(...(await inRepo('.claude/CLAUDE.md', '.claude', 'CLAUDE.md')));
        parts.push(...(await inRepo('CLAUDE.local.md', 'CLAUDE.local.md')));
        parts.push(...(await claudeImportParts(repoPath, home, externalImports(repoPath))));
        const memoryDir = join(claudeDir, 'projects', claudeProjectOf(repo), 'memory');
        const index = await readText(join(memoryDir, CLAUDE_MEMORY_INDEX), claudeDir);
        if (index !== null) {
          const loaded = index.split('\n').slice(0, MEMORY_INDEX_LINES).join('\n');
          parts.push({ label: 'Claude memory', path: memoryDir, tokens: estimateTokens(loaded), measured: true });
        }
        parts.push(...(await filePart('Your global CLAUDE.md', join(claudeDir, 'CLAUDE.md'), home, globalFileRefusal)));
        // A file both this project and the global file import is loaded, and counted, once.
        globalImports ??= await globalImportParts(claudeDir, home);
        parts.push(...globalImports.filter((part) => !parts.some((own) => own.path === part.path)));
        const sent = await claudeMcpSent(join(claudeDir, 'projects', claudeProjectOf(repo)));
        parts.push(...(sent === null ? mcpPart(servers, agent, repoPath) : mcpSentParts(sent)));
        parts.push(...skillsPart(agent, repo.id, join(claudeDir, 'skills')));
      } else if (agent === 'codex') {
        parts.push(...(await codexAgentsPart('', repoPath, repoPath, 'repo', fallbackNames)));
        parts.push(...(await codexAgentsPart('Your global ', codexDir, home, 'global', [], globalFileRefusal)));
        // Of Codex's memory, only the summary goes into every session, and only with `[features] memories` on.
        if (codexMemoriesOn) parts.push(...(await filePart('Codex memory', join(codexDir, 'memories', CODEX_MEMORY_SUMMARY), codexDir)));
        parts.push(...mcpPart(servers, agent, repoPath));
        parts.push(...skillsPart(agent, repo.id, join(codexDir, 'skills')));
      } else if (agent === 'cursor') {
        parts.push(...(await inRepo('CLAUDE.md', 'CLAUDE.md')));
        parts.push(...(await inRepo('AGENTS.md', 'AGENTS.md')));
        parts.push(...(await cursorRulesParts(repoPath)));
        parts.push(...mcpPart(servers, agent, repoPath));
        parts.push(...skillsPart(agent, repo.id, join(cursorDir, 'skills')));
      } else if (agent === 'antigravity') {
        // At the repo's top: AGENTS.md, GEMINI.md and `.agents/rules/*.md`; then its global files.
        for (const name of ANTIGRAVITY_RULE_NAMES) parts.push(...(await inRepo(name, name)));
        parts.push(...(await antigravityRulesParts(repoPath)));
        const agyDir = antigravityRulesDir(home);
        for (const name of ANTIGRAVITY_RULE_NAMES) {
          parts.push(...(await filePart(`Your global ${name}`, join(agyDir, name), home, globalFileRefusal)));
        }
        parts.push(...skillsPart(agent, repo.id, join(agyDir, 'config', 'skills')));
      } else {
        parts.push(...(await inRepo('AGENTS.md', 'AGENTS.md')));
        parts.push(...(await inRepo('copilot-instructions.md', '.github', 'copilot-instructions.md')));
        parts.push(...mcpPart(servers, agent, repoPath));
      }
      if (parts.length > 0) out.push({ agent, repoId: repo.id, parts });
    }
  }
  return out;
}
