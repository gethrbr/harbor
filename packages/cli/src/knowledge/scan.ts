// The scanner: everything the agents on this Mac know, as one `KnowledgeSnapshot`.
//
// Reads only. Every path derives from `home` and the environment, read at call
// time, so a test hands it a scratch home and nothing real is touched.

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';

import { resolveCodexPaths } from '../providers/codex.js';
import { resolveCursorPaths } from '../providers/cursor.js';
import { detectAgents, type AgentPresence } from '../providers/detect.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';
import { resolveOpenCodePaths } from '../providers/opencode-paths.js';
import { transcriptRoots } from '../transcripts.js';
import { geminiRepoContextNames, geminiUserContextNames, openCodeInstructionsAt } from './agent-settings.js';
import { findBroken, type BrokenSource } from './broken.js';
import { claudeContextOf, type ClaudeContextSource } from './builtin-skills.js';
import { codexSettings } from './codex-config.js';
import { AGENT_IDS, type AgentId, type KnowledgeItem, type KnowledgeSnapshot, type SkillUse, type SourceKind, type UnreadFile } from './contract.js';
import { contextCosts } from './cost.js';
import { claudeProjectSlug, discover, repoOfCwd, type Discovery } from './discover.js';
import { giveFilesOf } from './give-files.js';
import { readHiddenProjects, type HiddenProject } from './hidden-projects.js';
import { commandHistory, historyCachePath } from './history.js';
import { onlyFound, REPO_RULES_KINDS } from './loads.js';
import { codexNestedFiles } from './nested.js';
import { claudeModel, claudeUsesCovered, skillLists, type ListedSkill } from './skill-list.js';
import { countTurns, skillSourceCosts } from './skill-sources.js';
import {
  externalImportsApproved,
  antigravityRulesDir,
  machineSources,
  repoSources,
  settleImports,
  type MachinePaths,
  type RepoAgentFiles,
  type SkillFile,
  type SkippedSource,
  type SourceFile,
} from './sources.js';
import { codexSummaryRules, codexTaskGroups, itemId, normalizeText, noteTitle, splitRules, type SplitRule } from './split.js';
import { findStale } from './stale.js';

/** The window for past sessions and broken rules. */
export const SCAN_DAYS = 30;

export interface ScanKnowledgeOptions {
  /** Defaults to the home folder at call time. */
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  /** Overrides agent detection (tests). */
  readonly agents?: AgentPresence;
  /** Repos under these folders are left out. Defaults to the temp folders, where scratch copies live. */
  readonly skipUnder?: readonly string[];
  /**
   * Where the parsed transcripts are cached between scans; `null` keeps no cache.
   * Defaults to a file under the Harbor data folder (`HARBOR_HOME`), read at call time.
   */
  readonly historyCache?: string | null;
  /**
   * Claude Code's built-in skills and its model's window: `'probe'` asks the installed Claude
   * Code (`builtin-skills.ts`), an answer is taken as given, and none (the default) lists no
   * built-in skill and takes the window from the `[1m]` rule. Only `harbor knowledge` probes.
   */
  readonly claudeContext?: ClaudeContextSource;
  /**
   * Repos the person took out of Harbor, left out of the whole snapshot. Defaults to
   * `hidden-projects.json` in the Harbor data folder (`HARBOR_HOME`), read at call time.
   */
  readonly hidden?: readonly HiddenProject[];
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function defaultSkipUnder(): string[] {
  return [...new Set(['/tmp', '/private/tmp', tmpdir(), real(tmpdir())])];
}

/**
 * A memory note is one item, its title; Codex memory one per entry in its own layout;
 * any other file one item per rule.
 */
function fileRules(file: SourceFile): SplitRule[] {
  if (file.note === true) {
    const title = noteTitle(file.content);
    return title === null ? [] : [{ ...title, body: file.content }];
  }
  if (file.codexMemory === 'summary') return codexSummaryRules(file.content);
  if (file.codexMemory === 'task-groups') return codexTaskGroups(file.content);
  return splitRules(file.content, file.skipLinkRows === true ? { skipLinkRows: true } : {});
}

/** A Claude memory note's kind and whether its index reaches it; nothing for any other file. */
function memoryFields(file: SourceFile): Pick<KnowledgeItem, 'memoryType' | 'indexed'> {
  const note = file.memoryNote;
  if (note === undefined) return {};
  return { ...(note.type === null ? {} : { memoryType: note.type }), indexed: note.indexed };
}

/**
 * Each item of a file, with the text its forbids are read from: the whole note or block,
 * else the item's own text, after its heading for the first item under one ("### Never
 * `npx`" is a rule too, and its runs count against the item a person sees first under it).
 * The whole file goes along, where a rule may name the tool to use instead.
 */
function fileItems(file: SourceFile, found: readonly AgentId[]): BrokenSource[] {
  const seen = new Map<string, number>();
  let lastHeading: string | null = null;
  return fileRules(file).map((rule) => {
    const first = itemId(file.path, rule.text);
    const occurrence = (seen.get(first) ?? 0) + 1;
    seen.set(first, occurrence);
    const underNewHeading = rule.body === undefined && rule.heading !== null && rule.heading !== lastHeading;
    lastHeading = rule.heading;
    const text = rule.body ?? (underNewHeading ? `# ${rule.heading}\n\n${rule.text}` : rule.text);
    return {
      item: {
        id: occurrence === 1 ? first : itemId(file.path, rule.text, occurrence),
        text: rule.text,
        source: { kind: file.kind, path: file.path, line: rule.line, ...(rule.endLine === undefined ? {} : { endLine: rule.endLine }) },
        repoId: file.repoId,
        loadedBy: onlyFound(file.loaders, found),
        heading: rule.heading,
        writtenAt: file.writtenAt,
        ...(file.addedAt === undefined ? {} : { addedAt: file.addedAt }),
        ...(file.importedBy === undefined ? {} : { importedBy: [...file.importedBy] }),
        ...memoryFields(file),
      },
      text,
      context: file.content,
    };
  });
}

function skillItem(skill: SkillFile, found: readonly AgentId[]): KnowledgeItem {
  const text = normalizeText(skill.description === '' ? skill.name : `${skill.name}: ${skill.description}`);
  return {
    id: itemId(skill.path, text),
    text,
    source: { kind: 'skill', path: skill.path, line: null },
    repoId: skill.repoId,
    loadedBy: onlyFound(skill.loaders, found),
    heading: null,
    writtenAt: skill.writtenAt,
  };
}

/** Past this, a file's text is left out of `files`: the app does not offer to edit it. */
export const MAX_SNAPSHOT_FILE_BYTES = 64 * 1024;

/**
 * The files Harbor may offer to edit: a repo's rules files, the global CLAUDE.md and
 * AGENTS.md, Claude memory notes and their MEMORY.md, and Codex's memory summary and
 * MEMORY.md. Deleting a note needs its text (to bring it back) and its index (to drop its link).
 */
const EDITABLE: ReadonlySet<SourceKind> = new Set<SourceKind>([
  ...REPO_RULES_KINDS,
  'global-claude-md',
  'global-agents-md',
  'claude-memory',
  'codex-memory',
]);

/** Every file Harbor may offer to edit, whole, once each, for the app's file-edit diffs. */
function snapshotFiles(files: readonly SourceFile[], home: string): { path: string; text: string }[] {
  const seen = new Set<string>();
  const out: { path: string; text: string }[] = [];
  // Antigravity's own `~/.gemini/config` is its settings folder, which Harbor never writes:
  // only the global files right in `~/.gemini` are offered to edit.
  const agyDir = antigravityRulesDir(home);
  for (const file of files) {
    if (!EDITABLE.has(file.kind)) continue;
    if (file.kind === 'antigravity-rule' && file.repoId === null && dirname(file.path) !== agyDir) continue;
    if (seen.has(file.path) || Buffer.byteLength(file.content, 'utf8') > MAX_SNAPSHOT_FILE_BYTES) continue;
    seen.add(file.path);
    out.push({ path: file.path, text: file.content });
  }
  return out;
}

/**
 * The whole SKILL.md of every listed skill with a file, once each: plain UTF-8 text
 * up to the snapshot's cap. A built-in skill has none; one that cannot be read is left out.
 */
async function skillFileTexts(rows: readonly { source: string; path: string }[]): Promise<{ path: string; text: string }[]> {
  const seen = new Set<string>();
  const out: { path: string; text: string }[] = [];
  for (const row of rows) {
    if (row.source === 'built-in' || !isAbsolute(row.path) || seen.has(row.path)) continue;
    seen.add(row.path);
    const raw = await readFile(row.path).catch(() => null);
    if (raw === null || raw.byteLength > MAX_SNAPSHOT_FILE_BYTES || raw.includes(0)) continue;
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) continue;
    out.push({ path: row.path, text });
  }
  return out;
}

/** The files found but not read as text, once each, for the snapshot. Links out of their folder stay local. */
function unreadFiles(skipped: readonly SkippedSource[]): UnreadFile[] {
  const seen = new Set<string>();
  const out: UnreadFile[] = [];
  for (const skip of skipped) {
    if (skip.unread === undefined || seen.has(skip.path)) continue;
    seen.add(skip.path);
    out.push({ path: skip.path, reason: skip.unread, bytes: skip.bytes ?? null });
  }
  return out;
}

/** A skill row's `realPath`, when a link on the way makes its SKILL.md's real path differ from `path`. */
function realPathOf(row: { source: SkillUse['source']; path: string }): { realPath?: string } {
  if (row.source === 'built-in') return {};
  const realPath = real(row.path);
  return realPath === row.path ? {} : { realPath };
}

/**
 * Every item, each file read once, with the text its forbids are read from. A line repeated in a
 * file is one item per time it appears. A plugin's skills are rows in the skill list
 * (`skillLists`), not items: the plugin rewrites them on every update, so a finding on one is not
 * the person's to fix there. The Skills screen reads their description from `skillFiles`.
 */
function itemSources(files: readonly SourceFile[], skills: readonly SkillFile[], found: readonly AgentId[]): BrokenSource[] {
  const read = new Set<string>();
  const once = files.filter((file) => (read.has(file.path) ? false : (read.add(file.path), true)));
  return [
    ...once.flatMap((file) => fileItems(file, found)),
    ...skills.map((skill) => skillItem(skill, found)).map((item) => ({ item, text: item.text })),
  ];
}

export async function scanKnowledge(options: ScanKnowledgeOptions = {}): Promise<KnowledgeSnapshot> {
  return (await scanKnowledgeReport(options)).snapshot;
}

export interface KnowledgeScanReport {
  readonly snapshot: KnowledgeSnapshot;
  /** Files found but not read: links out of their repo or agent folder. Never sent. */
  readonly skipped: SkippedSource[];
}

/** Claude Code's folder: `CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
function claudeDirOf(env: NodeJS.ProcessEnv, home: string): string {
  const configDir = env['CLAUDE_CONFIG_DIR']?.trim();
  return configDir ? (env['CLAUDE_CONFIG_DIR'] as string) : join(home, '.claude');
}

/** The repos, found the way the scan finds them: the hidden ones left out, as in the snapshot. */
async function discoverFor(options: ScanKnowledgeOptions, env: NodeJS.ProcessEnv, home: string, now: Date): Promise<Discovery> {
  return discover({
    home,
    claudeDir: claudeDirOf(env, home),
    roots: transcriptRoots(env, home),
    now: now.getTime(),
    days: SCAN_DAYS,
    skipUnder: options.skipUnder ?? defaultSkipUnder(),
    hidden: options.hidden ?? (await readHiddenProjects()),
  });
}

/**
 * The repos the scan reads (`harbor projects` lists them): `repos` with the ids the
 * snapshot gives them, and `hiddenPaths`, the repos found but left out because the
 * person hid them.
 */
export async function discoverProjects(options: ScanKnowledgeOptions = {}): Promise<Discovery> {
  return discoverFor(options, options.env ?? process.env, real(options.home ?? homedir()), options.now ?? new Date());
}

/** The snapshot, with the files the scan would not read and why. */
export async function scanKnowledgeReport(options: ScanKnowledgeOptions = {}): Promise<KnowledgeScanReport> {
  const env = options.env ?? process.env;
  const home = real(options.home ?? homedir());
  const now = options.now ?? new Date();
  const presence = options.agents ?? (await detectAgents(home));
  const agents = AGENT_IDS.filter((agent) => presence[agent]);
  const roots = transcriptRoots(env, home);
  const configDirSet = Boolean(env['CLAUDE_CONFIG_DIR']?.trim());
  const claudeDir = claudeDirOf(env, home);
  const paths: MachinePaths = {
    home,
    claudeDir,
    codexDir: resolveCodexPaths(home).codexDir,
    cursorDir: resolveCursorPaths(home).cursorDir,
    // From the scan's own `env`, as Claude's folder is, so a test's `env: {}` never reads this Mac's.
    geminiDir: resolveGeminiPaths(home, env).geminiDir,
  };
  // What Gemini's and OpenCode's own settings say they read (`agent-settings.ts`).
  const agentFiles: RepoAgentFiles = {
    geminiNames: await geminiUserContextNames(paths.geminiDir ?? resolveGeminiPaths(home, env).geminiDir),
    openCodeInstructions: await openCodeInstructionsAt(resolveOpenCodePaths(home, env).configDir),
  };

  const found = await discoverFor(options, env, home, now);
  const repoIdByPath = new Map(found.repos.map((repo) => [repo.path, repo.id]));

  const read: SourceFile[] = [];
  const skills: SkillFile[] = [];
  const skipped: SkippedSource[] = [];
  const { fallbackNames, docMaxBytes } = await codexSettings(paths.codexDir);
  const claudeConfigFile = configDirSet
    ? { path: join(claudeDir, '.claude.json'), root: claudeDir }
    : { path: join(home, '.claude.json'), root: home };
  // Claude Code loads a CLAUDE.md import from outside the project only once the person said yes there.
  const approved = await externalImportsApproved(claudeConfigFile);
  for (const repo of found.repos) {
    const sources = await repoSources(repo, home, fallbackNames, approved.has(repo.path), agentFiles);
    read.push(...sources.files);
    skills.push(...sources.skills);
    skipped.push(...sources.skipped);
  }
  const machine = await machineSources({ ...paths, ...agentFiles }, (project) => {
    const path = found.claudeProjects.get(project);
    return path === undefined ? null : (repoIdByPath.get(path) ?? null);
  });
  // A hidden repo's Claude memory folder is left out with the repo.
  const hiddenMemory = [...found.hiddenClaudeProjects].map((project) => join(claudeDir, 'projects', project) + sep);
  const shown = (path: string): boolean => !hiddenMemory.some((dir) => path.startsWith(dir));
  read.push(...machine.files.filter((file) => shown(file.path)));
  // A file only Antigravity reads is left out when Antigravity is not on this Mac (or not scanned).
  const forAgents = agents.includes('antigravity') ? read : read.filter((file) => file.kind !== 'antigravity-rule');
  // A file read through another repo's import is that file, listed once (see `settleImports`).
  const files = settleImports(forAgents);
  skills.push(...machine.skills);
  skipped.push(...machine.skipped.filter((source) => shown(source.path)));

  const cachePath = options.historyCache === undefined ? historyCachePath() : options.historyCache;
  // Without `node:sqlite`, OpenCode is asked about the repos found (`readOpenCodeHistory`).
  const history = await commandHistory(
    { ...roots, opencodeFolders: found.repos.map((repo) => repo.path) },
    now.getTime() - SCAN_DAYS * 24 * 60 * 60_000,
    { cachePath }
  );
  const nested = codexNestedFiles(found.repos, history.codexFolders);
  const sources = itemSources(files, skills, agents).map((source) => ({ ...source, item: nested(source.item) }));
  const items = sources.map(({ item }) => item);
  const broken = await findBroken({
    history,
    sources,
    repos: found.repos,
    claudeProjectsDir: join(claudeDir, 'projects'),
    claudeProjects: found.claudeProjects,
    roots,
    days: SCAN_DAYS,
    now: now.getTime(),
    cachePath,
  });
  const { repoFacts, stale } = findStale(items, found.repos);
  // Claude's skill uses come from its transcripts; a count is a measured one only when they cover the window.
  const usesCovered = await claudeUsesCovered(
    claudeDir,
    claudeConfigFile,
    roots.claude,
    now.getTime() - SCAN_DAYS * 24 * 60 * 60_000
  );
  // A skill every session lists counts every use; a repo's own skill only the uses in that repo (or a worktree of it).
  const repoPathOf = new Map(found.repos.map((repo) => [repo.id, repo.path]));
  const usedIn = new Map<string, string | null>();
  const repoOfUse = (cwd: string | null): string | null => {
    if (cwd === null) return null;
    if (!usedIn.has(cwd)) usedIn.set(cwd, repoOfCwd(cwd));
    return usedIn.get(cwd) ?? null;
  };
  const usesOf = (skill: ListedSkill): number | null => {
    if (skill.agent !== 'claude' || !usesCovered) return null;
    const repoPath = skill.repoId === null ? null : (repoPathOf.get(skill.repoId) ?? null);
    return history.skillUses.filter((use) => use.name === skill.name && (repoPath === null || repoOfUse(use.cwd) === repoPath)).length;
  };
  const claudeContext = agents.includes('claude') ? await claudeContextOf(options.claudeContext, await claudeModel(claudeDir)) : null;
  const lists = await skillLists(agents, found.repos, paths, (skill) => usesOf(skill) ?? 0, claudeContext);
  const context = await contextCosts(agents, found.repos, paths, (repo) => claudeProjectSlug(repo.path), lists, (repoPath) =>
    approved.has(repoPath)
  );
  const skillRows: SkillUse[] = lists.rows.map((row) => ({
    agent: row.agent,
    name: row.name,
    source: row.source,
    path: row.path,
    ...realPathOf(row),
    plugin: row.plugin,
    repoId: row.repoId,
    tokens: row.tokens,
    uses30: usesOf(row),
    ...(row.override === undefined ? {} : { override: row.override }),
    // Fitted to its name alone: Claude Code dropped the description (a `name-only` override is priced that way already).
    ...(row.agent === 'claude' && row.tokens < row.fullTokens ? { descriptionCut: true } : {}),
  }));
  // Claude Code's turns and chats in the window where a person worked, all and per repo,
  // with what it reads before every message there, to weigh each skill source.
  const skillSources = agents.includes('claude')
    ? skillSourceCosts(
        skillRows,
        countTurns({
          turns: history.claudeTurns,
          chats: history.claudeChats,
          repoIdOf: (cwd) => {
            const repoPath = repoOfUse(cwd);
            return repoPath === null ? null : (repoIdByPath.get(repoPath) ?? null);
          },
          home,
          skipUnder: options.skipUnder ?? defaultSkipUnder(),
          readByRepo: new Map(
            context
              .filter((cost) => cost.agent === 'claude')
              .map((cost) => [cost.repoId, cost.parts.reduce((sum, part) => sum + (part.measured ? (part.tokens ?? 0) : 0), 0)])
          ),
        })
      )
    : null;

  // Where Give writes for an agent that reads no file of a project yet.
  const geminiUserNames = agentFiles.geminiNames ?? [];
  const geminiNamesOf = new Map<string, readonly string[]>();
  if (agents.includes('gemini')) {
    for (const repo of found.repos) geminiNamesOf.set(repo.id, await geminiRepoContextNames(repo.path, geminiUserNames));
  }
  const giveFiles = giveFilesOf(
    agents,
    found.repos,
    {
      claudeDir,
      codexDir: paths.codexDir,
      geminiDir: paths.geminiDir ?? resolveGeminiPaths(home, env).geminiDir,
      openCodeConfigDir: resolveOpenCodePaths(home, env).configDir,
      antigravityDir: antigravityRulesDir(home),
    },
    geminiUserNames,
    geminiNamesOf
  );

  const snapshot: KnowledgeSnapshot = {
    version: 1,
    takenAt: now.toISOString(),
    agents,
    repos: found.repos,
    items,
    broken,
    stale,
    repoFacts,
    context,
    sessions: found.sessions,
    files: snapshotFiles(files, home),
    skills: skillRows,
    skillFiles: await skillFileTexts(skillRows),
    ...(lists.claudeBudget === null ? {} : { skillListBudget: lists.claudeBudget }),
    ...(agents.includes('codex') ? { codexDocMaxBytes: docMaxBytes } : {}),
    giveFiles,
    skipped: unreadFiles(skipped),
    ...(skillSources === null ? {} : { skillSources }),
  };
  return { snapshot, skipped };
}
