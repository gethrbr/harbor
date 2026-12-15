// Harbor in Antigravity CLI (`agy`): its hooks and its MCP entry.
//
// What this file relies on, read off agy 1.5.31 (its own docs in
// `~/.gemini/antigravity-cli/builtin/skills/agy-customizations/docs/`, and checked against
// the binary with a scratch HOME):
//
// - The user's hooks live in `~/.gemini/config/hooks.json`. agy once kept them in
//   `~/.gemini/antigravity-cli/hooks.json` and moves that file into `config/` the first
//   time it starts (it leaves a `.migrated` marker), so a file written to the old place
//   on a machine that already moved is never read.
// - Each top-level key of `hooks.json` is one named hook, and agy runs every named hook's
//   handlers for an event in turn. Harbor owns the `harbor` key alone: it writes, reads
//   and removes that key, and never touches another.
// - `PreToolUse` and `PostToolUse` take groups (`{matcher, hooks: [...]}`, `*` for every
//   tool); `PreInvocation` and `Stop` take the handlers themselves. A handler is
//   `{type: "command", command, timeout}`, the timeout in SECONDS, run by `sh -c` (Windows:
//   `cmd /c`). There is no per-handler `env`, so the host variable is set in the command.
// - agy writes JSON on stdin and parses stdout strictly; `hooks/_host.mjs` turns Harbor's
//   answers into agy's shapes, and a hook that fails lets agy go on (fail open).
// - Its MCP servers are in `~/.gemini/config/mcp_config.json`, `{mcpServers: {<name>:
//   {serverUrl, headers, disabled}}}`: what `agy mcp add --header ... harbor <url>` writes.

import { homedir } from 'node:os';
import { join } from 'node:path';

import { noteOriginalMode } from '../file-modes.js';
import { ensureConfigDir, readIfExists, updateFileLocked } from '../lock.js';
import {
  HOOK_CAPTURE_BASENAME,
  HOOK_CONTEXT_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  MCP_KEY,
  serialise,
  windowsHookName,
  type HookPaths,
} from './claude.js';
import { withConfigPath, type ConfigFault } from './config-fault.js';
import { assertRoundTrips, parseJsoncRoot, shellQuote, stripJsonComments } from './cursor.js';

/**
 * The variable every Harbor command sets, and its value here. KEEP IN SYNC with
 * `hostIsAntigravity` in `hooks/_host.mjs`, the reader: drift would answer agy in
 * Claude Code's shape, which agy's strict parser throws away, so no rule would land and no
 * guardrail would hold.
 */
export const ANTIGRAVITY_HOST_ENV = 'HARBOR_HOST_AGENT';
export const ANTIGRAVITY_HOST_VALUE = 'antigravity';

/** The one key of `hooks.json` that is Harbor's. */
export const HOOKS_KEY = 'harbor';

const HOOKS_LABEL = 'hooks.json';
const MCP_LABEL = 'mcp_config.json';

/** Where agy keeps the files Harbor writes. */
export interface AntigravityPaths {
  /** `~/.gemini/antigravity-cli`: agy's own folder, there once agy has run. */
  readonly appDir: string;
  /** `~/.gemini/config`: the user's customizations. */
  readonly configDir: string;
  readonly hooksFile: string;
  readonly mcpFile: string;
}

export function resolveAntigravityPaths(home: string = homedir()): AntigravityPaths {
  const configDir = join(home, '.gemini', 'config');
  return {
    appDir: join(home, '.gemini', 'antigravity-cli'),
    configDir,
    hooksFile: join(configDir, 'hooks.json'),
    mcpFile: join(configDir, 'mcp_config.json'),
  };
}

/** Timeouts, in seconds: Claude Code's budgets for the same scripts. */
const CONTEXT_TIMEOUT_S = 8;
const CAPTURE_TIMEOUT_S = 10;
const TOOLCONTEXT_TIMEOUT_S = 5;

/**
 * agy's events, and what each runs:
 * - `PreInvocation` is recall. It fires before every model call; the host adapter reads only
 *   the turn's first (`invocationNum` 0) as the person's prompt, and the rest say nothing.
 *   No `SessionStart` entry: the first prompt's recall is the session's first bundle, as on
 *   Gemini CLI, and a second recall there would serve it twice.
 * - `Stop` is the turn's end: the capture pass and the turn's report. agy has no session
 *   end, so no `session-report.mjs` (it does nothing at a `Stop`): as with Codex, the next
 *   session's drain closes the session.
 * - `PreToolUse` is the guardrail, `PostToolUse` the tool-time rules and the files touched.
 *   Neither can hand the model text, so `hooks/_host.mjs` keeps their context for the next
 *   `PreInvocation`, before the model reads the tool's result.
 */
interface Registration {
  readonly event: 'PreInvocation' | 'Stop' | 'PreToolUse' | 'PostToolUse';
  readonly path: keyof HookPaths;
  readonly timeout: number;
}

const REGISTRATIONS: readonly Registration[] = [
  { event: 'PreInvocation', path: 'contextHookPath', timeout: CONTEXT_TIMEOUT_S },
  { event: 'Stop', path: 'captureHookPath', timeout: CAPTURE_TIMEOUT_S },
  { event: 'PreToolUse', path: 'toolContextHookPath', timeout: TOOLCONTEXT_TIMEOUT_S },
  { event: 'PostToolUse', path: 'toolContextHookPath', timeout: TOOLCONTEXT_TIMEOUT_S },
];

/** The events Harbor's key carries. */
export const MANAGED_HOOK_EVENTS: readonly string[] = [...new Set(REGISTRATIONS.map((row) => row.event))];

/** Tool events take a matcher group; the others take handlers directly. */
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

const HOOK_BASENAMES: readonly string[] = [HOOK_CONTEXT_BASENAME, HOOK_CAPTURE_BASENAME, HOOK_TOOLCONTEXT_BASENAME];

/** A `cmd` double-quoted string. */
function cmdQuote(path: string): string {
  return `"${path.replace(/"/g, '""')}"`;
}

/** The command line for one script: the host variable, then the script. */
export function hookCommand(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return `set "${ANTIGRAVITY_HOST_ENV}=${ANTIGRAVITY_HOST_VALUE}" && ${cmdQuote(windowsHookName(path))}`;
  }
  return `${ANTIGRAVITY_HOST_ENV}=${ANTIGRAVITY_HOST_VALUE} ${shellQuote(path)}`;
}

/** The script a command runs, unquoted, or '' when it is not one of Harbor's. */
export function hookScriptOf(command: unknown): string {
  if (typeof command !== 'string') return '';
  const script = command
    .trim()
    .replace(/^set\s+"[^"]*"\s*&&\s*/i, '')
    .replace(new RegExp(`^${ANTIGRAVITY_HOST_ENV}=\\S+\\s+`), '')
    .replace(/^['"]|['"]$/g, '')
    .replace(/'\\''/g, "'")
    .replace(/""/g, '"');
  const base = script.split(/[\\/]/).pop()?.replace(/\.exe$/i, '.mjs');
  return base !== undefined && HOOK_BASENAMES.includes(base) ? script : '';
}

/** Harbor's named hook, for these scripts. */
export function harborHook(paths: HookPaths, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const hook: Record<string, unknown[]> = {};
  for (const row of REGISTRATIONS) {
    const handler = { type: 'command', command: hookCommand(paths[row.path], platform), timeout: row.timeout };
    const entry = TOOL_EVENTS.has(row.event) ? { matcher: '*', hooks: [handler] } : handler;
    (hook[row.event] ??= []).push(entry);
  }
  return hook;
}

/** `hooks.json` with Harbor's key set to its hook now. Every other key stays as it was. */
export function mergeHooks(existing: string, paths: HookPaths, platform: NodeJS.Platform = process.platform): string {
  const { root, hadComments } = parseJsoncRoot(existing, true, HOOKS_LABEL);
  assertRoundTrips(hadComments, HOOKS_LABEL);
  root[HOOKS_KEY] = harborHook(paths, platform);
  return serialise(root);
}

/** `hooks.json` without Harbor's key; the same bytes when it had none. */
export function removeHooks(existing: string): string {
  if (existing.trim() === '') return existing;
  const { root, hadComments } = parseJsoncRoot(existing, false, HOOKS_LABEL);
  if (!(HOOKS_KEY in root)) return existing;
  assertRoundTrips(hadComments, HOOKS_LABEL);
  delete root[HOOKS_KEY];
  return serialise(root);
}

/** Never throws: an unreadable file is one that carries nothing of Harbor's. */
function parseQuietly(existing: string): Record<string, unknown> | null {
  if (existing.trim() === '') return null;
  try {
    const root: unknown = JSON.parse(stripJsonComments(existing).text);
    return root !== null && typeof root === 'object' && !Array.isArray(root) ? (root as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface InstalledHooks {
  /** Harbor's key holds at least one of its scripts. */
  readonly installed: boolean;
  /** Script paths found, unquoted, so `doctor` can report a stale one. */
  readonly commands: readonly string[];
  /** Which events carry one of Harbor's scripts. */
  readonly events: readonly string[];
  /** Harbor's key says `"enabled": false`: agy runs none of it. */
  readonly disabled: boolean;
}

function handlersOf(entry: unknown): unknown[] {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const record = entry as Record<string, unknown>;
  return Array.isArray(record.hooks) ? record.hooks : [record];
}

export function readInstalledHooks(existing: string): InstalledHooks {
  const commands: string[] = [];
  const events: string[] = [];
  const hook = parseQuietly(existing)?.[HOOKS_KEY];
  if (hook === null || hook === undefined || typeof hook !== 'object' || Array.isArray(hook)) {
    return { installed: false, commands, events, disabled: false };
  }
  const record = hook as Record<string, unknown>;
  for (const event of MANAGED_HOOK_EVENTS) {
    const entries = record[event];
    if (!Array.isArray(entries)) continue;
    const before = commands.length;
    for (const handler of entries.flatMap(handlersOf)) {
      const script = hookScriptOf((handler as Record<string, unknown> | null)?.command);
      if (script !== '') commands.push(script);
    }
    if (commands.length > before) events.push(event);
  }
  return { installed: commands.length > 0, commands, events, disabled: record.enabled === false };
}

export function hasHooks(existing: string): boolean {
  return readInstalledHooks(existing).installed;
}

// ─── MCP entry ─────────────────────────────────────────────────────────

/** Harbor's entry, as `agy mcp add --header "Authorization: Bearer <token>" harbor <url>` writes it. */
export interface AntigravityMcpServerEntry {
  readonly serverUrl: string;
  readonly headers: { readonly Authorization: string };
  readonly disabled: false;
}

export function buildMcpServerEntry(mcpUrl: string, token: string): AntigravityMcpServerEntry {
  return { serverUrl: mcpUrl, headers: { Authorization: `Bearer ${token}` }, disabled: false };
}

function serversObject(root: Record<string, unknown>, create: boolean): Record<string, unknown> | null {
  let servers = root.mcpServers;
  if (servers === undefined) {
    if (!create) return null;
    servers = {};
    root.mcpServers = servers;
  }
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`${MCP_LABEL} \`mcpServers\` is not an object`);
  }
  return servers as Record<string, unknown>;
}

/** Idempotent: the `harbor` entry is replaced whole on every call. */
export function mergeMcpServer(existing: string, mcpUrl: string, token: string): string {
  const { root, hadComments } = parseJsoncRoot(existing, true, MCP_LABEL);
  assertRoundTrips(hadComments, MCP_LABEL);
  const servers = serversObject(root, true);
  if (servers === null) return serialise(root);
  servers[MCP_KEY] = buildMcpServerEntry(mcpUrl, token);
  return serialise(root);
}

export function removeMcpServer(existing: string): string {
  if (existing.trim() === '') return existing;
  const { root, hadComments } = parseJsoncRoot(existing, false, MCP_LABEL);
  const servers = serversObject(root, false);
  if (servers === null || !(MCP_KEY in servers)) return existing;
  assertRoundTrips(hadComments, MCP_LABEL);
  delete servers[MCP_KEY];
  if (Object.keys(servers).length === 0) delete root.mcpServers;
  return serialise(root);
}

function ourEntry(existing: string): Record<string, unknown> | null {
  const servers = parseQuietly(existing)?.mcpServers;
  if (servers === null || servers === undefined || typeof servers !== 'object') return null;
  const entry = (servers as Record<string, unknown>)[MCP_KEY];
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
}

/** The bearer installed now, or null. */
export function readInstalledToken(existing: string): string | null {
  const auth = (ourEntry(existing)?.headers as Record<string, unknown> | undefined)?.Authorization;
  if (typeof auth !== 'string' || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

export function hasMcpServer(existing: string): boolean {
  return readInstalledToken(existing) !== null;
}

/** The MCP URL installed now (`serverUrl`, or `url`), or null. */
export function readInstalledMcpUrl(existing: string): string | null {
  const entry = ourEntry(existing);
  if (typeof entry?.serverUrl === 'string') return entry.serverUrl;
  return typeof entry?.url === 'string' ? entry.url : null;
}

// ─── File-level operations ─────────────────────────────────────────────

async function update(path: string, transform: (existing: string) => string): Promise<void> {
  try {
    await noteOriginalMode(path);
    await updateFileLocked(path, transform);
  } catch (err) {
    throw withConfigPath(path, err);
  }
}

/** Can `init` write agy's two files, before it tries? */
export async function configFaults(home?: string): Promise<readonly ConfigFault[]> {
  const paths = resolveAntigravityPaths(home ?? homedir());
  const faults: ConfigFault[] = [];
  for (const [path, label] of [
    [paths.hooksFile, HOOKS_LABEL],
    [paths.mcpFile, MCP_LABEL],
  ] as const) {
    try {
      const existing = await readIfExists(path);
      if (existing.trim() === '') continue;
      const { hadComments } = parseJsoncRoot(existing, false, label);
      assertRoundTrips(hadComments, label);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
    }
  }
  return faults;
}

export async function readHooksFile(home?: string): Promise<string> {
  return readIfExists(resolveAntigravityPaths(home ?? homedir()).hooksFile);
}

export async function readMcpFile(home?: string): Promise<string> {
  return readIfExists(resolveAntigravityPaths(home ?? homedir()).mcpFile);
}

export async function installMcpServer(opts: { readonly mcpUrl: string; readonly token: string; readonly home?: string }): Promise<string> {
  const paths = resolveAntigravityPaths(opts.home ?? homedir());
  await ensureConfigDir(paths.configDir);
  await update(paths.mcpFile, (existing) => mergeMcpServer(existing, opts.mcpUrl, opts.token));
  return paths.mcpFile;
}

export async function uninstallMcpServer(home?: string): Promise<string> {
  const { mcpFile } = resolveAntigravityPaths(home ?? homedir());
  if (hasMcpServer(await readIfExists(mcpFile))) await update(mcpFile, removeMcpServer);
  return mcpFile;
}

export async function installHooks(paths: HookPaths, home?: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const agy = resolveAntigravityPaths(home ?? homedir());
  await ensureConfigDir(agy.configDir);
  await update(agy.hooksFile, (existing) => mergeHooks(existing, paths, platform));
  return agy.hooksFile;
}

export async function uninstallHooks(home?: string): Promise<string> {
  const { hooksFile } = resolveAntigravityPaths(home ?? homedir());
  const existing = await readIfExists(hooksFile);
  if (parseQuietly(existing)?.[HOOKS_KEY] !== undefined) await update(hooksFile, removeHooks);
  return hooksFile;
}
