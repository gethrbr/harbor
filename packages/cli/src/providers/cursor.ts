// `~/.cursor/mcp.json` + `~/.cursor/hooks.json` - the MCP entry and the hook
// registrations. Both files are JSON, and Cursor has no hook-trust step. The
// editor and the terminal agent read the same two paths.
//
// Cursor's config paths are literal (`~/.cursor/...`), so `resolveCursorPaths`
// reads no environment variable. Event names are Cursor's own camelCase; an
// unknown key or a missing `version` invalidates the whole file. Matchers apply
// to every event, so one on a lifecycle event silently unregisters it. A hook
// runs as a shell command line (hence `shellQuote`), with `timeout` in seconds.
// Cursor drops a Claude-source hook whose command string equals a Cursor-source
// one, which keeps `init` from double-firing; `shellQuote` quotes only a path
// that needs it so the strings stay equal.

import { homedir } from 'node:os';
import { join } from 'node:path';

import { noteOriginalMode } from '../file-modes.js';
import { ensureConfigDir, readIfExists, updateFileLocked } from '../lock.js';
import {
  ConfigParseError,
  withConfigPath,
  type ConfigFault,
} from './config-fault.js';
import { isUnrunnableCommandEntry } from './hook-entry.js';

import {
  HOOK_CAPTURE_BASENAME,
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_COMPACT_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  MCP_KEY,
  type HookPaths,
} from './claude.js';

/**
 * Timeouts, in seconds. Identical to Claude's and Codex's: the same scripts
 * run, and Cursor's unit is the same (`1000 * timeout`, default 60).
 *
 * The recall budget differs in meaning. On the prompt event it is on the
 * critical path of every prompt, as under Claude; on `sessionStart` it runs once
 * while the session opens, where 8s is generous. One number the writers agree on
 * is worth more than a tuned one nobody can re-derive.
 */
const HOOK_CONTEXT_TIMEOUT_S = 8;
const HOOK_REPORT_TIMEOUT_S = 5;
const HOOK_CAPTURE_TIMEOUT_S = 10;
const HOOK_TOOLCONTEXT_TIMEOUT_S = 5;
/** The latch writes one small file and exits. See `providers/claude.ts`. */
const HOOK_COMPACT_TIMEOUT_S = 2;

/**
 * Cursor's event keys: camelCase, and its own vocabulary rather than a
 * translation of Claude's.
 *
 * Recall rides both `sessionStart` (the turn-1 bundle, served before there is a
 * prompt) and `beforeSubmitPrompt` (the per-prompt block, via `additional_context`).
 * Cursor's Claude bridge runs `settings.json`'s `UserPromptSubmit` copy too and
 * drops a Claude hook whose command matches one of its own, which is why
 * `hookEntry` writes the command raw.
 *
 * The events are a set, and `doctor` asserts the set rather than the count.
 */
const EVENT_SESSION_START = 'sessionStart';
const EVENT_BEFORE_SUBMIT_PROMPT = 'beforeSubmitPrompt';
const EVENT_SESSION_END = 'sessionEnd';
const EVENT_STOP = 'stop';
const EVENT_POST_TOOL_USE = 'postToolUse';
const EVENT_PRE_TOOL_USE = 'preToolUse';
/**
 * Harbor Guard rule B. `preToolUse` names no MCP server, so the approved-servers
 * list is checked on this event, which carries the server's `url` or launch
 * `command` and honours `permission: "deny"`.
 */
const EVENT_BEFORE_MCP_EXECUTION = 'beforeMCPExecution';
/**
 * The compaction latch.
 *
 * `preCompact` is the spelling Cursor publishes (`postCompact`, `afterCompact`
 * and `beforeCompact` do not exist), and a key Cursor does not publish
 * registers no hooks, silently.
 *
 * It is `PRE`, unlike Codex's `PostCompact`: latching before the compaction is
 * safe because nothing reads the latch until a later event. The cost of a rare
 * abort is one re-served bundle; the cost of not latching is a session that
 * never recovers.
 */
const EVENT_PRE_COMPACT = 'preCompact';

export const MANAGED_HOOK_EVENTS: readonly string[] = [
  EVENT_SESSION_START,
  EVENT_BEFORE_SUBMIT_PROMPT,
  EVENT_SESSION_END,
  EVENT_STOP,
  EVENT_POST_TOOL_USE,
  EVENT_PRE_TOOL_USE,
  EVENT_BEFORE_MCP_EXECUTION,
  EVENT_PRE_COMPACT,
];

const CURSOR_HOOK_EVENTS = MANAGED_HOOK_EVENTS;

/**
 * Tool matchers for the two arms of `session-toolcontext.mjs`, translated into
 * Cursor's tool vocabulary rather than copied from Claude's.
 *
 * Cursor maps `Bash` to `Shell`, `Edit` and `Write` to `Write`, and keeps
 * `Read` and `Grep`. A `Bash` matcher in `~/.cursor/hooks.json` would match
 * nothing, silently. The hook re-checks `tool_name` itself; the matchers only
 * spare Cursor the process spawn on other tool calls.
 */
const TOOLCONTEXT_EDIT_MATCHER = 'Write';
const TOOLCONTEXT_SHELL_MATCHER = 'Shell';
/**
 * Cursor names an MCP tool call `MCP:<tool>` on `preToolUse`, with no server,
 * before its own approval. The matcher is tested as a regular expression
 * against `tool_name`, so it is anchored: a native tool whose name merely
 * contains `MCP:` does not spawn the hook.
 */
const TOOLCONTEXT_MCP_MATCHER = '^MCP:';
/**
 * Harbor Guard rule A on Cursor. Cursor sends only the matched tools to the
 * hook, so `Read` and `Grep` need matchers of their own or a read of `.env`
 * would never reach a rule.
 */
const TOOLCONTEXT_READ_MATCHER = 'Read';
const TOOLCONTEXT_GREP_MATCHER = 'Grep';

/**
 * `hooks.json`'s schema version.
 *
 * Required, and checked before `hooks` is even looked at - *"Config
 * version must be a number"*, *"must be a positive integer"*. A file without it
 * registers zero hooks, so this is not decoration.
 */
const HOOKS_CONFIG_VERSION = 1;

export interface CursorPaths {
  readonly cursorDir: string;
  readonly mcpJsonPath: string;
  readonly hooksJsonPath: string;
}

/**
 * Where Cursor reads its config. No environment variable is consulted: Cursor
 * resolves these two paths from `homedir()` directly (fact 1 in the header).
 * `home` stays an argument for tests, as it is for Claude.
 */
export function resolveCursorPaths(home: string = homedir()): CursorPaths {
  const cursorDir = join(home, '.cursor');
  return {
    cursorDir,
    mcpJsonPath: join(cursorDir, 'mcp.json'),
    hooksJsonPath: join(cursorDir, 'hooks.json'),
  };
}

// ─── JSONC ─────────────────────────────────────────────────────────────

/**
 * Cursor parses both of its config files as JSONC - line and block comments
 * are stripped before `JSON.parse`. Ours must read the same dialect, or a user who
 * annotated their own MCP list gets `harbor init` failing on a file Cursor reads
 * perfectly.
 *
 * Returns the comment-free text and whether any comment was actually there,
 * because the second answer is what the writers need: see `assertRoundTrips`.
 */
export function stripJsonComments(raw: string): {
  readonly text: string;
  readonly hadComments: boolean;
} {
  let out = '';
  let hadComments = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') {
      // Copy the string literal verbatim - a `//` inside one is data, not a
      // comment, and this is the whole reason a regex is not good enough here.
      out += ch;
      i += 1;
      while (i < raw.length) {
        const c = raw[i]!;
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < raw.length) {
            out += raw[i]!;
            i += 1;
          }
          continue;
        }
        if (c === '"') break;
      }
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      hadComments = true;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      hadComments = true;
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      // Keep the newlines a block comment spanned, so a parse error's line
      // number still points at the line the user is looking at.
      continue;
    }
    out += ch;
    i += 1;
  }
  return { text: out, hadComments };
}

/**
 * "Preserve or refuse": this is the refuse half.
 *
 * These are the user's files, and a parse-and-reserialise round trip would
 * silently delete their comments. A file with no comments round-trips normally;
 * a file with comments gets a refusal that names itself and says what to do.
 * `init` propagates it and `doctor` has a line for it.
 */
export function assertRoundTrips(hadComments: boolean, file: string): void {
  if (!hadComments) return;
  throw new ConfigParseError(
    file,
    `${file} contains comments, which this writer would delete. ` +
      `Remove them (or move them into a "_comment" string field) and re-run.`
  );
}

export function parseJsoncRoot(
  existing: string,
  allowEmpty: boolean,
  file: string
): { root: Record<string, unknown>; hadComments: boolean } {
  if (existing.trim().length === 0) {
    if (allowEmpty) return { root: {}, hadComments: false };
    throw new ConfigParseError(file, `${file} is empty`);
  }
  const { text, hadComments } = stripJsonComments(existing);
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err) {
    throw new ConfigParseError(file, `Failed to parse ${file}: ${(err as Error).message}`);
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new ConfigParseError(file, `${file} root is not an object`);
  }
  return { root: root as Record<string, unknown>, hadComments };
}

/** Tolerant read for the report paths - never throws, returns null instead. */
function parseQuietly(existing: string): Record<string, unknown> | null {
  if (existing.trim() === '') return null;
  try {
    const root: unknown = JSON.parse(stripJsonComments(existing).text);
    if (root === null || typeof root !== 'object' || Array.isArray(root)) return null;
    return root as Record<string, unknown>;
  } catch {
    return null;
  }
}

const serialise = (root: unknown): string => `${JSON.stringify(root, null, 2)}\n`;

// ─── MCP entry ─────────────────────────────────────────────────────────

/**
 * Cursor's remote-server entry: a `url` and its `headers`.
 *
 * No `type` field, unlike Claude's `{type:'http'}`. Cursor infers the
 * transport from the shape - an entry with `url` becomes `streamableHttp`, one
 * with `command` becomes `stdio` - and there is no `type` key in its reader.
 * Writing one would be a field nobody asked for in somebody else's schema, which
 * is the objection to emitting `additional_context` everywhere.
 */
export interface CursorMcpServerEntry {
  readonly url: string;
  readonly headers: { readonly Authorization: string };
}

export function buildMcpServerEntry(mcpUrl: string, token: string): CursorMcpServerEntry {
  return { url: mcpUrl, headers: { Authorization: `Bearer ${token}` } };
}

/**
 * Drop this server's entry. Shared by install and uninstall, so both remove the
 * same key.
 */
function deleteAllOurKeys(servers: Record<string, unknown>): void {
  delete servers[MCP_KEY];
}

/** Idempotent: the `harbor` key is replaced wholesale on every call. */
export function mergeMcpServer(existing: string, mcpUrl: string, token: string): string {
  const { root, hadComments } = parseJsoncRoot(existing, true, 'mcp.json');
  assertRoundTrips(hadComments, 'mcp.json');
  let servers = root.mcpServers;
  if (servers === undefined) {
    servers = {};
    root.mcpServers = servers;
  }
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('mcp.json `mcpServers` is not an object');
  }
  deleteAllOurKeys(servers as Record<string, unknown>);
  (servers as Record<string, unknown>)[MCP_KEY] = buildMcpServerEntry(mcpUrl, token);
  return serialise(root);
}

export function removeMcpServer(existing: string): string {
  if (existing.trim() === '') return existing;
  const { root, hadComments } = parseJsoncRoot(existing, false, 'mcp.json');
  assertRoundTrips(hadComments, 'mcp.json');
  const servers = root.mcpServers;
  if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
    deleteAllOurKeys(servers as Record<string, unknown>);
  }
  return serialise(root);
}

/** True when this `mcp.json` string already carries our server entry. */
export function hasMcpServer(existing: string): boolean {
  return readInstalledToken(existing) !== null;
}

/** The bearer currently installed, or null. This is what the hooks read too. */
export function readInstalledToken(existing: string): string | null {
  const root = parseQuietly(existing);
  const servers = root?.mcpServers;
  if (servers === null || servers === undefined || typeof servers !== 'object') return null;
  const entry = (servers as Record<string, unknown>)[MCP_KEY];
  if (entry === null || entry === undefined || typeof entry !== 'object') return null;
  const headers = (entry as Record<string, unknown>).headers;
  if (headers === null || headers === undefined || typeof headers !== 'object') return null;
  const auth = (headers as Record<string, unknown>).Authorization;
  if (typeof auth !== 'string' || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

/** The MCP URL currently installed, or null - `doctor` prints where it points. */
export function readInstalledMcpUrl(existing: string): string | null {
  const root = parseQuietly(existing);
  const servers = root?.mcpServers as Record<string, unknown> | undefined;
  const entry = servers?.[MCP_KEY] as Record<string, unknown> | undefined;
  return typeof entry?.url === 'string' ? entry.url : null;
}

// ─── hooks.json ────────────────────────────────────────────────────────

// A new hook script must land here as well as in `mergeHooks`. This list is how
// uninstall and re-install recognise us: omit a script and `harbor off` leaves
// it behind while every re-install appends another copy.
const HOOK_BASENAMES: readonly string[] = [
  HOOK_CONTEXT_BASENAME,
  HOOK_REPORT_BASENAME,
  HOOK_CAPTURE_BASENAME,
  HOOK_TOOLCONTEXT_BASENAME,
  HOOK_COMPACT_BASENAME,
];

/**
 * Shell-quote a command path, only when it actually needs it.
 *
 * Cursor runs a hook as a shell command line, so a path with a space would
 * word-split and never run. But quoting also changes the string Cursor's
 * `dedupeClaudeHooksAgainstCursorHooks` keys on (`command:<cmd>`). An ordinary
 * path is written raw and byte-matches the Claude registration, so exactly one
 * copy runs; a path that needs quoting is quoted, and the Claude copy then fails
 * to exec for the same reason.
 */
export function shellQuote(command: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(command)
    ? command
    : `'${command.replace(/'/g, `'\\''`)}'`;
}

/**
 * Identity test for "a hook we installed", by script basename.
 *
 * Not a path-equality check, the same rule both siblings use, so a re-install
 * finds prior entries whatever path they were installed from. `shellQuote` may
 * have wrapped the path in single quotes, so the trailing quote is trimmed
 * before the basename is compared.
 */
export function isOurHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const bare = command.trim().replace(/^['"]|['"]$/g, '');
  const base = bare.split(/[\\/]/).pop();
  return base !== undefined && HOOK_BASENAMES.includes(base);
}

/** Strip our hooks from one event array, preserving every foreign entry. */
function stripOurHooks(event: unknown): unknown[] {
  if (!Array.isArray(event)) return [];
  const kept: unknown[] = [];
  for (const entry of event) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      kept.push(entry);
      continue;
    }
    // A dead entry goes too - see `hook-entry.ts` for whose it was and why
    // dropping it can never cost anyone a working hook.
    if (isUnrunnableCommandEntry(entry)) continue;
    if (isOurHookCommand((entry as Record<string, unknown>).command)) continue;
    kept.push(entry);
  }
  return kept;
}

/**
 * One hook entry.
 *
 * Flat, unlike Claude's and Codex's `{hooks:[…]}` grouping. Cursor's
 * per-event array holds the scripts themselves - its own format detector reads
 * a nested `hooks` array as *"this is a Claude-format file"*, so wrapping ours
 * would make Cursor parse `~/.cursor/hooks.json` in the wrong dialect entirely.
 */
const hookEntry = (
  command: string,
  timeout: number,
  matcher?: string
): Record<string, unknown> => ({
  ...(matcher === undefined ? {} : { matcher }),
  command: shellQuote(command),
  timeout,
});

/** Idempotent: prior entries are stripped first, so re-install never doubles. */
export function mergeHooks(existing: string, paths: HookPaths): string {
  const { root, hadComments } = parseJsoncRoot(existing, true, 'hooks.json');
  assertRoundTrips(hadComments, 'hooks.json');

  // Required, and checked before `hooks` is read - see `HOOKS_CONFIG_VERSION`.
  // A foreign value is left alone: it is Cursor's schema version, not ours to
  // downgrade, and any positive integer satisfies the validator.
  if (typeof root.version !== 'number' || !Number.isInteger(root.version) || root.version < 1) {
    root.version = HOOKS_CONFIG_VERSION;
  }

  let hooks = root.hooks;
  if (hooks === undefined) {
    hooks = {};
    root.hooks = hooks;
  }
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error('hooks.json `hooks` is not an object');
  }
  const h = hooks as Record<string, unknown>;

  // Recall, on `sessionStart` and on every prompt. See MANAGED_HOOK_EVENTS.
  h[EVENT_SESSION_START] = [
    ...stripOurHooks(h[EVENT_SESSION_START]),
    hookEntry(paths.contextHookPath, HOOK_CONTEXT_TIMEOUT_S),
  ];
  h[EVENT_BEFORE_SUBMIT_PROMPT] = [
    ...stripOurHooks(h[EVENT_BEFORE_SUBMIT_PROMPT]),
    hookEntry(paths.contextHookPath, HOOK_CONTEXT_TIMEOUT_S),
  ];
  // Cursor HAS `sessionEnd`, which Codex does not - so the report and the
  // capture hook get an event each here, exactly as they do under Claude,
  // rather than sharing `stop` the way `providers/codex.ts` has to.
  h[EVENT_SESSION_END] = [
    ...stripOurHooks(h[EVENT_SESSION_END]),
    hookEntry(paths.reportHookPath, HOOK_REPORT_TIMEOUT_S),
  ];
  h[EVENT_STOP] = [
    ...stripOurHooks(h[EVENT_STOP]),
    hookEntry(paths.captureHookPath, HOOK_CAPTURE_TIMEOUT_S),
  ];
  // The PULL side. Matchers in CURSOR's tool vocabulary - `Write` and `Shell`.
  h[EVENT_POST_TOOL_USE] = [
    ...stripOurHooks(h[EVENT_POST_TOOL_USE]),
    hookEntry(
      paths.toolContextHookPath,
      HOOK_TOOLCONTEXT_TIMEOUT_S,
      TOOLCONTEXT_EDIT_MATCHER
    ),
    // The leak catch: a guarded secret in a shell, read or search result.
    ...[TOOLCONTEXT_SHELL_MATCHER, TOOLCONTEXT_READ_MATCHER, TOOLCONTEXT_GREP_MATCHER].map((matcher) =>
      hookEntry(paths.toolContextHookPath, HOOK_TOOLCONTEXT_TIMEOUT_S, matcher)
    ),
  ];
  h[EVENT_PRE_TOOL_USE] = [
    ...stripOurHooks(h[EVENT_PRE_TOOL_USE]),
    hookEntry(
      paths.toolContextHookPath,
      HOOK_TOOLCONTEXT_TIMEOUT_S,
      TOOLCONTEXT_SHELL_MATCHER
    ),
    /**
     * The file arm: two entries here where Claude needs one, because a Cursor
     * hook group carries a single matcher string rather than an alternation.
     * `Write` covers both of Claude's file tools on this host (Cursor's tool map
     * collapses `Edit` onto `Write`), so a rule whose matcher says `tool: 'Edit'`
     * cannot fire here.
     */
    hookEntry(
      paths.toolContextHookPath,
      HOOK_TOOLCONTEXT_TIMEOUT_S,
      TOOLCONTEXT_EDIT_MATCHER
    ),
    // The MCP arm, a third entry for the same reason the file arm is a second.
    hookEntry(
      paths.toolContextHookPath,
      HOOK_TOOLCONTEXT_TIMEOUT_S,
      TOOLCONTEXT_MCP_MATCHER
    ),
    // Rule A: the read tools, one entry each for the same reason.
    hookEntry(paths.toolContextHookPath, HOOK_TOOLCONTEXT_TIMEOUT_S, TOOLCONTEXT_READ_MATCHER),
    hookEntry(paths.toolContextHookPath, HOOK_TOOLCONTEXT_TIMEOUT_S, TOOLCONTEXT_GREP_MATCHER),
  ];
  // Rule B: every MCP call, so no matcher. The hook answers only when a list is set.
  h[EVENT_BEFORE_MCP_EXECUTION] = [
    ...stripOurHooks(h[EVENT_BEFORE_MCP_EXECUTION]),
    hookEntry(paths.toolContextHookPath, HOOK_TOOLCONTEXT_TIMEOUT_S),
  ];
  // The compaction latch. Recall rides `sessionStart` and, from Cursor 3.17,
  // `beforeSubmitPrompt` on every prompt; but a prompt re-reads only on a topic
  // shift, so without the latch a compacted Cursor session never got its turn-1
  // bundle back, and before 3.17 no event could put it back at all.
  h[EVENT_PRE_COMPACT] = [
    ...stripOurHooks(h[EVENT_PRE_COMPACT]),
    hookEntry(paths.compactHookPath, HOOK_COMPACT_TIMEOUT_S),
  ];

  return serialise(root);
}

/**
 * Strip our entries, preserving foreign hooks. Deletes an event key left empty,
 * the whole `hooks` object when it ends up empty, and `version` with it - so the
 * off-toggle leaves no cruft.
 *
 * `version` goes only when `hooks` does. A `version` left behind on its own is
 * a file that still validates and registers nothing, which reads to the next
 * reader as *"Harbor is installed and broken"* rather than *"Harbor is off"*.
 */
export function removeHooks(existing: string): string {
  if (existing.trim() === '') return existing;
  const { root, hadComments } = parseJsoncRoot(existing, false, 'hooks.json');
  assertRoundTrips(hadComments, 'hooks.json');
  const hooks = root.hooks;
  if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) {
    const h = hooks as Record<string, unknown>;
    for (const event of CURSOR_HOOK_EVENTS) {
      if (!(event in h)) continue;
      const stripped = stripOurHooks(h[event]);
      if (stripped.length === 0) delete h[event];
      else h[event] = stripped;
    }
    if (Object.keys(h).length === 0) {
      delete root.hooks;
      delete root.version;
    }
  }
  return serialise(root);
}

export interface InstalledHooks {
  /** ANY of ours is live - see the Claude twin for why this is not *complete*. */
  readonly installed: boolean;
  /** Absolute command paths found, so `doctor` can report a stale one. */
  readonly commands: readonly string[];
  /** Which of `MANAGED_HOOK_EVENTS` carry one of our commands. */
  readonly events: readonly string[];
}

export function readInstalledHooks(existing: string): InstalledHooks {
  const commands: string[] = [];
  const events: string[] = [];
  const empty = { installed: false, commands, events };
  const root = parseQuietly(existing);
  if (root === null) return empty;
  const hooks = root.hooks;
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) return empty;
  for (const event of CURSOR_HOOK_EVENTS) {
    const entries = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(entries)) continue;
    const before = commands.length;
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue;
      const command = (entry as Record<string, unknown>).command;
      // Reported UNQUOTED. `doctor` compares these against `hooksBinDir()`
      // with `startsWith`, so a leading `'` would make every quoted install read
      // as installed-from-somewhere-else and print a fix that changes nothing.
      if (isOurHookCommand(command)) {
        commands.push(String(command).trim().replace(/^['"]|['"]$/g, ''));
      }
    }
    if (commands.length > before) events.push(event);
  }
  return { installed: commands.length > 0, commands, events };
}

/** True when a `hooks.json` string already carries one of our hook entries. */
export function hasHooks(existing: string): boolean {
  return readInstalledHooks(existing).installed;
}

// ─── File-level operations ─────────────────────────────────────────────

const ensureCursorDir = ensureConfigDir;

/** `updateFileLocked`, with the path attached. See `claude.ts`'s twin. */
async function updateCursorFile(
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
 * Can `init` write Cursor's two files, before it tries?
 *
 * **`allowEmpty: false`, unlike Claude's preflight, and the difference is
 * `assertRoundTrips`.** Cursor's writer refuses a file carrying `//` comments
 * rather than silently deleting them, which is the right call and also a way
 * `init` can fail on a file that parses perfectly. A preflight that only tested
 * JSON validity would wave that machine through into the half-install this
 * whole check exists to prevent, so it asks the same two questions the writer
 * asks.
 */
export async function configFaults(home?: string): Promise<readonly ConfigFault[]> {
  const paths = resolveCursorPaths(home);
  const targets: readonly (readonly [string, string])[] = [
    [paths.mcpJsonPath, 'mcp.json'],
    [paths.hooksJsonPath, 'hooks.json'],
  ];
  const faults: ConfigFault[] = [];
  for (const [path, file] of targets) {
    let existing: string;
    try {
      existing = await readIfExists(path);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
      continue;
    }
    if (existing.trim().length === 0) continue;
    try {
      const { hadComments } = parseJsoncRoot(existing, false, file);
      assertRoundTrips(hadComments, file);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
    }
  }
  return faults;
}

/**
 * Where the Cursor app keeps its `package.json`, whose `version` is the app's
 * own. The user's Applications folder first, so a test home can stand in for
 * the machine's.
 */
function cursorAppPackageJsonPaths(home: string): string[] {
  const appJson = join('Contents', 'Resources', 'app', 'package.json');
  const linuxJson = join('resources', 'app', 'package.json');
  return [
    join(home, 'Applications', 'Cursor.app', appJson),
    join('/Applications', 'Cursor.app', appJson),
    ...(process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, 'Programs', 'cursor', linuxJson)]
      : []),
    join('/usr', 'share', 'cursor', linuxJson),
    join('/opt', 'Cursor', linuxJson),
  ];
}

/**
 * The installed Cursor app's version, or null when no app is found where Cursor
 * installs itself or its file does not say.:
 * below 3.17 the hidden note a hook adds to a prompt is dropped.
 */
export async function readCursorAppVersion(home: string = homedir()): Promise<string | null> {
  for (const path of cursorAppPackageJsonPaths(home)) {
    let raw: string;
    try {
      raw = await readIfExists(path);
    } catch {
      continue;
    }
    if (raw.trim() === '') continue;
    try {
      const version = (JSON.parse(raw) as { version?: unknown }).version;
      if (typeof version === 'string' && version.trim() !== '') return version.trim();
    } catch {
      // Not JSON: not an app we can read, so the next place is asked.
    }
  }
  return null;
}

/** Read both files once so several `doctor` checks share one I/O. */
export async function readCursorMcpJson(home?: string): Promise<string> {
  return readIfExists(resolveCursorPaths(home).mcpJsonPath);
}

export async function readCursorHooksJson(home?: string): Promise<string> {
  return readIfExists(resolveCursorPaths(home).hooksJsonPath);
}

export async function installMcpServer(opts: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly home?: string;
}): Promise<string> {
  const paths = resolveCursorPaths(opts.home);
  await ensureCursorDir(paths.cursorDir);
  await updateCursorFile(paths.mcpJsonPath, (existing) =>
    mergeMcpServer(existing, opts.mcpUrl, opts.token)
  );
  return paths.mcpJsonPath;
}

export async function uninstallMcpServer(home?: string): Promise<string> {
  const paths = resolveCursorPaths(home);
  await updateCursorFile(paths.mcpJsonPath, (existing) => removeMcpServer(existing));
  return paths.mcpJsonPath;
}

/**
 * Write the hook registrations. Nothing follows this - there is no trust step
 * to stamp, which is the one thing that makes Cursor cheaper than Codex.
 */
export async function installHooks(paths: HookPaths, home?: string): Promise<string> {
  const cursor = resolveCursorPaths(home);
  await ensureCursorDir(cursor.cursorDir);
  await updateCursorFile(cursor.hooksJsonPath, (existing) => mergeHooks(existing, paths));
  return cursor.hooksJsonPath;
}

export async function uninstallHooks(home?: string): Promise<string> {
  const paths = resolveCursorPaths(home);
  await updateCursorFile(paths.hooksJsonPath, (existing) => removeHooks(existing));
  return paths.hooksJsonPath;
}
