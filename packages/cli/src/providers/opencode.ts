// OpenCode: Harbor's plugin file and its MCP entry, the read side every agent
// table needs (`registration.ts`, `status`, `doctor`) and the writers.
//
// OpenCode runs no hook commands. Harbor writes one plugin file,
// `<config>/plugins/harbor.js` (`opencode-plugin-source.ts`), that runs the same
// `~/.harbor/bin` scripts as every other agent, and adds one MCP server to the
// config. Both OpenCode lines are served: 2.x (Plugin.define) and 1.x (`server()`),
// read from 2.4.6 and the v1 branch on 2026-12-08.
//
// Facts this file rests on:
// - The config folder is `opencode-paths.ts`'s. Its config is `opencode.jsonc` or
//   `opencode.json` (1.x also reads `config.json`). All are JSONC and people comment
//   them, so the MCP entry is spliced in (`jsonc-edit.ts`) and every comment stays.
// - The entry is written in the 1.x shape, `mcp.harbor`, which 2.x still reads as a
//   legacy server; both decode ignoring keys they do not know. So one entry serves
//   both lines, `codemode: false` included (2.x would otherwise put the tools behind
//   Code Mode). `oauth: false` because the bearer is in the header: without it a remote
//   server is probed for OAuth first.
// - 1.x loads `plugins/*.{js,ts}` files only, 2.x files and folders, so the plugin is
//   a file.

import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { noteOriginalMode } from '../file-modes.js';
import { readIfExists, updateFileLocked } from '../lock.js';
import { harborDir } from '../paths.js';
import { MCP_KEY, type HookPaths } from './claude.js';
import { ConfigParseError, withConfigPath, type ConfigFault } from './config-fault.js';
import { JsoncEditError, parseJsonc, removeEmptyObject, removeMember, setMember } from './jsonc-edit.js';
import {
  OPENCODE_PLUGIN_MARK,
  isOurPluginFile,
  pluginConfig,
  pluginFileContent,
  readPluginConfig,
  type OpenCodePluginConfig,
} from './opencode-plugin-source.js';
import { resolveOpenCodePaths } from './opencode-paths.js';

/**
 * The value the plugin sets `HARBOR_HOST_AGENT` to for every hook it runs.
 *
 * KEEP IN SYNC with `HOST_ENV` in the plugin body and the hook runtime's reader.
 */
export const OPENCODE_HOST_VALUE = 'opencode';

/** The plugin file Harbor owns. OpenCode loads every `*.js` and `*.ts` in `plugins/`. */
export const PLUGIN_FILE_NAME = 'harbor.js';

/**
 * The first line of the plugin Harbor writes. Uninstall deletes the file only when this is
 * in it: a file of the same name without it is somebody else's.
 */
export const PLUGIN_MARKER = OPENCODE_PLUGIN_MARK;

/** The config files OpenCode reads in its config folder, in the order Harbor prefers them. */
const CONFIG_FILE_NAMES = ['opencode.jsonc', 'opencode.json', 'config.json'] as const;

export function pluginPath(home: string = homedir()): string {
  return join(resolveOpenCodePaths(home).pluginsDir, PLUGIN_FILE_NAME);
}

/** The plugin file's text, `''` when there is none. */
export async function readOpenCodePlugin(home?: string): Promise<string> {
  return readIfExists(pluginPath(home ?? homedir()));
}

/** True when this plugin text is Harbor's. */
export function pluginInstalled(text: string): boolean {
  return isOurPluginFile(text);
}

/** Where the plugin writes each session as a Claude Code transcript, for the hooks to read. */
export function openCodeTranscriptDir(): string {
  return join(harborDir(), 'opencode', 'sessions');
}

function configFiles(home: string): string[] {
  const dir = resolveOpenCodePaths(home).configDir;
  return CONFIG_FILE_NAMES.map((name) => join(dir, name));
}

/** The config file Harbor writes: the first that exists, else `opencode.json`. */
export async function configPath(home: string = homedir()): Promise<string> {
  for (const path of configFiles(home)) {
    if ((await readIfExists(path).catch(() => '')) !== '') return path;
  }
  return join(resolveOpenCodePaths(home).configDir, 'opencode.json');
}

/**
 * The config text `status` and `doctor` read: the file that carries Harbor's entry,
 * else the one Harbor would write, `''` when there is none.
 */
export async function readOpenCodeConfig(home?: string): Promise<string> {
  const base = home ?? homedir();
  for (const path of configFiles(base)) {
    const text = await readIfExists(path).catch(() => '');
    if (hasMcpServer(text)) return text;
  }
  return readIfExists(await configPath(base));
}

// ─── MCP entry ─────────────────────────────────────────────────────────

/** Harbor's MCP entry, in the shape both OpenCode lines read (header above). */
export interface OpenCodeMcpServerEntry {
  readonly type: 'remote';
  readonly url: string;
  readonly enabled: true;
  readonly oauth: false;
  readonly codemode: false;
  readonly headers: { readonly Authorization: string };
}

export function buildMcpServerEntry(mcpUrl: string, token: string): OpenCodeMcpServerEntry {
  return {
    type: 'remote',
    url: mcpUrl,
    enabled: true,
    oauth: false,
    codemode: false,
    headers: { Authorization: `Bearer ${token}` },
  };
}

/** A splice error as the parse error `withConfigPath` names the file in. */
function asParseError(err: unknown, label: string): unknown {
  return err instanceof JsoncEditError ? new ConfigParseError(label, err.message) : err;
}

/**
 * Idempotent. The entry goes in `mcp.harbor`; one under 2.x's `mcp.servers.harbor` is
 * removed, so there is never a second, stale copy.
 */
export function mergeMcpServer(existing: string, mcpUrl: string, token: string, label = 'opencode.json'): string {
  try {
    const cleared = removeMember(existing, ['mcp', 'servers'], MCP_KEY);
    return setMember(cleared, ['mcp'], MCP_KEY, buildMcpServerEntry(mcpUrl, token));
  } catch (err) {
    throw asParseError(err, label);
  }
}

/**
 * Takes the entry out, and the `mcp` (or `mcp.servers`) object with it when nothing else is
 * in it, not even a comment: install made it, so a file Harbor only added to reads as before.
 */
export function removeMcpServer(existing: string, label = 'opencode.json'): string {
  try {
    const removed = removeMember(removeMember(existing, ['mcp'], MCP_KEY), ['mcp', 'servers'], MCP_KEY);
    if (removed === existing) return existing;
    return removeEmptyObject(removeEmptyObject(removed, ['mcp'], 'servers'), [], 'mcp');
  } catch (err) {
    throw asParseError(err, label);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Harbor's entry as the file holds it: `mcp.harbor`, else `mcp.servers.harbor`. */
function ourMcpEntry(existing: string): Record<string, unknown> | null {
  if (existing.trim() === '') return null;
  let root: Record<string, unknown>;
  try {
    root = parseJsonc(existing);
  } catch {
    return null;
  }
  const mcp = asRecord(root['mcp']);
  if (mcp === null) return null;
  return asRecord(mcp[MCP_KEY]) ?? asRecord(asRecord(mcp['servers'])?.[MCP_KEY]);
}

/** The bearer currently installed, or null. */
export function readInstalledToken(existing: string): string | null {
  const auth = asRecord(ourMcpEntry(existing)?.['headers'])?.['Authorization'];
  if (typeof auth !== 'string' || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

export function hasMcpServer(existing: string): boolean {
  return readInstalledToken(existing) !== null;
}

/** The MCP URL currently installed, or null. */
export function readInstalledMcpUrl(existing: string): string | null {
  const url = ourMcpEntry(existing)?.['url'];
  return typeof url === 'string' ? url : null;
}

/** Whether Harbor's entry is switched off (`enabled: false`), which OpenCode honours. */
export function mcpServerDisabled(existing: string): boolean {
  return ourMcpEntry(existing)?.['enabled'] === false;
}

async function updateOpenCodeFile(path: string, transform: (existing: string) => string): Promise<void> {
  try {
    await noteOriginalMode(path);
    await updateFileLocked(path, transform);
  } catch (err) {
    throw withConfigPath(path, err);
  }
}

/**
 * Can `init` write OpenCode's config, before it tries? Only a config file can fault:
 * the plugin is Harbor's and rewritten whole.
 */
export async function configFaults(home: string = homedir()): Promise<readonly ConfigFault[]> {
  const faults: ConfigFault[] = [];
  for (const path of configFiles(home)) {
    let text: string;
    try {
      text = await readIfExists(path);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
      continue;
    }
    if (text.trim() === '') continue;
    try {
      parseJsonc(text);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
    }
  }
  return faults;
}

export async function installMcpServer(opts: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly home?: string;
}): Promise<string> {
  const home = opts.home ?? homedir();
  // A plain mkdir, not `ensureConfigDir`: `~/.config/opencode` is the person's folder,
  // and its permissions are theirs.
  await mkdir(resolveOpenCodePaths(home).configDir, { recursive: true });
  const file = await configPath(home);
  // Another config file that still carries an entry (a move between files) loses it.
  for (const other of configFiles(home)) {
    if (other === file) continue;
    if (ourMcpEntry(await readIfExists(other).catch(() => '')) === null) continue;
    await updateOpenCodeFile(other, (existing) => removeMcpServer(existing, other));
  }
  await updateOpenCodeFile(file, (existing) => mergeMcpServer(existing, opts.mcpUrl, opts.token, file));
  return file;
}

/** Remove the entry from every config file that carries one. Returns the file Harbor writes. */
export async function uninstallMcpServer(home: string = homedir()): Promise<string> {
  for (const path of configFiles(home)) {
    if (ourMcpEntry(await readIfExists(path).catch(() => '')) === null) continue;
    await updateOpenCodeFile(path, (existing) => removeMcpServer(existing, path));
  }
  return configPath(home);
}

// ─── The plugin file ───────────────────────────────────────────────────

/** Write the plugin. A stranger's `harbor.js` is refused, never overwritten. */
export async function installPlugin(
  hooks: HookPaths,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const path = pluginPath(home);
  const existing = await readIfExists(path).catch(() => '');
  if (existing !== '' && !isOurPluginFile(existing)) {
    throw new Error(`${path} is not Harbor's plugin. Rename it, then run harbor init again.`);
  }
  await mkdir(resolveOpenCodePaths(home).pluginsDir, { recursive: true });
  const content = pluginFileContent(pluginConfig(hooks, openCodeTranscriptDir(), platform));
  await updateOpenCodeFile(path, () => content);
  return path;
}

/** Delete the plugin, only when it is Harbor's. */
export async function uninstallPlugin(home: string = homedir()): Promise<string> {
  const path = pluginPath(home);
  if (isOurPluginFile(await readIfExists(path).catch(() => ''))) {
    try {
      await rm(path, { force: true });
    } catch (err) {
      throw withConfigPath(path, err);
    }
  }
  return path;
}

export interface InstalledPlugin {
  /** Harbor's plugin file is there. */
  readonly installed: boolean;
  /** A file of that name that is not Harbor's. */
  readonly foreign: boolean;
  /** The config it was written with, for `doctor` to check the hook paths. */
  readonly config: OpenCodePluginConfig | null;
}

export function readInstalledPlugin(text: string): InstalledPlugin {
  if (text === '') return { installed: false, foreign: false, config: null };
  if (!isOurPluginFile(text)) return { installed: false, foreign: true, config: null };
  return { installed: true, foreign: false, config: readPluginConfig(text) };
}

// ─── Which OpenCode ────────────────────────────────────────────────────

/** The major version in `opencode --version` output, or null. */
export function parseOpenCodeMajor(versionOutput: string): number | null {
  const match = /(\d+)\.\d+\.\d+/.exec(versionOutput);
  return match === null ? null : Number(match[1]);
}

/** Ask the installed `opencode` its major version: 2, 1, or null when it did not say. Never throws. */
export function openCodeMajor(command = 'opencode', timeoutMs = 5000): Promise<number | null> {
  return new Promise((done) => {
    try {
      execFile(command, ['--version'], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        done(err ? null : parseOpenCodeMajor(String(stdout)));
      });
    } catch {
      done(null);
    }
  });
}
