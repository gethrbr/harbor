// `$COPILOT_HOME/hooks/harbor.json` + `$COPILOT_HOME/mcp-config.json`: the hook
// registrations and the MCP entry for GitHub Copilot CLI.
//
// Copilot runs every entry in every `*.json` under `hooks/`, so Harbor writes one
// hook file of its own and never merges into a file somebody else edits. The MCP
// entry is the one merge, into the shared `mcp-config.json`.
//
// The event name picks the payload dialect: `PreToolUse` gets Claude's
// snake_case and tool names, so this file uses Claude's spelling. Copilot names
// an MCP tool `<server>-<tool>`, so the MCP arm needs its own pattern. Entries carry
// `env: {HARBOR_HOST_AGENT: "copilot"}`. A preToolUse hook that exits non-zero
// (other than 2) denies the tool call, so the hooks exit 0 on every path.

import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { noteOriginalMode } from '../file-modes.js';
import { ensureConfigDir, readIfExists, updateFileLocked } from '../lock.js';
import { withConfigPath, type ConfigFault } from './config-fault.js';
import {
  HOOK_CAPTURE_BASENAME,
  HOOK_COMPACT_BASENAME,
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  MCP_KEY,
  deleteAllOurKeys,
  parseRoot,
  serialise,
  windowsHookName,
  type HookPaths,
} from './claude.js';
import { shellQuote, stripJsonComments } from './cursor.js';

/**
 * The variable every Harbor entry sets, and the value it sets it to.
 *
 * KEEP IN SYNC with `COPILOT_HOST_ENV` in `hooks/_shared.mjs`, the only
 * reader. Drift is not a crash: it is every Copilot session counted as Claude
 * Code's, answered in Claude's output shape, and refused nothing it should be.
 */
export const COPILOT_HOST_ENV = 'HARBOR_HOST_AGENT';
export const COPILOT_HOST_VALUE = 'copilot';

/**
 * The name of the one file Harbor owns under `hooks/`.
 *
 * Copilot loads every `*.json` there in directory order and runs every entry,
 * so the name only has to be ours and stable. Uninstall deletes it by name.
 */
export const HOOKS_FILE_NAME = 'harbor.json';

/** The hook file's schema version. Copilot's reference requires `1`. */
const HOOKS_CONFIG_VERSION = 1;

/**
 * Timeouts, in seconds (`timeoutSec`, default 30). Claude's numbers, for the
 * reason `cursor.ts` gives: the same scripts run, and one set of budgets the
 * writers agree on is worth more than a tuned one nobody can re-derive.
 *
 * A Copilot timeout is fail-OPEN on every event, `preToolUse` included.
 * A guardrail that answers after 5s is a guardrail that did not run, so the
 * tool-context budget is a ceiling the hook must stay well inside, not a target.
 */
const HOOK_CONTEXT_TIMEOUT_S = 8;
const HOOK_REPORT_TIMEOUT_S = 5;
const HOOK_CAPTURE_TIMEOUT_S = 10;
const HOOK_TOOLCONTEXT_TIMEOUT_S = 5;
const HOOK_COMPACT_TIMEOUT_S = 2;
const HOOK_SUBAGENT_TIMEOUT_S = 3;

/**
 * Tool matchers, in Claude's vocabulary because the PascalCase events speak it.
 *
 * The PostToolUse arm matches what Claude's does (`providers/claude.ts`), less
 * Devin's names: an edit or a read brings the rules for that file, and a search
 * brings the rules for its term.
 */
const TOOLCONTEXT_EDIT_MATCHER = 'Write|Edit|Read|Bash|powershell|Grep';
/**
 * The PreToolUse arm: the shell, the file tools, and every MCP tool.
 *
 * `[^-]+-.+` is Copilot's MCP spelling (`<server>-<tool>`). Without it the
 * harbor_* refusal in unbound repos and every MCP guardrail rule would be
 * silently off on Copilot. Copilot's own tools are one word or snake_case, so a
 * hyphen means MCP. Copilot anchors the pattern itself.
 *
 * `write_bash` and `write_powershell` type into a running shell. They have no
 * Claude name, so they arrive as themselves; the hooks read them as `Bash`
 * (`copilotShellInputAsClaude` in `hooks/_shared.mjs`). `powershell` is the CLI's shell
 * tool on Windows, in place of `bash`, and is read as `Bash` too (`COPILOT_TOOL_NAMES`).
 */
const TOOLCONTEXT_PRE_MATCHER =
  'Bash|Write|Edit|MultiEdit|NotebookEdit|powershell|write_bash|write_powershell|[^-]+-.+';

/**
 * Copilot's event keys, in Claude's spelling (fact 1 in the header).
 *
 * No `SessionStart`: recall rides `UserPromptSubmit`, whose top-level
 * `additionalContext` Copilot injects into the prompt. Copilot's `SessionStart`
 * never says `compact`, so `PreCompact` sets the compaction latch instead, as
 * on Cursor, and the next prompt re-serves the bundle.
 *
 * The events are a set, and `doctor` asserts the set rather than the count.
 */
const EVENT_USER_PROMPT_SUBMIT = 'UserPromptSubmit';
const EVENT_SUBAGENT_START = 'SubagentStart';
const EVENT_SESSION_END = 'SessionEnd';
const EVENT_STOP = 'Stop';
const EVENT_POST_TOOL_USE = 'PostToolUse';
const EVENT_PRE_TOOL_USE = 'PreToolUse';
const EVENT_PRE_COMPACT = 'PreCompact';

export const MANAGED_HOOK_EVENTS: readonly string[] = [
  EVENT_USER_PROMPT_SUBMIT,
  EVENT_SUBAGENT_START,
  EVENT_SESSION_END,
  EVENT_STOP,
  EVENT_POST_TOOL_USE,
  EVENT_PRE_TOOL_USE,
  EVENT_PRE_COMPACT,
];

/** One entry `hooksFileContent` writes. */
interface CopilotHookRegistration {
  readonly event: string;
  readonly path: keyof HookPaths;
  readonly timeout: number;
  readonly matcher?: string;
  /**
   * Exit 0 whatever the script does. Copilot's PreToolUse is fail-closed: any
   * exit other than 0 or 2 refuses the tool ("hook errored", measured on 1.0.98),
   * while a timeout lets it through. A hook that dies before its own handler runs
   * (a half-copied install, a Node too old to parse it) would refuse every matched
   * tool call. Harbor refuses with JSON on exit 0 and never needs exit 2 here, so
   * the guard costs nothing. Other events only log a failure, so they go without.
   */
  readonly failOpen?: true;
}

/** Every entry, in the order it is written. */
const COPILOT_HOOK_REGISTRATIONS: readonly CopilotHookRegistration[] = [
  { event: EVENT_USER_PROMPT_SUBMIT, path: 'contextHookPath', timeout: HOOK_CONTEXT_TIMEOUT_S },
  { event: EVENT_SUBAGENT_START, path: 'contextHookPath', timeout: HOOK_SUBAGENT_TIMEOUT_S },
  { event: EVENT_SESSION_END, path: 'reportHookPath', timeout: HOOK_REPORT_TIMEOUT_S },
  { event: EVENT_STOP, path: 'captureHookPath', timeout: HOOK_CAPTURE_TIMEOUT_S },
  {
    event: EVENT_POST_TOOL_USE,
    path: 'toolContextHookPath',
    timeout: HOOK_TOOLCONTEXT_TIMEOUT_S,
    matcher: TOOLCONTEXT_EDIT_MATCHER,
  },
  {
    event: EVENT_PRE_TOOL_USE,
    path: 'toolContextHookPath',
    timeout: HOOK_TOOLCONTEXT_TIMEOUT_S,
    matcher: TOOLCONTEXT_PRE_MATCHER,
    failOpen: true,
  },
  { event: EVENT_PRE_COMPACT, path: 'compactHookPath', timeout: HOOK_COMPACT_TIMEOUT_S },
];

export interface CopilotPaths {
  readonly copilotDir: string;
  readonly hooksDir: string;
  readonly hooksJsonPath: string;
  readonly mcpConfigPath: string;
}

/**
 * Where Copilot CLI reads its config.
 *
 * `COPILOT_HOME` is honoured, because Copilot honours it ("override the
 * directory where configuration and state files are stored; defaults to
 * `$HOME/.copilot`", `copilot help environment`). Both files move with it. The
 * opposite of Cursor, whose paths are literal: here, ignoring the variable
 * would put a live bearer in a directory Copilot never opens.
 */
export function resolveCopilotPaths(home: string = homedir()): CopilotPaths {
  const fromEnv = process.env.COPILOT_HOME;
  const copilotDir =
    fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : join(home, '.copilot');
  const hooksDir = join(copilotDir, 'hooks');
  return {
    copilotDir,
    hooksDir,
    hooksJsonPath: join(hooksDir, HOOKS_FILE_NAME),
    mcpConfigPath: join(copilotDir, 'mcp-config.json'),
  };
}

/**
 * Either file as an object, or null. Parsing is Claude's (`parseRoot` in `claude.ts`):
 * both are plain JSON, so one parser and one set of messages serve both.
 */
function parseQuietly(existing: string): Record<string, unknown> | null {
  try {
    return parseRoot(existing, false, 'config');
  } catch {
    return null;
  }
}

// ─── MCP entry ─────────────────────────────────────────────────────────

/**
 * Copilot's remote-server entry, in the shape `copilot mcp add --transport http`
 * writes it (measured, key order included).
 *
 * **`tools: ["*"]` is not decoration.** It is Copilot's tool filter, and the
 * CLI writes it on every server it adds. An entry without it is one Copilot's
 * own writer never produces, and the cloud agent's docs make it required.
 */
export interface CopilotMcpServerEntry {
  readonly tools: readonly string[];
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
}

export function buildMcpServerEntry(mcpUrl: string, token: string): CopilotMcpServerEntry {
  return { tools: ['*'], type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } };
}

/** Idempotent: the `harbor` key is replaced wholesale on every call. */
export function mergeMcpServer(existing: string, mcpUrl: string, token: string): string {
  const root = parseRoot(existing, true, 'mcp-config.json');
  let servers = root.mcpServers;
  if (servers === undefined) {
    servers = {};
    root.mcpServers = servers;
  }
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('mcp-config.json `mcpServers` is not an object');
  }
  deleteAllOurKeys(servers as Record<string, unknown>);
  (servers as Record<string, unknown>)[MCP_KEY] = buildMcpServerEntry(mcpUrl, token);
  return serialise(root);
}

export function removeMcpServer(existing: string): string {
  if (existing.trim() === '') return existing;
  const root = parseRoot(existing, false, 'mcp-config.json');
  const servers = root.mcpServers;
  if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
    deleteAllOurKeys(servers as Record<string, unknown>);
  }
  return serialise(root);
}

/** The bearer currently installed, or null. */
export function readInstalledToken(existing: string): string | null {
  const servers = parseQuietly(existing)?.mcpServers;
  if (servers === null || servers === undefined || typeof servers !== 'object') return null;
  const entry = (servers as Record<string, unknown>)[MCP_KEY];
  if (entry === null || entry === undefined || typeof entry !== 'object') return null;
  const headers = (entry as Record<string, unknown>).headers;
  if (headers === null || headers === undefined || typeof headers !== 'object') return null;
  const auth = (headers as Record<string, unknown>).Authorization;
  if (typeof auth !== 'string' || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

/** True when this `mcp-config.json` string already carries our server entry. */
export function hasMcpServer(existing: string): boolean {
  return readInstalledToken(existing) !== null;
}

/** The MCP URL currently installed, or null. */
export function readInstalledMcpUrl(existing: string): string | null {
  const servers = parseQuietly(existing)?.mcpServers as Record<string, unknown> | undefined;
  const entry = servers?.[MCP_KEY] as Record<string, unknown> | undefined;
  return typeof entry?.url === 'string' ? entry.url : null;
}

// ─── hooks/harbor.json ─────────────────────────────────────────────────

// A new hook script must land here as well as in the registrations. This
// list is what `doctor` and the uninstall recognise our entries by.
const HOOK_BASENAMES: readonly string[] = [
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_CAPTURE_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  HOOK_COMPACT_BASENAME,
];

/** What `failOpen` appends to the POSIX command. */
const FAIL_OPEN_SUFFIX = ' || true';

/** The script path a `command` runs: the fail-open guard dropped, then the quotes. */
function hookScriptPath(command: string): string {
  const bare = command.trim();
  const unguarded = bare.endsWith(FAIL_OPEN_SUFFIX)
    ? bare.slice(0, -FAIL_OPEN_SUFFIX.length).trimEnd()
    : bare;
  return unguarded.replace(/^['"]|['"]$/g, '');
}

/** Identity by script basename, quotes trimmed, the rule `cursor.ts` states. */
export function isOurHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const base = hookScriptPath(command).split(/[\\/]/).pop();
  return base !== undefined && HOOK_BASENAMES.includes(base);
}

/**
 * One entry.
 *
 * `command`, not `bash`: Copilot copies `command` into `bash` and `powershell`
 * when those are absent, and VS Code's format names the same field `command`.
 * Windows gets the `.exe` twin in `powershell` (see `windowsHookName`); VS Code
 * on Windows runs that key, never the POSIX `command`.
 *
 * `timeout` sits beside `timeoutSec`: Copilot reads `timeoutSec` and treats
 * `timeout` as an alias only when it is absent; VS Code's format says `timeout`.
 */
function hookEntry(
  row: CopilotHookRegistration,
  command: string,
  platform: NodeJS.Platform
): Record<string, unknown> {
  const guard = row.failOpen === true;
  const posix = shellQuote(command);
  const windows = `& ${psQuote(windowsHookName(command))}`;
  return {
    type: 'command',
    command: guard ? `${posix}${FAIL_OPEN_SUFFIX}` : posix,
    ...(platform === 'win32' ? { powershell: guard ? `${windows}; exit 0` : windows } : {}),
    env: { [COPILOT_HOST_ENV]: COPILOT_HOST_VALUE },
    timeoutSec: row.timeout,
    timeout: row.timeout,
    ...(row.matcher === undefined ? {} : { matcher: row.matcher }),
  };
}

/** A PowerShell single-quoted string: `'` doubles inside it. */
function psQuote(path: string): string {
  return `'${path.replace(/'/g, "''")}'`;
}

/**
 * The whole file. Not a merge: the file is ours, so a re-install rewrites it
 * and an entry somebody added by hand to `harbor.json` does not survive. Their
 * own file beside it does, which is where Copilot's docs tell them to put it.
 */
export function hooksFileContent(
  paths: HookPaths,
  platform: NodeJS.Platform = process.platform
): string {
  const hooks: Record<string, unknown[]> = {};
  for (const row of COPILOT_HOOK_REGISTRATIONS) {
    (hooks[row.event] ??= []).push(hookEntry(row, paths[row.path], platform));
  }
  return serialise({ version: HOOKS_CONFIG_VERSION, hooks });
}

export interface InstalledHooks {
  /** ANY of ours is live. See the Claude twin for why this is not *complete*. */
  readonly installed: boolean;
  /** Command paths found, unquoted, so `doctor` can report a stale one. */
  readonly commands: readonly string[];
  /** Which of `MANAGED_HOOK_EVENTS` carry one of our commands. */
  readonly events: readonly string[];
}

export function readInstalledHooks(existing: string): InstalledHooks {
  const commands: string[] = [];
  const events: string[] = [];
  const empty = { installed: false, commands, events };
  const hooks = parseQuietly(existing)?.hooks;
  if (hooks === null || hooks === undefined || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return empty;
  }
  for (const event of MANAGED_HOOK_EVENTS) {
    const entries = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(entries)) continue;
    const before = commands.length;
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue;
      const command = (entry as Record<string, unknown>).command;
      if (isOurHookCommand(command)) {
        commands.push(hookScriptPath(String(command)));
      }
    }
    if (commands.length > before) events.push(event);
  }
  return { installed: commands.length > 0, commands, events };
}

/** True when a `harbor.json` string carries one of our hook entries. */
export function hasHooks(existing: string): boolean {
  return readInstalledHooks(existing).installed;
}

// ─── File-level operations ─────────────────────────────────────────────

/** `updateFileLocked`, with the path attached. See `claude.ts`'s twin. */
async function updateCopilotFile(
  path: string,
  transform: (existing: string) => string
): Promise<void> {
  try {
    // Before the write lands it at 0600, so `uninstall` can put it back.
    await noteOriginalMode(path);
    await updateFileLocked(path, transform);
  } catch (err) {
    throw withConfigPath(path, err);
  }
}

/**
 * Can `init` write Copilot's files, before it tries?
 *
 * Only `mcp-config.json` can fault: `harbor.json` is rewritten whole, so its
 * old bytes are never parsed by the writer and cannot stop it.
 */
export async function configFaults(home?: string): Promise<readonly ConfigFault[]> {
  const { mcpConfigPath } = resolveCopilotPaths(home);
  let existing: string;
  try {
    existing = await readIfExists(mcpConfigPath);
  } catch (err) {
    return [{ path: mcpConfigPath, detail: (err as Error).message }];
  }
  if (existing.trim().length === 0) return [];
  try {
    parseRoot(existing, false, 'mcp-config.json');
    return [];
  } catch (err) {
    return [{ path: mcpConfigPath, detail: (err as Error).message }];
  }
}

/** Read both files once so several `doctor` checks share one I/O. */
export async function readCopilotMcpConfig(home?: string): Promise<string> {
  return readIfExists(resolveCopilotPaths(home).mcpConfigPath);
}

export async function readCopilotHooksJson(home?: string): Promise<string> {
  return readIfExists(resolveCopilotPaths(home).hooksJsonPath);
}

/** VS Code's user folders, stable and Insiders, on this platform. */
export function vscodeUserDirs(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const appData =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
        : process.env.XDG_CONFIG_HOME || join(home, '.config');
  return ['Code', 'Code - Insiders'].map((name) => join(appData, name, 'User'));
}

/**
 * Whether someone turned VS Code's agent hooks off (`"chat.useHooks": false` in its user
 * settings). On by default (VS Code 1.142), and off means VS Code's agent mode runs no hook
 * file at all, Harbor's included, while every Harbor file reads as installed.
 *
 * A match on the text, after comments are stripped, not a parse: VS Code's settings
 * file allows trailing commas, which `JSON.parse` refuses, and the one value asked about
 * does not need the rest. An organisation's policy can also turn hooks off; no file on this
 * machine says so.
 */
export async function vscodeHooksTurnedOff(home: string = homedir()): Promise<boolean> {
  for (const user of vscodeUserDirs(home)) {
    const raw = await readIfExists(join(user, 'settings.json')).catch(() => '');
    if (/"chat\.useHooks"\s*:\s*false\b/.test(stripJsonComments(raw).text)) return true;
  }
  return false;
}

export async function installMcpServer(opts: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly home?: string;
}): Promise<string> {
  const paths = resolveCopilotPaths(opts.home);
  await ensureConfigDir(paths.copilotDir);
  await updateCopilotFile(paths.mcpConfigPath, (existing) =>
    mergeMcpServer(existing, opts.mcpUrl, opts.token)
  );
  return paths.mcpConfigPath;
}

export async function uninstallMcpServer(home?: string): Promise<string> {
  const paths = resolveCopilotPaths(home);
  await updateCopilotFile(paths.mcpConfigPath, (existing) => removeMcpServer(existing));
  return paths.mcpConfigPath;
}

/**
 * Write `harbor.json`. No trust step follows: user-level hook files need no
 * folder trust in Copilot (only repository ones do), which was measured by
 * every probe run in a folder Copilot had never seen.
 */
export async function installHooks(
  paths: HookPaths,
  home?: string,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const copilot = resolveCopilotPaths(home);
  await ensureConfigDir(copilot.copilotDir);
  await ensureConfigDir(copilot.hooksDir);
  const content = hooksFileContent(paths, platform);
  await updateCopilotFile(copilot.hooksJsonPath, () => content);
  return copilot.hooksJsonPath;
}

/**
 * Delete `harbor.json`, but only when it is ours.
 *
 * A file of that name without one of our commands in it is somebody else's,
 * and `harbor off` deleting a stranger's hooks would be the worst kind of
 * cleanup. Left alone, it is a file `doctor` does not count as ours either.
 */
export async function uninstallHooks(home?: string): Promise<string> {
  const { hooksJsonPath } = resolveCopilotPaths(home);
  const existing = await readIfExists(hooksJsonPath);
  if (hasHooks(existing)) {
    try {
      await rm(hooksJsonPath, { force: true });
    } catch (err) {
      throw withConfigPath(hooksJsonPath, err);
    }
  }
  return hooksJsonPath;
}
