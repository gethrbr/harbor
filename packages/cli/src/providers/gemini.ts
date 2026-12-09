// `~/.gemini/settings.json`: Harbor's hook registrations and MCP entry for
// Gemini CLI. One file holds both, and it is the person's own settings file, so
// every write is a merge that keeps everything else in it.
//
// What this file relies on, read off Gemini CLI's source (core `hooks/`,
// `mcp-client.ts`, v0.40 to v0.72):
//
// - Hooks live under `hooks.<Event>` as Claude Code's groups do,
//   `{matcher?, hooks: [{type: "command", command, timeout, name, env}]}`, with
//   the timeout in MILLISECONDS. A tool matcher is a regular expression tested
//   unanchored against the tool name; an empty or `*` matcher matches all.
// - Each entry's `env` is handed to the process it spawns, so Harbor names the
//   host the way it does for Copilot: `HARBOR_HOST_AGENT=gemini`.
// - A hook says no with a top-level `decision: "deny"` (or `"block"`) and
//   `reason`. Exit code 2 also blocks; any other failure lets the call through,
//   so a crashed guardrail fails open. `hooks/_host.mjs` turns Claude-shaped
//   output into this shape.
// - On Windows Gemini runs hook commands through PowerShell, so the entry runs
//   the `.exe` twin with `&`.
// - The MCP entry is `{type: "http", url, headers}`, Claude's own shape.
// - The file may carry comments (Gemini strips them). Harbor never rewrites a
//   file with comments: it says so instead (`assertRoundTrips`).

import { homedir } from 'node:os';

import { noteOriginalMode } from '../file-modes.js';
import { ensureConfigDir, readIfExists, updateFileLocked } from '../lock.js';
import {
  HOOK_CAPTURE_BASENAME,
  HOOK_COMPACT_BASENAME,
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  MCP_KEY,
  deleteAllOurKeys,
  serialise,
  windowsHookName,
  type HookPaths,
} from './claude.js';
import { withConfigPath, type ConfigFault } from './config-fault.js';
import { assertRoundTrips, parseJsoncRoot, shellQuote, stripJsonComments } from './cursor.js';
import { resolveGeminiPaths } from './gemini-paths.js';
import { isUnrunnableCommandEntry } from './hook-entry.js';

/**
 * The variable every Harbor entry sets, and its value here.
 *
 * KEEP IN SYNC with `HOST_AGENT_ENV` and `hostIsGemini` in `hooks/_host.mjs`, the only
 * reader. Drift would answer Gemini in Claude Code's output shape, which Gemini ignores:
 * every guardrail would let the call through.
 */
export const GEMINI_HOST_ENV = 'HARBOR_HOST_AGENT';
export const GEMINI_HOST_VALUE = 'gemini';

const SETTINGS_LABEL = 'settings.json';

/**
 * Timeouts, in milliseconds. Claude's budgets, for the reason `copilot.ts` gives: the
 * same scripts run, and one set of numbers is worth more than a tuned one.
 */
const HOOK_CONTEXT_TIMEOUT_MS = 8_000;
const HOOK_REPORT_TIMEOUT_MS = 5_000;
const HOOK_CAPTURE_TIMEOUT_MS = 10_000;
const HOOK_TOOLCONTEXT_TIMEOUT_MS = 5_000;
const HOOK_COMPACT_TIMEOUT_MS = 2_000;

/**
 * Before a tool runs: the shell, the two file writers, and every MCP tool
 * (`mcp_<server>_<tool>`). Anchored, because Gemini tests the pattern unanchored and
 * `replace` would otherwise match any tool with that word in it.
 */
const BEFORE_TOOL_MATCHER = '^(run_shell_command|write_file|replace)$|^mcp_';

/** After a tool ran: an edit or a read brings the rules for that file, a search for its term. */
const AFTER_TOOL_MATCHER = '^(write_file|replace|read_file|run_shell_command|grep_search|search_file_content)$';

/**
 * Gemini's events, and what each one runs.
 *
 * - `BeforeAgent` is the prompt: its `hookSpecificOutput.additionalContext` reaches the
 *   model before it answers, so recall rides it, as on Claude's `UserPromptSubmit`.
 * - `AfterAgent` is the turn's end: a `deny` there makes Gemini run one more turn with the
 *   reason as the prompt, which is the capture ask Claude's `Stop` block makes.
 * - `PreCompress` sets the compaction latch; Gemini reports no compaction on
 *   `SessionStart`, so the next prompt's recall re-serves the bundle, as on Copilot.
 * - No `SessionStart` entry: recall's first-turn bundle already rides the first prompt.
 */
const EVENT_BEFORE_AGENT = 'BeforeAgent';
const EVENT_AFTER_AGENT = 'AfterAgent';
const EVENT_SESSION_END = 'SessionEnd';
const EVENT_PRE_COMPRESS = 'PreCompress';
const EVENT_BEFORE_TOOL = 'BeforeTool';
const EVENT_AFTER_TOOL = 'AfterTool';

export const MANAGED_HOOK_EVENTS: readonly string[] = [
  EVENT_BEFORE_AGENT,
  EVENT_AFTER_AGENT,
  EVENT_SESSION_END,
  EVENT_PRE_COMPRESS,
  EVENT_BEFORE_TOOL,
  EVENT_AFTER_TOOL,
];

interface GeminiHookRegistration {
  readonly event: string;
  readonly path: keyof HookPaths;
  readonly timeout: number;
  /** Shown in Gemini's `/hooks` list, and the key `hooksConfig.disabled` turns one off by. */
  readonly name: string;
  readonly matcher?: string;
}

/** Every group `mergeHooks` writes, in the order it writes them. */
const GEMINI_HOOK_REGISTRATIONS: readonly GeminiHookRegistration[] = [
  { event: EVENT_BEFORE_AGENT, path: 'contextHookPath', timeout: HOOK_CONTEXT_TIMEOUT_MS, name: 'harbor-recall' },
  { event: EVENT_AFTER_AGENT, path: 'captureHookPath', timeout: HOOK_CAPTURE_TIMEOUT_MS, name: 'harbor-capture' },
  { event: EVENT_SESSION_END, path: 'reportHookPath', timeout: HOOK_REPORT_TIMEOUT_MS, name: 'harbor-report' },
  { event: EVENT_PRE_COMPRESS, path: 'compactHookPath', timeout: HOOK_COMPACT_TIMEOUT_MS, name: 'harbor-compact' },
  {
    event: EVENT_BEFORE_TOOL,
    path: 'toolContextHookPath',
    timeout: HOOK_TOOLCONTEXT_TIMEOUT_MS,
    name: 'harbor-guard',
    matcher: BEFORE_TOOL_MATCHER,
  },
  {
    event: EVENT_AFTER_TOOL,
    path: 'toolContextHookPath',
    timeout: HOOK_TOOLCONTEXT_TIMEOUT_MS,
    name: 'harbor-tool-context',
    matcher: AFTER_TOOL_MATCHER,
  },
];

/** The names Harbor's entries carry, for `doctor`'s `hooksConfig.disabled` check. */
export const HOOK_NAMES: readonly string[] = GEMINI_HOOK_REGISTRATIONS.map((row) => row.name);

const HOOK_BASENAMES: readonly string[] = [
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_CAPTURE_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  HOOK_COMPACT_BASENAME,
];

// ─── Hook commands ─────────────────────────────────────────────────────

/**
 * The script a `command` runs: PowerShell's `& ` dropped, then the quotes, then the
 * Windows twin's `.exe` read as the `.mjs` it stands for.
 */
function hookScriptPath(command: string): string {
  return command
    .trim()
    .replace(/^&\s+/, '')
    .replace(/^['"]|['"]$/g, '')
    .replace(/''/g, "'");
}

/** Identity by script basename, the rule every sibling provider uses. */
export function isOurHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const base = hookScriptPath(command).split(/[\\/]/).pop()?.replace(/\.exe$/i, '.mjs');
  return base !== undefined && HOOK_BASENAMES.includes(base);
}

/** A PowerShell single-quoted string: `'` doubles inside it. */
function psQuote(path: string): string {
  return `'${path.replace(/'/g, "''")}'`;
}

/** The command line for one script on this platform. */
export function hookCommand(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `& ${psQuote(windowsHookName(path))}` : shellQuote(path);
}

function hookGroup(row: GeminiHookRegistration, command: string): Record<string, unknown> {
  return {
    ...(row.matcher === undefined ? {} : { matcher: row.matcher }),
    hooks: [
      {
        type: 'command',
        name: row.name,
        command,
        timeout: row.timeout,
        env: { [GEMINI_HOST_ENV]: GEMINI_HOST_VALUE },
      },
    ],
  };
}

/** One event's groups with every one of our entries taken out; foreign entries stay as they were. */
function stripOurHooks(event: unknown): unknown[] {
  if (!Array.isArray(event)) return [];
  const out: unknown[] = [];
  for (const group of event) {
    if (group === null || typeof group !== 'object' || Array.isArray(group)) {
      out.push(group);
      continue;
    }
    const record = group as Record<string, unknown>;
    if (!Array.isArray(record.hooks)) {
      out.push(group);
      continue;
    }
    const kept = (record.hooks as unknown[]).filter((hook) => {
      if (hook === null || typeof hook !== 'object' || Array.isArray(hook)) return true;
      if (isUnrunnableCommandEntry(hook)) return false;
      return !isOurHookCommand((hook as Record<string, unknown>).command);
    });
    if (kept.length === 0) continue;
    out.push({ ...record, hooks: kept });
  }
  return out;
}

function hooksObject(root: Record<string, unknown>, create: boolean): Record<string, unknown> | null {
  let hooks = root.hooks;
  if (hooks === undefined) {
    if (!create) return null;
    hooks = {};
    root.hooks = hooks;
  }
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error(`${SETTINGS_LABEL} \`hooks\` is not an object`);
  }
  return hooks as Record<string, unknown>;
}

/** Idempotent: our prior entries are stripped first, so a re-install never doubles them. */
export function mergeHooks(
  existing: string,
  paths: HookPaths,
  platform: NodeJS.Platform = process.platform
): string {
  const { root, hadComments } = parseJsoncRoot(existing, true, SETTINGS_LABEL);
  assertRoundTrips(hadComments, SETTINGS_LABEL);
  const hooks = hooksObject(root, true);
  if (hooks === null) return serialise(root);
  for (const event of MANAGED_HOOK_EVENTS) hooks[event] = stripOurHooks(hooks[event]);
  for (const row of GEMINI_HOOK_REGISTRATIONS) {
    (hooks[row.event] as unknown[]).push(hookGroup(row, hookCommand(paths[row.path], platform)));
  }
  return serialise(root);
}

/** Leaves no cruft: an emptied event key goes, and an emptied `hooks` too. */
export function removeHooks(existing: string): string {
  if (existing.trim() === '') return existing;
  const { root, hadComments } = parseJsoncRoot(existing, false, SETTINGS_LABEL);
  const hooks = hooksObject(root, false);
  if (hooks === null) return existing;
  const before = JSON.stringify(hooks);
  for (const event of MANAGED_HOOK_EVENTS) {
    if (!(event in hooks)) continue;
    const stripped = stripOurHooks(hooks[event]);
    if (stripped.length === 0) delete hooks[event];
    else hooks[event] = stripped;
  }
  // Nothing of ours was there: hand the bytes back untouched, comments and all.
  if (JSON.stringify(hooks) === before) return existing;
  assertRoundTrips(hadComments, SETTINGS_LABEL);
  if (Object.keys(hooks).length === 0) delete root.hooks;
  return serialise(root);
}

export interface InstalledHooks {
  /** ANY of ours is live. See the Claude twin for why this is not "complete". */
  readonly installed: boolean;
  /** Script paths found, unquoted, so `doctor` can report a stale one. */
  readonly commands: readonly string[];
  /** Which of `MANAGED_HOOK_EVENTS` carry one of our commands. */
  readonly events: readonly string[];
}

/** Never throws: an unreadable file is one that carries nothing of ours. */
function parseQuietly(existing: string): Record<string, unknown> | null {
  if (existing.trim() === '') return null;
  try {
    const root: unknown = JSON.parse(stripJsonComments(existing).text);
    return root !== null && typeof root === 'object' && !Array.isArray(root)
      ? (root as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readInstalledHooks(existing: string): InstalledHooks {
  const commands: string[] = [];
  const events: string[] = [];
  const hooks = parseQuietly(existing)?.hooks;
  if (hooks === null || hooks === undefined || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return { installed: false, commands, events };
  }
  for (const event of MANAGED_HOOK_EVENTS) {
    const groups = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(groups)) continue;
    const before = commands.length;
    for (const group of groups) {
      const entries = (group as Record<string, unknown> | null)?.hooks;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const command = (entry as Record<string, unknown> | null)?.command;
        if (isOurHookCommand(command)) commands.push(hookScriptPath(String(command)));
      }
    }
    if (commands.length > before) events.push(event);
  }
  return { installed: commands.length > 0, commands, events };
}

export function hasHooks(existing: string): boolean {
  return readInstalledHooks(existing).installed;
}

/**
 * Why Gemini would run none of Harbor's hooks although they are written, or `null`.
 *
 * `hooksConfig.enabled: false` turns the whole hook system off (default on), and a name in
 * `hooksConfig.disabled` turns that one entry off. Either reads as installed everywhere else.
 */
export function hooksSwitchedOff(existing: string): string | null {
  const config = parseQuietly(existing)?.hooksConfig as Record<string, unknown> | undefined;
  if (config === undefined || config === null || typeof config !== 'object') return null;
  if (config.enabled === false) return 'hooksConfig.enabled is false, so Gemini runs no hooks';
  const disabled = Array.isArray(config.disabled) ? config.disabled : [];
  const ours = HOOK_NAMES.filter((name) => disabled.includes(name));
  return ours.length === 0 ? null : `hooksConfig.disabled turns off ${ours.join(', ')}`;
}

// ─── MCP entry ─────────────────────────────────────────────────────────

export interface GeminiMcpServerEntry {
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
  /**
   * Gemini's per-server switch that skips its "Allow execution of MCP tool?"
   * question. Gemini offers no lasting "always allow" (only per session), so
   * without it every session stopped on every Harbor call. Harbor's tools only
   * read and write the person's own Harbor, never files or commands; only this
   * entry is trusted, never another server.
   */
  readonly trust: true;
}

export function buildMcpServerEntry(mcpUrl: string, token: string): GeminiMcpServerEntry {
  return { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` }, trust: true };
}

function serversObject(root: Record<string, unknown>, create: boolean): Record<string, unknown> | null {
  let servers = root.mcpServers;
  if (servers === undefined) {
    if (!create) return null;
    servers = {};
    root.mcpServers = servers;
  }
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`${SETTINGS_LABEL} \`mcpServers\` is not an object`);
  }
  return servers as Record<string, unknown>;
}

/** Idempotent: the `harbor` key is replaced whole on every call. */
export function mergeMcpServer(existing: string, mcpUrl: string, token: string): string {
  const { root, hadComments } = parseJsoncRoot(existing, true, SETTINGS_LABEL);
  assertRoundTrips(hadComments, SETTINGS_LABEL);
  const servers = serversObject(root, true);
  if (servers === null) return serialise(root);
  deleteAllOurKeys(servers);
  servers[MCP_KEY] = buildMcpServerEntry(mcpUrl, token);
  return serialise(root);
}

export function removeMcpServer(existing: string): string {
  if (existing.trim() === '') return existing;
  const { root, hadComments } = parseJsoncRoot(existing, false, SETTINGS_LABEL);
  const servers = serversObject(root, false);
  if (servers === null || !(MCP_KEY in servers)) return existing;
  assertRoundTrips(hadComments, SETTINGS_LABEL);
  deleteAllOurKeys(servers);
  if (Object.keys(servers).length === 0) delete root.mcpServers;
  return serialise(root);
}

function ourEntry(existing: string): Record<string, unknown> | null {
  const servers = parseQuietly(existing)?.mcpServers;
  if (servers === null || servers === undefined || typeof servers !== 'object') return null;
  const entry = (servers as Record<string, unknown>)[MCP_KEY];
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)
    : null;
}

/** The bearer currently installed, or null. */
export function readInstalledToken(existing: string): string | null {
  const headers = ourEntry(existing)?.headers as Record<string, unknown> | undefined;
  const auth = headers?.Authorization;
  if (typeof auth !== 'string' || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

export function hasMcpServer(existing: string): boolean {
  return readInstalledToken(existing) !== null;
}

/** The MCP URL currently installed (`url`, or the older `httpUrl`), or null. */
export function readInstalledMcpUrl(existing: string): string | null {
  const entry = ourEntry(existing);
  if (typeof entry?.url === 'string') return entry.url;
  return typeof entry?.httpUrl === 'string' ? entry.httpUrl : null;
}

// ─── File-level operations ─────────────────────────────────────────────

async function updateSettings(path: string, transform: (existing: string) => string): Promise<void> {
  try {
    await noteOriginalMode(path);
    await updateFileLocked(path, transform);
  } catch (err) {
    throw withConfigPath(path, err);
  }
}

/** Can `init` write Gemini's settings file, before it tries? */
export async function configFaults(home?: string): Promise<readonly ConfigFault[]> {
  const { settingsFile } = resolveGeminiPaths(home ?? homedir());
  let existing: string;
  try {
    existing = await readIfExists(settingsFile);
  } catch (err) {
    return [{ path: settingsFile, detail: (err as Error).message }];
  }
  if (existing.trim().length === 0) return [];
  try {
    const { hadComments } = parseJsoncRoot(existing, false, SETTINGS_LABEL);
    assertRoundTrips(hadComments, SETTINGS_LABEL);
    return [];
  } catch (err) {
    return [{ path: settingsFile, detail: (err as Error).message }];
  }
}

/** The settings file's text, `''` when there is none. Hooks and MCP share it. */
export async function readGeminiSettings(home?: string): Promise<string> {
  return readIfExists(resolveGeminiPaths(home ?? homedir()).settingsFile);
}

export async function installMcpServer(opts: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly home?: string;
}): Promise<string> {
  const paths = resolveGeminiPaths(opts.home ?? homedir());
  await ensureConfigDir(paths.geminiDir);
  await updateSettings(paths.settingsFile, (existing) => mergeMcpServer(existing, opts.mcpUrl, opts.token));
  return paths.settingsFile;
}

export async function uninstallMcpServer(home?: string): Promise<string> {
  const paths = resolveGeminiPaths(home ?? homedir());
  await updateSettings(paths.settingsFile, (existing) => removeMcpServer(existing));
  return paths.settingsFile;
}

export async function installHooks(
  paths: HookPaths,
  home?: string,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const gemini = resolveGeminiPaths(home ?? homedir());
  await ensureConfigDir(gemini.geminiDir);
  await updateSettings(gemini.settingsFile, (existing) => mergeHooks(existing, paths, platform));
  return gemini.settingsFile;
}

export async function uninstallHooks(home?: string): Promise<string> {
  const { settingsFile } = resolveGeminiPaths(home ?? homedir());
  const existing = await readIfExists(settingsFile);
  if (hasHooks(existing)) await updateSettings(settingsFile, (text) => removeHooks(text));
  return settingsFile;
}
