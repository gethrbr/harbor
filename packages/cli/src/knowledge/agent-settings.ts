// What two agents' own settings say about which rules files they read, for the scan.
//
// - Gemini CLI reads its context files by name: `GEMINI.md` unless `context.fileName`
//   in its settings names others (a string or a list, e.g. `["AGENTS.md", "GEMINI.md"]`).
//   The repo's `.gemini/settings.json` wins over the user's `~/.gemini/settings.json`
//   (Gemini CLI 0.40, `setGeminiMdFilename`: names are trimmed, an empty list is ignored).
// - OpenCode reads every file its config's `instructions` list names, after its
//   AGENTS.md files: a path, a `~/` path, a glob, or a web address (OpenCode 2.4,
//   `config/plugin/instruction.ts`). A relative entry is matched from the project's root.
//
// Both are read as JSONC (comments allowed), and a file that does not parse says nothing.

import { promises as fsp } from 'node:fs';
import { basename, join, posix } from 'node:path';

import { stripJsonComments } from '../providers/cursor.js';

/** Gemini CLI's own name for its context file, read when its settings name none. */
export const GEMINI_DEFAULT_CONTEXT = 'GEMINI.md';

/** The names OpenCode reads its config from, in the order it tries them. */
export const OPENCODE_CONFIG_FILES: readonly string[] = ['opencode.jsonc', 'opencode.json', 'config.json'];

/** A config file's root object, or `null` when it is missing, unreadable or not a JSON(C) object. */
export async function readJsoncObject(path: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(path, 'utf8');
  } catch {
    return null;
  }
  return parseJsoncObject(raw);
}

/** `raw` as a JSON(C) object, trailing commas allowed, or `null`. */
export function parseJsoncObject(raw: string): Record<string, unknown> | null {
  const text = stripJsonComments(raw).text.replace(/,(\s*[}\]])/g, '$1');
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The context file names a Gemini settings object sets, or `null` when it sets none.
 * Only plain file names count: Gemini looks each one up in a folder, so a name with a
 * slash names nothing it would find.
 */
export function geminiContextNamesIn(settings: Record<string, unknown> | null): string[] | null {
  const context = settings?.['context'];
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return null;
  const raw = (context as Record<string, unknown>)['fileName'];
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  const names = list
    .filter((name): name is string => typeof name === 'string')
    .map((name) => name.trim())
    .filter((name) => name !== '' && basename(name) === name && posix.basename(name) === name);
  return names.length === 0 ? null : [...new Set(names)];
}

/** The context file names Gemini reads under the user's settings: theirs, else `GEMINI.md`. */
export async function geminiUserContextNames(geminiDir: string): Promise<string[]> {
  return geminiContextNamesIn(await readJsoncObject(join(geminiDir, 'settings.json'))) ?? [GEMINI_DEFAULT_CONTEXT];
}

/** The names Gemini reads in one repo: the repo's own settings win over the user's. */
export async function geminiRepoContextNames(repoPath: string, userNames: readonly string[]): Promise<readonly string[]> {
  return geminiContextNamesIn(await readJsoncObject(join(repoPath, '.gemini', 'settings.json'))) ?? userNames;
}

/** An `instructions` entry OpenCode fetches from the web rather than reading a file. */
export function isInstructionUrl(entry: string): boolean {
  return /^https?:\/\//i.test(entry);
}

/** The `instructions` entries of one OpenCode config object, as written. */
export function openCodeInstructionsIn(config: Record<string, unknown> | null): string[] {
  const raw = config?.['instructions'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim());
}

/** The `instructions` entries of the first OpenCode config file found in `dir`. */
export async function openCodeInstructionsAt(dir: string): Promise<string[]> {
  for (const name of OPENCODE_CONFIG_FILES) {
    const config = await readJsoncObject(join(dir, name));
    if (config !== null) return openCodeInstructionsIn(config);
  }
  return [];
}

/**
 * A repo's own `instructions` entries: OpenCode reads `opencode.json(c)` in the project
 * and in its `.opencode` folder.
 */
export async function openCodeRepoInstructions(repoPath: string): Promise<string[]> {
  const entries: string[] = [];
  for (const dir of [repoPath, join(repoPath, '.opencode')]) {
    for (const name of ['opencode.jsonc', 'opencode.json']) {
      entries.push(...openCodeInstructionsIn(await readJsoncObject(join(dir, name))));
    }
  }
  return [...new Set(entries)];
}

/** Whether an entry holds glob characters, so it names files by pattern. */
export function hasGlob(entry: string): boolean {
  return /[*?[\]{}]/.test(entry);
}

/**
 * A glob as a regular expression over `/`-separated paths: `**` crosses folders, `*` and
 * `?` stay inside one, `{a,b}` is either. Anything else is matched as written.
 */
export function globRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) {
        out += '\\{';
      } else {
        const options = glob.slice(i + 1, end).split(',').map((option) => option.replace(/[.+^$()|[\]\\]/g, '\\$&'));
        out += `(?:${options.join('|')})`;
        i = end;
      }
    } else {
      out += /[.+^$()|[\]\\}]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`^${out}$`);
}

/** Whether a repo-relative path is named by a relative `instructions` entry. */
export function instructionMatches(entry: string, rel: string): boolean {
  const pattern = entry.replace(/^\.\//, '');
  return hasGlob(pattern) ? globRegExp(pattern).test(rel) : pattern === rel;
}
