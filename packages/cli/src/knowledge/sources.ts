// The files the scanner reads: rules files in each repo's working tree, and the
// machine-wide files (global CLAUDE.md and AGENTS.md, Claude and Codex memory,
// skills). Read only; nothing here writes.
//
// Working tree, not `HEAD`: what an agent loads is the file on disk, committed or
// not, so `git ls-files --cached --others --exclude-standard` lists the files and
// `.gitignore` keeps `node_modules` and build output out. There is no file cap.
//
// Every read follows links to the real file and reads it only when that file is
// inside the folder it was found in: the repo for a repo's files, the agent's own
// folder for machine files. A cloned repo can make CLAUDE.md a link to any file on
// the Mac, such as a private key, and that file must never reach the snapshot.

import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { readFrontmatter } from '../context-budget.js';
import { readInside as readInsideShared, realOf, type InsideRead } from '../read-inside.js';
import { EXCLUDED_PATH } from '../rules-import.js';

export type { InsideRead };
import type { AgentId, MemoryType, SourceKind } from './contract.js';
import {
  GEMINI_DEFAULT_CONTEXT,
  geminiRepoContextNames,
  globRegExp,
  hasGlob,
  instructionMatches,
  isInstructionUrl,
  openCodeRepoInstructions,
} from './agent-settings.js';
import { codexSettings } from './codex-config.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';
import { resolveOpenCodePaths } from '../providers/opencode-paths.js';
import {
  ANTIGRAVITY_RULE_NAMES,
  claudeReadsAgentsMd,
  CODEX_OVERRIDE,
  LOADED_BY,
  openCodeReadsClaudeMd,
  overrides,
  repoFileLoaders,
  skillLoaders,
} from './loads.js';
import { linkedNotes, noteMemoryType, wikiLinks } from './split.js';
import { repoTree } from './tree.js';

/** A file past this is a document, not a rules file, and is not read. */
export const MAX_SOURCE_BYTES = 256 * 1024;

export interface SourceFile {
  readonly kind: SourceKind;
  /** Absolute. */
  readonly path: string;
  readonly repoId: string | null;
  /** Every agent that reads it, before the list is cut to the agents on this Mac. */
  readonly loaders: readonly AgentId[];
  readonly content: string;
  readonly writtenAt: string | null;
  /** When the file was made (its birth time); absent where the file system keeps none. */
  readonly addedAt?: string;
  /** A memory index: its rows that only link to another note are not rules. */
  readonly skipLinkRows?: boolean;
  /** A memory note: one rule, its title, not one per bullet. */
  readonly note?: boolean;
  /** A Claude memory note: its frontmatter kind, and whether its folder's MEMORY.md reaches it (`memoryIndexed`). */
  readonly memoryNote?: { readonly type: MemoryType | null; readonly indexed: boolean };
  /** Codex memory: its `memory_summary.md` or its `MEMORY.md` handbook, each read in its own layout (see `split.ts`). */
  readonly codexMemory?: 'summary' | 'task-groups';
  /**
   * A file outside the repo that the repo's CLAUDE.md imports: read here for `repoId` until
   * `settleImports` gives it to the repo that holds it, or keeps it here when no repo does.
   */
  readonly imported?: boolean;
  /** Other repos whose CLAUDE.md imports this file: Claude Code reads it there too (no other agent follows imports). */
  readonly importedBy?: readonly string[];
}

export interface SkillFile {
  readonly path: string;
  readonly repoId: string | null;
  readonly loaders: readonly AgentId[];
  readonly name: string;
  readonly description: string;
  readonly writtenAt: string | null;
}

/** A file the scanner did not read, and why, in plain words. */
export interface SkippedSource {
  readonly path: string;
  readonly reason: string;
  /** Set when the file is there but its text could not be used; these go in the snapshot. */
  readonly unread?: 'not-text' | 'too-big';
  /** Its size on disk, for a file too big to read. */
  readonly bytes?: number;
}

export const POINTS_OUTSIDE_REPO = 'points outside the repo';
export const POINTS_OUTSIDE_AGENT = "points outside the agent's folder";
export const POINTS_OUTSIDE_HOME = 'points outside the home folder';
export const NOT_TEXT = 'not text: binary, or not UTF-8';

/** In plain words: "too big to read (300 KB)". */
export function tooBigReason(bytes: number): string {
  const size = bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
  return `too big to read (${size})`;
}

/**
 * Why a read gave no text, as a skipped entry: a link out of its folder (`outside`
 * names that folder), a refusal, a file that is not text, or one too big to read.
 * Null for a file that is simply not there.
 */
export function skipOf(path: string, found: InsideRead, outside: string): SkippedSource | null {
  switch (found.kind) {
    case 'outside':
      return { path, reason: outside };
    case 'refused':
      return { path, reason: found.reason };
    case 'not-text':
      return { path, reason: NOT_TEXT, unread: 'not-text' };
    case 'too-big':
      return { path, reason: tooBigReason(found.bytes), unread: 'too-big', bytes: found.bytes };
    default:
      return null;
  }
}
export const NOT_MARKDOWN = 'points to a file that is not markdown';
/** Why an OpenCode `instructions` web address is not read. */
export const INSTRUCTION_URL = 'is a web address OpenCode fetches; Harbor reads only files on this computer';
/** Why a repo's own `instructions` entry outside the repo is not read: a cloned repo cannot make Harbor read the Mac's other files. */
export const INSTRUCTION_OUTSIDE_REPO = "is outside the repo, named by the repo's own OpenCode config";
/** Why an `instructions` pattern with a wildcard in a folder name is not read. */
export const INSTRUCTION_FOLDER_GLOB = 'matches across folders; Harbor reads a pattern only inside one folder';
export const CREDENTIALS_FOLDER = 'points into a folder that holds credentials';

/** Places in the home folder that hold keys and tokens; a global file never reads from them. */
const CREDENTIAL_PLACES = ['.ssh', '.aws', '.gnupg', '.config/gh', '.docker', '.kube', '.netrc', 'Library/Keychains'];

/**
 * Why a global file or global `@import` may not be read at its real path, or
 * `null` when it may. They may follow a link anywhere in the home folder (a
 * dotfiles setup), but only to a markdown file (`.md`, `.mdc`), and never into a
 * folder that holds credentials.
 */
export function globalFileRefusal(real: string, realHome: string): string | null {
  const rel = relative(realHome, real).split(sep).join('/');
  if (CREDENTIAL_PLACES.some((place) => rel === place || rel.startsWith(`${place}/`))) return CREDENTIALS_FOLDER;
  if (!/\.mdc?$/i.test(real)) return NOT_MARKDOWN;
  return null;
}

/**
 * The kind of a repo-relative, `/`-separated path, or `null` when it is not a rules file.
 * A markdown name in Codex's `project_doc_fallback_filenames` that is no other kind is
 * read as an AGENTS.md that only Codex loads; one Gemini's `context.fileName` names is
 * read as a GEMINI.md.
 */
export function repoKind(
  rel: string,
  codexFallbacks: readonly string[] = [],
  geminiNames: readonly string[] = []
): SourceKind | null {
  if (EXCLUDED_PATH.test(rel)) return null;
  const name = posix.basename(rel);
  if (name === 'CLAUDE.md' || name === 'CLAUDE.local.md') return 'claude-md';
  if (name === 'AGENTS.md' || name === CODEX_OVERRIDE) return 'agents-md';
  if (name === 'GEMINI.md') return 'gemini-md';
  if (name === '.cursorrules') return 'cursorrules';
  if (name === '.windsurfrules') return 'windsurf-rules';
  if (/(?:^|\/)\.cursor\/rules\/.+\.mdc?$/.test(rel)) return 'cursor-rule';
  if (/(?:^|\/)\.github\/copilot-instructions\.md$/.test(rel)) return 'copilot-instructions';
  if (/(?:^|\/)\.github\/instructions\/.+\.instructions\.md$/.test(rel)) return 'copilot-path-instructions';
  if (ANTIGRAVITY_RULE.test(rel)) return 'antigravity-rule';
  if (codexFallbacks.includes(name) && /\.md$/i.test(name)) return 'agents-md';
  if (geminiNames.includes(name) && /\.md$/i.test(name)) return 'gemini-md';
  return null;
}

/** Antigravity's rule files in a customization root: `.agents/rules/<name>.md` and its other spellings. */
const ANTIGRAVITY_RULE = /(?:^|\/)(?:\.agents?|_agents?)\/rules\/[^/]+\.md$/;

/** A repo's skill roots, by the agent folder each sits in. */
const REPO_SKILL_ROOTS = [
  { dir: '.claude/skills', root: 'claude' },
  { dir: '.codex/skills', root: 'codex' },
  { dir: '.cursor/skills', root: 'cursor' },
  { dir: '.agents/skills', root: 'agents' },
  // Antigravity also takes these spellings of `.agents` (agy's `agy-customizations`).
  { dir: '.agent/skills', root: 'antigravity' },
  { dir: '_agents/skills', root: 'antigravity' },
  { dir: '_agent/skills', root: 'antigravity' },
  // OpenCode reads both spellings.
  { dir: '.opencode/skills', root: 'opencode' },
  { dir: '.opencode/skill', root: 'opencode' },
  { dir: '.gemini/skills', root: 'gemini' },
] as const;

/** `<root>/<name>/SKILL.md`, or the flat `<root>/<name>.md`. */
function skillRootOf(rel: string): (typeof REPO_SKILL_ROOTS)[number] | null {
  for (const root of REPO_SKILL_ROOTS) {
    const rest = rel.startsWith(`${root.dir}/`) ? rel.slice(root.dir.length + 1) : null;
    if (rest === null) continue;
    if (/^[^/]+\/SKILL\.md$/.test(rest) || /^[^/]+\.md$/.test(rest)) return root;
  }
  return null;
}

/**
 * `<root>/<name>`, no `.md`: in a repo's tree a skill folder that is a link (as
 * `npx skills` makes them) is one entry, read as `<root>/<name>/SKILL.md`.
 */
function linkedSkillRootOf(rel: string): (typeof REPO_SKILL_ROOTS)[number] | null {
  for (const root of REPO_SKILL_ROOTS) {
    const rest = rel.startsWith(`${root.dir}/`) ? rel.slice(root.dir.length + 1) : null;
    if (rest !== null && /^[^/.][^/]*$/.test(rest) && !rest.endsWith('.md')) return root;
  }
  return null;
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await fsp.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function mtimeOf(path: string): Promise<string | null> {
  try {
    return (await fsp.stat(path)).mtime.toISOString();
  } catch {
    return null;
  }
}

/**
 * When a file was last changed (`writtenAt`, its mtime) and when it was made
 * (`addedAt`, its birth time). `addedAt` is left out where the file system
 * does not keep a birth time (it reads as the epoch, or after the mtime).
 */
async function datesOf(path: string): Promise<{ writtenAt: string | null; addedAt?: string }> {
  try {
    const stat = await fsp.stat(path);
    const born = stat.birthtimeMs;
    const known = born > 0 && born <= stat.mtimeMs;
    return { writtenAt: stat.mtime.toISOString(), ...(known ? { addedAt: stat.birthtime.toISOString() } : {}) };
  } catch {
    return { writtenAt: null };
  }
}

/**
 * The shared `readInside` (`../read-inside.ts`) with the scanner's size cap. A
 * device, pipe or folder counts as missing here; links out of their folder,
 * refusals, files that are not text and files too big are listed as skipped
 * (`skipOf`).
 */
export async function readInside(
  path: string,
  root: string,
  refuse?: (real: string, realRoot: string) => string | null
): Promise<InsideRead> {
  const found = await readInsideShared(path, root, { maxBytes: MAX_SOURCE_BYTES, ...(refuse ? { refuse } : {}) });
  return found.kind === 'not-a-file' ? { kind: 'missing' } : found;
}


/**
 * A Claude Code import: `@path` alone on a line, or as a bullet. Claude Code
 * imports any file, so any path is taken here, and each reader decides what it
 * may read: a repo reads only markdown in the repo, the global file only
 * markdown in the home folder outside the credential folders.
 */
const IMPORT = /^\s*(?:[-*]\s+)?@([~./\w][^\s]*)\s*$/;

/** A fenced code block's opening or closing line; Claude Code reads no import inside one. */
const FENCE = /^\s*(?:```|~~~)/;

/**
 * Claude Code follows an import inside an imported file too, at most this many hops
 * from the CLAUDE.md it starts at (its memory docs: "a maximum depth of four hops").
 */
export const CLAUDE_IMPORT_HOPS = 4;

/** The files a CLAUDE.md imports, absolute. `~/` is the home folder. */
function importsOf(path: string, content: string, home: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of content.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced) continue;
    const target = IMPORT.exec(line)?.[1];
    if (target === undefined) continue;
    out.push(target.startsWith('~/') ? join(home, target.slice(2)) : isAbsolute(target) ? target : resolve(dirname(path), target));
  }
  return out;
}

/** A file an import reached: its path (under the repo's own path inside the repo, the real path outside) and its text. */
export interface ImportedText {
  readonly path: string;
  readonly text: string;
}

/** Whether `path` is `folder` or inside it, for any of `folders`. */
function isInside(path: string, folders: readonly string[]): boolean {
  return folders.some((folder) => {
    const rel = relative(folder, path);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  });
}

/**
 * How a repo's CLAUDE.md opens what it imports, markdown only. Inside the repo, a file
 * that really is in the repo, under the repo's own path. Outside it, only with
 * `externalImports` (the person said yes in Claude Code there, `externalImportsApproved`),
 * and then as the global files are read: markdown in the home folder outside the
 * credential folders, at its real path. Without that yes it is read as a repo file, so a
 * link out is turned down. Anything turned down goes in `skipped`, when given; a missing
 * file is passed over quietly.
 */
export function repoImportOpener(
  repoPath: string,
  realRoot: string,
  home: string,
  externalImports: boolean,
  skipped?: SkippedSource[]
): (target: string) => Promise<ImportedText | null> {
  return async (target) => {
    if (!/\.mdc?$/i.test(target)) return null;
    const outside = externalImports && !isInside(target, [repoPath, realRoot]);
    const found = outside ? await readInside(target, home, globalFileRefusal) : await readInside(target, repoPath);
    const skip = skipOf(target, found, outside ? POINTS_OUTSIDE_HOME : POINTS_OUTSIDE_REPO);
    if (skip !== null) skipped?.push(skip);
    if (found.kind !== 'ok') return null;
    const path = outside ? found.real : join(repoPath, relative(realRoot, found.real));
    // A markdown name that links to another kind of file is not read as rules.
    return /\.mdc?$/i.test(path) ? { path, text: found.text } : null;
  };
}

/**
 * What `roots` import, and what those import, as Claude Code follows them: to
 * `CLAUDE_IMPORT_HOPS` hops, each file once (an import cycle ends), in the order
 * reached, the roots themselves left out. `open` reads one target, or gives null to
 * pass it over.
 */
export async function walkImports(
  roots: readonly { readonly path: string; readonly content: string }[],
  home: string,
  open: (target: string) => Promise<ImportedText | null>
): Promise<ImportedText[]> {
  const followed = new Set(roots.map((root) => root.path));
  const reached: ImportedText[] = [];
  let wave: ImportedText[] = roots.map((root) => ({ path: root.path, text: root.content }));
  for (let hop = 1; hop <= CLAUDE_IMPORT_HOPS && wave.length > 0; hop++) {
    const next: ImportedText[] = [];
    for (const file of wave) {
      for (const target of importsOf(file.path, file.text, home)) {
        const found = await open(target);
        if (found === null || followed.has(found.path)) continue;
        followed.add(found.path);
        reached.push(found);
        next.push(found);
      }
    }
    wave = next;
  }
  return reached;
}

function union(a: readonly AgentId[], b: readonly AgentId[]): AgentId[] {
  return [...new Set([...a, ...b])];
}

/** What the agents' own settings say about a repo's rules files, read once per scan. */
export interface RepoAgentFiles {
  /** Gemini's context file names under the user's settings (`geminiUserContextNames`); a repo's own settings win. */
  readonly geminiNames?: readonly string[];
  /** The `instructions` entries of OpenCode's global config; the relative ones are matched in every repo. */
  readonly openCodeInstructions?: readonly string[];
}

interface Pending {
  kind: SourceKind;
  path: string;
  loaders: AgentId[];
  content: string;
}

/**
 * The rules files and skills in one repo's working tree.
 *
 * A rules file that is a link to another rules file in the repo is read once, as
 * the file it names, loaded by the agents of both names. A link that leaves the
 * repo is not read at all and is listed in `skipped`. A CLAUDE.md beside a
 * SKILL.md is part of the skill. A CLAUDE.md `@import` of another rules file adds
 * Claude Code to that file's readers; an import of any other markdown file in the
 * repo is read as part of that CLAUDE.md. Imports inside imported files are followed
 * too, up to `CLAUDE_IMPORT_HOPS`, each file once, and a missing file is passed over.
 *
 * An import outside the repo is read only when `externalImports` says Claude Code
 * reads it here: it asks the person once per project before it loads one (see
 * `externalImportsApproved`), so a cloned repo cannot make Harbor read the Mac's
 * other files on its own. It is read as the global files are, markdown in the home
 * folder outside the folders that hold credentials, at its real path, loaded by
 * Claude Code only (Cursor reads a CLAUDE.md but not its imports), and marked
 * `imported` for `settleImports`.
 */
export async function repoSources(
  repo: { readonly id: string; readonly path: string },
  home: string,
  codexFallbacks: readonly string[] = [],
  externalImports = false,
  agentFiles: RepoAgentFiles = {}
): Promise<{ files: SourceFile[]; skills: SkillFile[]; skipped: SkippedSource[] }> {
  // Walked on disk: git is never run in a repo the scan reads (see `tree.ts`).
  const paths = repoTree(repo.path).files;
  const geminiNames = await geminiRepoContextNames(repo.path, agentFiles.geminiNames ?? [GEMINI_DEFAULT_CONTEXT]);
  const pathSet = new Set(paths);
  const byPath = new Map<string, Pending>();
  const skills: SkillFile[] = [];
  const skipped: SkippedSource[] = [];
  const realRoot = (await realOf(repo.path)) ?? repo.path;
  /** The file at `path`, when it really is in the repo, written under the repo's own path. */
  const read = async (path: string): Promise<{ text: string; path: string } | null> => {
    const found = await readInside(path, repo.path);
    const skip = skipOf(path, found, POINTS_OUTSIDE_REPO);
    if (skip !== null) skipped.push(skip);
    if (found.kind !== 'ok') return null;
    return { text: found.text, path: join(repo.path, relative(realRoot, found.real)) };
  };

  for (const rel of paths.sort()) {
    const linkedRoot = linkedSkillRootOf(rel);
    const skillRoot = linkedRoot ?? skillRootOf(rel);
    if (skillRoot !== null) {
      // A linked skill folder is read through the link, only when its SKILL.md really is in the repo.
      const skillRel = linkedRoot === null ? rel : `${rel}/SKILL.md`;
      const abs = join(repo.path, skillRel);
      const found = await read(abs);
      if (found === null) continue;
      const { name, description } = readFrontmatter(found.text);
      const fallback =
        posix.basename(skillRel) === 'SKILL.md' ? posix.basename(posix.dirname(skillRel)) : posix.basename(skillRel, '.md');
      skills.push({
        path: abs,
        repoId: repo.id,
        loaders: skillLoaders(skillRoot.root),
        name: name || fallback,
        description,
        writtenAt: await mtimeOf(abs),
      });
      continue;
    }
    const kind = repoKind(rel, codexFallbacks, geminiNames);
    if (kind === null) continue;
    const dir = posix.dirname(rel);
    if ((kind === 'claude-md' || kind === 'agents-md') && pathSet.has(dir === '.' ? 'SKILL.md' : `${dir}/SKILL.md`)) continue;

    const abs = join(repo.path, rel);
    const found = await read(abs);
    if (found === null) continue;
    const realRel = relative(repo.path, found.path).split(sep).join('/');
    const realKind = repoKind(realRel, codexFallbacks, geminiNames);
    // A link to another rules file in this repo is that file, read once.
    const linked = found.path !== abs && realKind !== null;
    const target = linked ? found.path : abs;
    const targetKind = linked && realKind !== null ? realKind : kind;
    const loaders = repoFileLoaders(rel, kind);
    const existing = byPath.get(target);
    if (existing !== undefined) {
      existing.loaders = union(existing.loaders, loaders);
      continue;
    }
    const own = linked ? repoFileLoaders(realRel, targetKind) : loaders;
    byPath.set(target, { kind: targetKind, path: target, loaders: union(own, loaders), content: found.text });
  }

  // Codex reads one file per folder: the first of AGENTS.override.md, AGENTS.md and its
  // fallback names that is there, even an empty one (measured with `codex debug
  // prompt-input`, 0.172.0; see `overrides`). The others in that folder are not Codex's;
  // Cursor and Copilot still read AGENTS.md, and Claude Code a CLAUDE.md.
  const codexOrder = [CODEX_OVERRIDE, 'AGENTS.md', ...codexFallbacks];
  for (const file of byPath.values()) {
    const rank = codexOrder.indexOf(basename(file.path));
    if (rank < 0) continue;
    const dir = relative(repo.path, dirname(file.path)).split(sep).join('/');
    const winner = codexOrder.find((name) => pathSet.has(dir === '' ? name : `${dir}/${name}`));
    file.loaders =
      winner === basename(file.path)
        ? union(file.loaders, ['codex'])
        : file.loaders.filter((agent) => agent !== 'codex');
    // Claude Code reads an AGENTS.md where no CLAUDE.md is in its folder or above (see `claudeReadsAgentsMd`).
    if (claudeReadsAgentsMd(relative(repo.path, file.path).split(sep).join('/'), pathSet)) {
      file.loaders = union(file.loaders, ['claude']);
    }
  }
  // OpenCode reads a CLAUDE.md where its folder has no AGENTS.md (see `openCodeReadsClaudeMd`).
  for (const file of byPath.values()) {
    if (file.kind !== 'claude-md') continue;
    if (openCodeReadsClaudeMd(relative(repo.path, file.path).split(sep).join('/'), pathSet)) {
      file.loaders = union(file.loaders, ['opencode']);
    }
  }
  // Gemini CLI reads the files its settings name (`context.fileName`, `GEMINI.md` by default),
  // whatever else reads them, and no other: a GEMINI.md it was told to skip is listed, unread.
  for (const file of byPath.values()) {
    file.loaders = geminiNames.includes(basename(file.path))
      ? union(file.loaders, ['gemini'])
      : file.loaders.filter((agent) => agent !== 'gemini');
  }
  // Antigravity reads AGENTS.md and GEMINI.md by name, whatever Gemini's settings say, and
  // its own `.agents/rules/*.md`; not a Codex fallback name or a Gemini `context.fileName`.
  for (const file of byPath.values()) {
    file.loaders =
      ANTIGRAVITY_RULE_NAMES.includes(basename(file.path)) || file.kind === 'antigravity-rule'
        ? union(file.loaders, ['antigravity'])
        : file.loaders.filter((agent) => agent !== 'antigravity');
  }
  // OpenCode reads every file its config's `instructions` names, from the project's root.
  const ownInstructions = await openCodeRepoInstructions(repo.path);
  for (const entry of ownInstructions) {
    if (isInstructionUrl(entry)) skipped.push({ path: entry, reason: INSTRUCTION_URL });
    else if (entry.startsWith('~/') || isAbsolute(entry)) skipped.push({ path: entry, reason: INSTRUCTION_OUTSIDE_REPO });
  }
  const instructions = [...(agentFiles.openCodeInstructions ?? []), ...ownInstructions].filter(
    (entry) => !isInstructionUrl(entry) && !entry.startsWith('~/') && !isAbsolute(entry)
  );
  if (instructions.length > 0) {
    for (const rel of paths) {
      if (EXCLUDED_PATH.test(rel) || !instructions.some((entry) => instructionMatches(entry, rel))) continue;
      const abs = join(repo.path, rel);
      const known = byPath.get(abs);
      if (known !== undefined) {
        known.loaders = union(known.loaders, ['opencode']);
        continue;
      }
      const found = await read(abs);
      if (found === null || found.path !== abs) continue;
      // Read as an AGENTS-kind rules file that only OpenCode loads.
      byPath.set(abs, { kind: 'agents-md', path: abs, loaders: ['opencode'], content: found.text });
    }
  }

  // CLAUDE.md imports: Claude Code reads what they name, and what those name, to its hop limit.
  const extra: Pending[] = [];
  const outside: Pending[] = [];
  const roots = [...byPath.values()].filter((file) => file.kind === 'claude-md');
  const open = repoImportOpener(repo.path, realRoot, home, externalImports, skipped);
  for (const found of await walkImports(roots, home, open)) {
    const known = byPath.get(found.path);
    if (known !== undefined) {
      known.loaders = union(known.loaders, ['claude']);
      continue;
    }
    const pending: Pending = { kind: 'claude-md', path: found.path, loaders: ['claude'], content: found.text };
    (isInside(found.path, [repo.path, realRoot]) ? extra : outside).push(pending);
  }

  const files: SourceFile[] = [];
  for (const file of [...byPath.values(), ...extra, ...outside]) {
    files.push({
      kind: file.kind,
      path: file.path,
      repoId: repo.id,
      loaders: file.loaders,
      content: file.content,
      ...(await datesOf(file.path)),
      ...(outside.includes(file) ? { imported: true } : {}),
    });
  }
  return { files, skills, skipped };
}

/**
 * Each file once, after every repo is read. A file one repo's CLAUDE.md imports from
 * outside that repo stays the file of the repo it is in (one file read in two places is
 * one copy, not two): the importing repo goes in its `importedBy`, and its lines are not
 * listed again. A file no repo holds stays with the first repo that imports it, the
 * others in `importedBy`. An import of a machine-wide file is dropped: it is listed once,
 * as that file.
 */
export function settleImports(files: readonly SourceFile[]): SourceFile[] {
  const byPath = new Map<string, { file: SourceFile; by: string[] }>();
  for (const file of files) {
    if (file.imported !== true && !byPath.has(file.path)) byPath.set(file.path, { file, by: [] });
  }
  for (const file of files) {
    if (file.imported !== true) continue;
    const owner = byPath.get(file.path);
    if (owner === undefined) {
      const { imported: _imported, ...own } = file;
      byPath.set(file.path, { file: own, by: [] });
      continue;
    }
    const by = file.repoId;
    if (owner.file.repoId === null || by === null || by === owner.file.repoId || owner.by.includes(by)) continue;
    owner.by.push(by);
  }
  const out: SourceFile[] = [];
  const done = new Set<string>();
  for (const file of files) {
    const settled = byPath.get(file.path);
    if (settled === undefined || done.has(file.path)) continue;
    done.add(file.path);
    out.push(settled.by.length === 0 ? settled.file : { ...settled.file, importedBy: settled.by });
  }
  return out;
}

/**
 * The projects where Claude Code loads a CLAUDE.md import from outside the project.
 * It asks once per project and keeps the answer in its config file, as
 * `projects[path].hasClaudeMdExternalIncludesApproved`. Read inside `root`; empty when
 * the file is not there or not JSON.
 */
export async function externalImportsApproved(configFile: { path: string; root: string }): Promise<Set<string>> {
  const approved = new Set<string>();
  const found = await readInsideShared(configFile.path, configFile.root, { maxBytes: 64 * 1024 * 1024 });
  if (found.kind !== 'ok') return approved;
  let projects: unknown;
  try {
    projects = (JSON.parse(found.text) as { projects?: unknown }).projects;
  } catch {
    return approved;
  }
  if (projects === null || typeof projects !== 'object') return approved;
  for (const [path, settings] of Object.entries(projects)) {
    if (settings === null || typeof settings !== 'object') continue;
    if ((settings as Record<string, unknown>)['hasClaudeMdExternalIncludesApproved'] === true) approved.add(path);
  }
  return approved;
}

/** Markdown files in `dir`, to `depth` levels below it, sorted. */
async function markdownUnder(dir: string, depth: number): Promise<string[]> {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) out.push(...(await markdownUnder(path, depth - 1)));
    } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.md')) {
      out.push(path);
    }
  }
  return out.sort();
}

/** Harbor writes its own team notes into Claude's memory as `team--*.md`; they are Harbor's rules, not the person's. */
const HARBOR_MEMORY_NOTE = /^team--.*\.md$/;

/** Claude Code's memory index; loaded every session, the notes it points to are read on demand. */
export const CLAUDE_MEMORY_INDEX = 'MEMORY.md';

/** Claude Code loads only this many lines of MEMORY.md into a session; a link past them is never seen. */
export const CLAUDE_MEMORY_INDEX_LINES = 200;
/** ...and of those lines, at most this many characters, cut back to the last line break before it. */
export const CLAUDE_MEMORY_INDEX_CHARS = 25_000;

/**
 * The part of MEMORY.md Claude Code puts in a session, as its loader does (2.1.337):
 * the text trimmed, its first 200 lines, then cut back to the last line break before
 * character 25,000 when longer.
 */
export function loadedMemoryIndex(content: string): string {
  const lines = content.replace(/\r\n?/g, '\n').trim().split('\n').slice(0, CLAUDE_MEMORY_INDEX_LINES).join('\n');
  if (lines.length <= CLAUDE_MEMORY_INDEX_CHARS) return lines;
  const cut = lines.lastIndexOf('\n', CLAUDE_MEMORY_INDEX_CHARS);
  return lines.slice(0, cut > 0 ? cut : CLAUDE_MEMORY_INDEX_CHARS);
}

/** How a memory note is reached from its folder's MEMORY.md. */
export type MemoryReach = 'direct' | 'transitive';

/**
 * The notes of one memory folder that Claude can find from its index, by file name,
 * and how: `direct` when the loaded lines of MEMORY.md link to it, `transitive` when
 * only a note reached that way does (an index row pointing to a hub note that lists
 * narrower notes; only the part of MEMORY.md Claude Code loads counts, see
 * `loadedMemoryIndex`). A link is `[title](note.md)`, or `[[slug]]` where the slug is a
 * note's frontmatter `name:` or its file name without `.md`. A note missing from the
 * map is one Claude never sees listed. Empty when the folder has no MEMORY.md.
 */
export function memoryIndexed(folder: readonly SourceFile[]): Map<string, MemoryReach> {
  const byName = new Map(folder.map((file) => [basename(file.path), file]));
  const bySlug = new Map<string, string>();
  for (const name of byName.keys()) bySlug.set(basename(name, '.md').toLowerCase(), name);
  // A frontmatter name wins over a file name that happens to match it.
  for (const [name, file] of byName) {
    const slug = readFrontmatter(file.content).name.trim().toLowerCase();
    if (slug !== '') bySlug.set(slug, name);
  }
  const targets = (content: string): string[] => [
    ...linkedNotes(content),
    ...wikiLinks(content).flatMap((slug) => {
      const name = bySlug.get(slug.toLowerCase()) ?? bySlug.get(basename(slug, '.md').toLowerCase());
      return name === undefined ? [] : [name];
    }),
  ];
  const reached = new Map<string, MemoryReach>();
  const index = byName.get(CLAUDE_MEMORY_INDEX);
  if (index === undefined) return reached;
  const loaded = loadedMemoryIndex(index.content);
  const queue = targets(loaded).map((name) => ({ name, reach: 'direct' as MemoryReach }));
  while (queue.length > 0) {
    const { name, reach } = queue.shift() as { name: string; reach: MemoryReach };
    const note = byName.get(name);
    if (name === CLAUDE_MEMORY_INDEX || note === undefined || reached.has(name)) continue;
    reached.set(name, reach);
    queue.push(...targets(note.content).map((next) => ({ name: next, reach: 'transitive' as MemoryReach })));
  }
  return reached;
}

/** Codex's memory summary, injected at the start of every session. */
export const CODEX_MEMORY_SUMMARY = 'memory_summary.md';

/** Codex's memory handbook, opened on demand. */
export const CODEX_MEMORY_HANDBOOK = 'MEMORY.md';

export interface MachinePaths {
  readonly home: string;
  readonly claudeDir: string;
  readonly codexDir: string;
  readonly cursorDir: string;
  /** Gemini CLI's folder, `GEMINI_CLI_HOME` aware (`resolveGeminiPaths`). Optional: older callers mean `~/.gemini`. */
  readonly geminiDir?: string;
  /** Gemini's context file names (`geminiUserContextNames`). Optional: `GEMINI.md`. */
  readonly geminiNames?: readonly string[];
  /** The `instructions` entries of OpenCode's global config. Optional: none. */
  readonly openCodeInstructions?: readonly string[];
}

/**
 * The folder Antigravity keeps its global rules in: `~/.gemini`, always under the home
 * folder (`GEMINI_CLI_HOME` is Gemini CLI's, not agy's). Its own settings live in `config/`.
 */
export function antigravityRulesDir(home: string): string {
  return join(home, '.gemini');
}

/**
 * The machine-wide files: the global CLAUDE.md (with its imports) and AGENTS.md,
 * every Claude project's memory notes, Codex's memories, and each agent's own
 * skills. `projectRepo` maps a Claude project folder to its repo id.
 *
 * Memory notes and skills are read only inside their agent's own folder. The
 * global CLAUDE.md and AGENTS.md, and the files the global CLAUDE.md imports,
 * may live anywhere in the home folder: the person writes them, no cloned repo
 * can, and a dotfiles link is common; but only to a markdown file outside the
 * folders that hold credentials (`globalFileRefusal`). Anything turned down is
 * listed in `skipped`.
 */
export async function machineSources(
  paths: MachinePaths,
  projectRepo: (project: string) => string | null
): Promise<{ files: SourceFile[]; skills: SkillFile[]; skipped: SkippedSource[] }> {
  const files: SourceFile[] = [];
  const skipped: SkippedSource[] = [];

  const source = async (
    kind: SourceKind,
    path: string,
    root: string,
    repoId: string | null = null,
    shape: 'rules' | 'index' | 'note' | 'codex-summary' | 'codex-task-groups' = 'rules'
  ): Promise<SourceFile[]> => {
    // The home folder is the root only for the global files, and they get the narrower rule.
    const global = root === paths.home;
    const found = await readInside(path, root, global ? globalFileRefusal : undefined);
    const skip = skipOf(path, found, global ? POINTS_OUTSIDE_HOME : POINTS_OUTSIDE_AGENT);
    if (skip !== null) skipped.push(skip);
    if (found.kind !== 'ok') return [];
    return [
      {
        kind,
        path,
        repoId,
        loaders: LOADED_BY[kind],
        content: found.text,
        ...(await datesOf(path)),
        ...(shape === 'index' ? { skipLinkRows: true } : {}),
        ...(shape === 'note' ? { note: true } : {}),
        ...(shape === 'codex-summary' ? { codexMemory: 'summary' as const } : {}),
        ...(shape === 'codex-task-groups' ? { codexMemory: 'task-groups' as const } : {}),
      },
    ];
  };

  // OpenCode's global AGENTS.md is its own; without one it reads `~/.claude/CLAUDE.md`
  // (not that file's imports).
  const openCodeGlobal = (await source('global-agents-md', resolveOpenCodePaths(paths.home).globalAgentsMd, paths.home)).map(
    (file) => ({ ...file, loaders: ['opencode'] as AgentId[] })
  );
  const globalClaude = join(paths.claudeDir, 'CLAUDE.md');
  const global = (await source('global-claude-md', globalClaude, paths.home)).map((file) =>
    openCodeGlobal.length === 0 ? { ...file, loaders: union(file.loaders, ['opencode']) } : file
  );
  files.push(...global, ...openCodeGlobal);
  // Its imports, and theirs, as Claude Code follows them. The person's own file needs no
  // project's yes (Claude Code asks only for a project's imports), but is still read only
  // as a global file: markdown in the home folder, outside the credential folders.
  const opened = new Map<string, SourceFile>();
  const openGlobal = async (target: string): Promise<ImportedText | null> => {
    const [file] = await source('global-claude-md', target, paths.home);
    if (file === undefined) return null;
    opened.set(file.path, file);
    return { path: file.path, text: file.content };
  };
  for (const found of await walkImports(global, paths.home, openGlobal)) {
    const file = opened.get(found.path);
    if (file !== undefined) files.push(file);
  }
  // Codex reads its global AGENTS.override.md, unless it is empty, in place of AGENTS.md; AGENTS.md is then still listed, loaded by nobody.
  const globalOverride = await source('global-agents-md', join(paths.codexDir, CODEX_OVERRIDE), paths.home);
  const overridden = globalOverride.some((file) => overrides(file.content, 'global'));
  files.push(...globalOverride);
  for (const file of await source('global-agents-md', join(paths.codexDir, 'AGENTS.md'), paths.home)) {
    files.push(overridden ? { ...file, loaders: [] } : file);
  }
  // Gemini CLI's global GEMINI.md, the file its `/memory add` writes to. No repo: every
  // project's Gemini session loads it.
  // Under the names its settings give (`context.fileName`); a GEMINI.md they leave out is listed, unread.
  const geminiDir = paths.geminiDir ?? resolveGeminiPaths(paths.home, {}).geminiDir;
  const geminiNames = paths.geminiNames ?? [GEMINI_DEFAULT_CONTEXT];
  for (const name of new Set([GEMINI_DEFAULT_CONTEXT, ...geminiNames])) {
    for (const file of await source('gemini-md', join(geminiDir, name), paths.home)) {
      files.push({ ...file, loaders: geminiNames.includes(name) ? ['gemini'] : [] });
    }
  }
  // Antigravity's global rules (agy's `rules.md` and `agy-customizations`): GEMINI.md and
  // AGENTS.md in `~/.gemini` and in `~/.gemini/config`, and `~/.gemini/config/rules/*.md`.
  // A file Gemini CLI reads too is one file with both readers.
  const agyDir = antigravityRulesDir(paths.home);
  const agyConfig = join(agyDir, 'config');
  const agyRules = [
    ...ANTIGRAVITY_RULE_NAMES.map((name) => join(agyDir, name)),
    ...ANTIGRAVITY_RULE_NAMES.map((name) => join(agyConfig, name)),
    ...(await markdownUnder(join(agyConfig, 'rules'), 0)).sort(),
  ];
  for (const path of agyRules) {
    const known = files.findIndex((file) => file.path === path);
    if (known >= 0) {
      const file = files[known]!;
      files[known] = { ...file, loaders: union(file.loaders, ['antigravity']) };
      continue;
    }
    files.push(...(await source('antigravity-rule', path, paths.home)));
  }
  // The files OpenCode's global config names in `instructions`, by `~/` or full path. A
  // relative entry is matched in each repo (`repoSources`).
  for (const entry of paths.openCodeInstructions ?? []) {
    if (isInstructionUrl(entry)) {
      skipped.push({ path: entry, reason: INSTRUCTION_URL });
      continue;
    }
    const full = entry.startsWith('~/') ? join(paths.home, entry.slice(2)) : entry;
    if (!isAbsolute(full)) continue;
    let targets = [full];
    if (hasGlob(full)) {
      if (hasGlob(dirname(full))) {
        skipped.push({ path: full, reason: INSTRUCTION_FOLDER_GLOB });
        continue;
      }
      const pattern = globRegExp(basename(full));
      let names: string[] = [];
      try {
        names = (await fsp.readdir(dirname(full))).filter((name) => pattern.test(name)).sort();
      } catch {
        names = [];
      }
      targets = names.map((name) => join(dirname(full), name));
    }
    for (const target of targets) {
      const known = files.find((file) => file.path === target);
      if (known !== undefined) {
        files[files.indexOf(known)] = { ...known, loaders: union(known.loaders, ['opencode']) };
        continue;
      }
      for (const file of await source('global-agents-md', target, paths.home)) files.push({ ...file, loaders: ['opencode'] });
    }
  }

  let projects: string[] = [];
  try {
    projects = (await fsp.readdir(join(paths.claudeDir, 'projects'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    projects = [];
  }
  for (const project of projects) {
    const dir = join(paths.claudeDir, 'projects', project, 'memory');
    const repoId = projectRepo(project);
    const folder: SourceFile[] = [];
    for (const path of await markdownUnder(dir, 0)) {
      const name = basename(path);
      if (HARBOR_MEMORY_NOTE.test(name)) continue;
      const shape = name === CLAUDE_MEMORY_INDEX ? 'index' : 'note';
      for (const file of await source('claude-memory', path, paths.claudeDir, repoId, shape)) {
        // Claude reads a project folder's memory only when it runs in that folder. With no repo
        // found for it (the folder is gone, or it is the home folder, not a repo), the notes are
        // still listed, but no project's agent loads them: null here never means "every project".
        folder.push(repoId === null ? { ...file, loaders: [] } : file);
      }
    }
    const indexed = memoryIndexed(folder);
    files.push(
      ...folder.map((file) =>
        file.note === true
          ? { ...file, memoryNote: { type: noteMemoryType(file.content), indexed: indexed.has(basename(file.path)) } }
          : file
      )
    );
  }

  // Codex memory is its summary and its handbook; raw_memories.md and rollout_summaries/ are its inputs (see `split.ts`).
  // Codex uses it only with `[features] memories` on (off by default); otherwise it is listed, loaded by nobody.
  const codexMemories = join(paths.codexDir, 'memories');
  const memoriesOn = (await codexSettings(paths.codexDir)).memories;
  for (const [name, shape] of [
    [CODEX_MEMORY_SUMMARY, 'codex-summary'],
    [CODEX_MEMORY_HANDBOOK, 'codex-task-groups'],
  ] as const) {
    for (const file of await source('codex-memory', join(codexMemories, name), paths.codexDir, null, shape)) {
      files.push(memoriesOn ? file : { ...file, loaders: [] });
    }
  }

  const skills: SkillFile[] = [];
  const roots = [
    { dir: join(paths.claudeDir, 'skills'), root: 'claude', agentDir: paths.claudeDir },
    { dir: join(paths.codexDir, 'skills'), root: 'codex', agentDir: paths.codexDir },
    { dir: join(paths.cursorDir, 'skills'), root: 'cursor', agentDir: paths.cursorDir },
    {
      dir: resolveOpenCodePaths(paths.home).skillsDir,
      root: 'opencode',
      agentDir: resolveOpenCodePaths(paths.home).configDir,
    },
    {
      dir: join(geminiDir, 'skills'),
      root: 'gemini',
      agentDir: geminiDir,
    },
    // Antigravity's global skills (agy's `agy-customizations`, "Global Discovery").
    {
      dir: join(antigravityRulesDir(paths.home), 'config', 'skills'),
      root: 'antigravity',
      agentDir: join(antigravityRulesDir(paths.home), 'config'),
    },
    // The shared user root, `~/.agents/skills`: Gemini CLI (`Storage.getUserAgentSkillsDir`)
    // and OpenCode read it.
    { dir: join(paths.home, '.agents', 'skills'), root: 'home-agents', agentDir: join(paths.home, '.agents') },
  ] as const;
  for (const { dir, root, agentDir } of roots) {
    // Claude Code follows a skill that is a link anywhere in the home folder (a dotfiles
    // checkout, or `npx skills` linking `.claude/skills/<name>` to `.agents/skills/<name>`),
    // so its skills are read as its skill list reads them (`skill-list.ts`): inside the home
    // folder, markdown only, never from a folder that holds credentials. Codex and Cursor
    // skills stay inside their agent's folder, as their lists do.
    const claude = root === 'claude';
    const within = claude ? paths.home : agentDir;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // `.system` and other dot folders are the agent's own bundled skills.
      if (entry.name.startsWith('.')) continue;
      // A link to a skill folder is a skill folder: the agent loads it through the link.
      const folder = entry.isDirectory() || (entry.isSymbolicLink() && (await isFolder(join(dir, entry.name))));
      const path = folder ? join(dir, entry.name, 'SKILL.md') : join(dir, entry.name);
      if (!folder && !entry.name.endsWith('.md')) continue;
      const found = await readInside(path, within, claude ? globalFileRefusal : undefined);
      const skip = skipOf(path, found, claude ? POINTS_OUTSIDE_HOME : POINTS_OUTSIDE_AGENT);
      if (skip !== null) skipped.push(skip);
      if (found.kind !== 'ok') continue;
      const { name, description } = readFrontmatter(found.text);
      skills.push({
        path,
        repoId: null,
        loaders: skillLoaders(root),
        name: name || (folder ? entry.name : basename(entry.name, '.md')),
        description,
        writtenAt: await mtimeOf(path),
      });
    }
  }
  return { files, skills, skipped };
}
