// Does the agent's own sandbox stand between it and the harbor directory?
//
// A guardrail's off-switches are files in the harbor directory, and the agent
// runs as the person, so one shell command can write any of them. Only the
// agent's own sandbox can refuse; `harbor doctor` says per agent whether it
// does. Verdicts are pure (config text and two paths), from config files only: a
// launch flag can loosen any of this for one session. The rules:
//   - Codex: `workspace-write` and `read-only` refuse writes to home,
//     `danger-full-access` allows them, and so does a `writable_roots` entry.
//   - Claude Code: a sandboxed command writes only the working directory, temp
//     and added directories; `sandbox.filesystem.denyWrite` blocks a path inside
//     those. Its Write and Edit tools run outside the sandbox.

import { join } from 'node:path';

export interface SandboxVerdict {
  /** True when nothing below leaves the harbor directory writable. */
  readonly guarded: boolean;
  /** What leaves it open, shortest words first. Empty when guarded. */
  readonly gaps: readonly string[];
}

/** Does a configured path cover `dir`: the same path, or one of its parents. */
export function pathCovers(base: string, dir: string): boolean {
  const trimmed = base.replace(/\/\*\*?$/, '').replace(/\/+$/, '');
  if (trimmed === '') return true; // `/` or `/**`: everything
  return dir === trimmed || dir.startsWith(`${trimmed}/`);
}

/**
 * A sandbox filesystem path as an absolute path. Sandbox paths are plain:
 * `~/x` is under home and `/x` is absolute. A relative one (`.`) resolves
 * against the settings file's own folder, which never reaches the harbor
 * directory, so it is skipped.
 */
function sandboxPath(raw: string, home: string): string | null {
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return join(home, raw.slice(2));
  if (raw.startsWith('/')) return raw;
  return null;
}

/**
 * The path inside a permission rule. These differ from sandbox paths: `//x` is
 * absolute and `/x` is relative to the project, so only `~/` and `//` can name
 * the harbor directory.
 */
function rulePath(raw: string, home: string): string | null {
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return join(home, raw.slice(2));
  if (raw.startsWith('//')) return raw.slice(1);
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (text.trim() === '') return null;
  try {
    const root: unknown = JSON.parse(text);
    return root !== null && typeof root === 'object' && !Array.isArray(root)
      ? (root as Record<string, unknown>)
      : null;
  } catch {
    return null; // a broken settings file is reported by the checks that own it
  }
}

const objectAt = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const stringsAt = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * Claude Code. `layers` are settings.json texts, LOWEST precedence first: user,
 * project, project-local, managed. A Boolean takes the highest layer that sets
 * it (managed wins outright); arrays are merged across layers, as Claude Code
 * merges them.
 */
export function claudeSandboxVerdict(
  layers: readonly string[],
  home: string,
  harbor: string
): SandboxVerdict {
  let enabled: boolean | undefined;
  let allowUnsandboxed: boolean | undefined;
  const denyWrite: string[] = [];
  const deny: string[] = [];
  for (const text of layers) {
    const root = parseJsonObject(text);
    if (!root) continue;
    const sandbox = objectAt(root['sandbox']);
    if (typeof sandbox['enabled'] === 'boolean') enabled = sandbox['enabled'];
    if (typeof sandbox['allowUnsandboxedCommands'] === 'boolean') {
      allowUnsandboxed = sandbox['allowUnsandboxedCommands'];
    }
    denyWrite.push(...stringsAt(objectAt(sandbox['filesystem'])['denyWrite']));
    deny.push(...stringsAt(objectAt(root['permissions'])['deny']));
  }

  const gaps: string[] = [];
  if (enabled !== true) gaps.push('sandbox off');
  // Unset is the documented default: the retry is allowed.
  if (allowUnsandboxed !== false) gaps.push('unsandboxed retry allowed');
  const denied = denyWrite.some((raw) => {
    const path = sandboxPath(raw, home);
    return path !== null && pathCovers(path, harbor);
  });
  if (!denied) gaps.push('no denyWrite for it');
  const editDenied = deny.some((rule) => {
    const match = /^Edit\((.*)\)$/.exec(rule.trim());
    if (!match) return false;
    const path = rulePath(match[1] ?? '', home);
    return path !== null && pathCovers(path, harbor);
  });
  if (!editDenied) gaps.push('no Edit deny rule for its file tools');
  return { guarded: gaps.length === 0, gaps };
}

/** `text` as a literal inside a `RegExp`, every metacharacter escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The value of a `key = "..."` line, single or double quoted. */
function tomlStringValue(line: string, key: string): string | undefined {
  const match = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*(["'])(.*?)\\1`).exec(line);
  return match ? match[2] : undefined;
}

/** The strings of a `key = [ ... ]` array starting at `lines[i]`, which may span lines. */
function tomlStringArray(lines: readonly string[], i: number, key: string): string[] | undefined {
  if (!new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*\\[`).test(lines[i] ?? '')) {
    return undefined;
  }
  let text = '';
  for (let j = i; j < lines.length; j += 1) {
    text += `${lines[j]}\n`;
    if ((lines[j] ?? '').includes(']')) break;
  }
  return [...text.matchAll(/(["'])(.*?)\1/g)].map((m) => m[2] ?? '');
}

/**
 * Codex. `layers` are config.toml texts, LOWEST precedence first: the user's,
 * then the project's `.codex/config.toml`. Read as text, as the rest of this
 * package reads config.toml: `sandbox_mode` at the root, and `writable_roots`
 * under `[sandbox_workspace_write]` or as a dotted root key.
 */
export function codexSandboxVerdict(
  layers: readonly string[],
  home: string,
  harbor: string
): SandboxVerdict {
  let mode: string | undefined;
  const roots: string[] = [];
  for (const text of layers) {
    const lines = text.split('\n');
    let table: string | null = null; // null = the root, before any header
    lines.forEach((line, i) => {
      const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
      if (header) {
        table = (header[1] ?? '').trim();
        return;
      }
      if (table === null) {
        mode = tomlStringValue(line, 'sandbox_mode') ?? mode;
        roots.push(...(tomlStringArray(lines, i, 'sandbox_workspace_write.writable_roots') ?? []));
      } else if (table === 'sandbox_workspace_write') {
        roots.push(...(tomlStringArray(lines, i, 'writable_roots') ?? []));
      }
    });
  }

  const gaps: string[] = [];
  if (mode === undefined) gaps.push('sandbox_mode not set');
  else if (mode === 'danger-full-access') gaps.push('sandbox_mode is danger-full-access');
  else if (mode !== 'workspace-write' && mode !== 'read-only') gaps.push(`sandbox_mode is "${mode}"`);
  for (const raw of roots) {
    const path = sandboxPath(raw, home);
    if (path !== null && pathCovers(path, harbor)) gaps.push(`writable_roots has ${raw}`);
  }
  return { guarded: gaps.length === 0, gaps };
}

/** Where Claude Code reads managed settings on this platform. */
export function claudeManagedSettingsPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}
