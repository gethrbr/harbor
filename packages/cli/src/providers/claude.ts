// The two files Claude Code keeps, and which of ours goes in each.
//
// The hooks block lives in `~/.claude/settings.json` and the MCP entry in
// `~/.claude.json`. Claude Code loads user-scope `mcpServers` from the latter
// only, so an entry in `settings.json` would look healthy and connect nothing.
// Hook commands point at `~/.harbor/bin/`, and writes take a cross-process lock.
//
// The MCP server key is `harbor`. It is not cosmetic: the hooks read their
// bearer from `mcpServers.<key>.headers.Authorization`, and the tool names are
// prefixed with it. The hooks keep their own copy of the key with no shared
// import; `cli-writer-parity.test.ts` guards them.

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

export const MCP_KEY = 'harbor';

/**
 * Drop this server's entry. Shared by the install and the uninstall, so both
 * remove the same key.
 */
export function deleteAllOurKeys(servers: Record<string, unknown>): void {
  delete servers[MCP_KEY];
}

export const HOOK_CONTEXT_BASENAME = 'session-context.mjs';
export const HOOK_REPORT_BASENAME = 'session-report.mjs';
export const HOOK_CAPTURE_BASENAME = 'session-capture.mjs';
export const HOOK_TOOLCONTEXT_BASENAME = 'session-toolcontext.mjs';
export const HOOK_COMPACT_BASENAME = 'session-compact.mjs';

/**
 * A hook's Windows twin: the same compiled binary, linked under an `.exe` name.
 *
 * Codex on Windows runs a hook command through PowerShell, and PowerShell hands
 * a file whose extension is not in PATHEXT to its file association rather than
 * executing it. `session-context.mjs` is a hardlink to `harbor.exe`, so under its
 * own name it is opened, not run. The twin is what Codex's `commandWindows` names.
 */
export function windowsHookName(path: string): string {
  return path.replace(/\.mjs$/, '.exe');
}

/**
 * Timeouts, in seconds.
 *
 * The read hook does a network round-trip on the first prompt and runs under
 * Claude Code's own 8s `UserPromptSubmit` cap; the report hook is a fast
 * best-effort close; the capture hook only decides locally and then emits a
 * block: the model's `record_learning` turn happens after the hook returns and
 * is not bounded by this.
 */
const HOOK_CONTEXT_TIMEOUT_S = 8;
const HOOK_REPORT_TIMEOUT_S = 5;
const HOOK_CAPTURE_TIMEOUT_S = 10;
/**
 * The tool-context hook sits INSIDE the tool-call path, so its budget is the
 * tightest of the four: on a gate miss it does no network at all and returns in
 * milliseconds, and on a hit it makes exactly one ranked lookup. A timeout here
 * costs a missed injection, never a blocked tool.
 */
const HOOK_TOOLCONTEXT_TIMEOUT_S = 5;
/**
 * The compaction latch writes one small JSON file and exits - no network, no
 * transcript read. 2s is generous; it exists so a wedged filesystem cannot hold
 * a session open at the moment the user is waiting to resume.
 */
const HOOK_COMPACT_TIMEOUT_S = 2;
/**
 * Recall for a subagent reads two small files beside the parent's marker and
 * makes no request, so it returns in milliseconds. The subagent waits on it.
 */
const HOOK_SUBAGENT_TIMEOUT_S = 3;

/**
 * Every event a complete install registers.
 *
 * Exported because `doctor` has to be able to ask *how many of these are
 * actually wired* see `InstalledHooks.events`. A local copy of this list in
 * the health check would be the same defect as a local copy of product logic.
 */
export const MANAGED_HOOK_EVENTS = [
  'UserPromptSubmit',
  'SessionEnd',
  'Stop',
  'PostToolUse',
  'PreToolUse',
  // Fires on compaction: the hook acts on `source: "compact"` alone, so a
  // compaction cannot delete a session's Harbor context unnoticed. The other
  // sources are a no-op.
  'SessionStart',
  // A subagent starts in a fresh context and sees none of the parent's
  // `<prior_knowledge>`; this hook's `additionalContext` reaches the subagent.
  'SubagentStart',
] as const;

const HOOK_EVENTS = MANAGED_HOOK_EVENTS;

/**
 * Devin's names for the same tools, added to every tool matcher. Devin runs the
 * hooks in this file and calls its shell `exec`, so with Claude's names alone a
 * guardrail on `git push --force` would never be spawned there. The hook maps
 * the names back (`_shared.mjs` `DEVIN_TOOL_ALIASES`, only under Devin). Claude
 * Code has no tool by these lowercase names, so on Claude they match nothing.
 */
const DEVIN_TOOL_NAMES = 'exec|edit|write|read|grep';
/**
 * Tool matcher for the lookup arm of `session-toolcontext.mjs`. The hook
 * re-checks `tool_name` itself; the matcher only spares Claude Code the process
 * spawn on other tool calls. For `Bash` and `Grep` the hook reads the search
 * pattern, keeps only identifier-grade names, and asks the brain for facts
 * containing them: only the term leaves the machine. Harbor's own save tool
 * matches under any server name, for the chip that says what it kept
 * (`hooks/_receipt.mjs`); the hook makes no request for it.
 */
const TOOLCONTEXT_EDIT_MATCHER = `Write|Edit|Read|Bash|Grep|mcp__.*__harbor_record_learning|${DEVIN_TOOL_NAMES}`;
/**
 * Tool matcher for the PreToolUse arm: the file tools, `Bash`, `Read` and `Grep`
 * (a content-mode grep prints a file's lines, so it is a read), and `mcp__.*`.
 * Claude Code names an MCP call `mcp__<server>__<tool>` on PreToolUse, before
 * its own permission check, so a guardrail can refuse a server's tool the way a
 * rule on `gh pr merge` refuses the shell. It is one group, not two: the script
 * branches on `tool_name` itself. `harbor update` rewrites Harbor's entries.
 */
const TOOLCONTEXT_BASH_MATCHER = `Bash|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|mcp__.*|${DEVIN_TOOL_NAMES}`;

export interface ClaudePaths {
  readonly claudeDir: string;
  /** Hooks, permissions, env. Not the MCP entry; see `mcpConfigPath`. */
  readonly settingsPath: string;
  /**
   * `~/.claude.json` - where Claude Code reads user-scope `mcpServers`, and the
   * only file that can answer "is the MCP server installed?". Sits beside
   * `~/.claude/`, not inside it. See the top of this file.
   */
  readonly mcpConfigPath: string;
}

export function resolveClaudePaths(home: string = homedir()): ClaudePaths {
  const claudeDir = join(home, '.claude');
  return {
    claudeDir,
    settingsPath: join(claudeDir, 'settings.json'),
    mcpConfigPath: join(home, '.claude.json'),
  };
}

/**
 * Throws `ConfigParseError`, not `Error`, and that is load-bearing. The
 * file-level operations below turn it into one that names the FULL PATH and
 * says what to do; a bare `Error` would have to be recognised by its message
 * text. The messages themselves are unchanged. `config-fault.ts`.
 */
export function parseRoot(
  existing: string,
  allowEmpty: boolean,
  label = 'settings.json'
): Record<string, unknown> {
  if (existing.trim().length === 0) {
    if (allowEmpty) return {};
    throw new ConfigParseError(label, 'Config is empty');
  }
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch (err) {
    throw new ConfigParseError(label, `Failed to parse ${label}: ${(err as Error).message}`);
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new ConfigParseError(label, `${label} root is not an object`);
  }
  return root as Record<string, unknown>;
}

export const serialise = (root: unknown): string => `${JSON.stringify(root, null, 2)}\n`;

// ─── MCP entry ─────────────────────────────────────────────────────────

export interface McpServerEntry {
  readonly type: 'http';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * The header that tells the remote MCP server which repo it is talking to; it
 * is why project-scoped entries exist below.
 *
 * Keep in sync with `packages/mcp-server/src/index.ts#extractOriginHeader`,
 * the only reader. Drift is not a crash: a capture silently loses its repo and
 * falls back to a cross-repo recency guess.
 */
export const ORIGIN_HEADER = 'x-harbor-origin';

/**
 * `originUrl` is the repo's NORMALISED origin (`origin.ts#normalizeOriginUrl`),
 * which is the one key the CLI, the hooks and the backend already agree on.
 * Omitted for the user-scope entry, which serves every repo and can therefore
 * name none.
 */
export function buildMcpServerEntry(
  mcpUrl: string,
  token: string,
  originUrl?: string
): McpServerEntry {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (originUrl !== undefined && originUrl !== '') headers[ORIGIN_HEADER] = originUrl;
  return { type: 'http', url: mcpUrl, headers };
}

/** The origin a written entry carries, if it is one of ours. */
function originOfEntry(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object') return undefined;
  const headers = (entry as Record<string, unknown>).headers;
  if (headers === null || typeof headers !== 'object') return undefined;
  const origin = (headers as Record<string, unknown>)[ORIGIN_HEADER];
  return typeof origin === 'string' && origin !== '' ? origin : undefined;
}

/**
 * Every `projects.<path>` object in `~/.claude.json` that already holds an entry
 * of ours, paired with the path it is filed under.
 *
 * Claude Code's project scope REPLACES user scope for that project rather than
 * merging into it, so each project entry carries its own copy of the bearer.
 * That is what makes the rotation sweep below mandatory rather than tidy.
 */
function ourProjectEntries(
  root: Record<string, unknown>
): { path: string; servers: Record<string, unknown> }[] {
  const projects = root.projects;
  if (projects === null || typeof projects !== 'object' || Array.isArray(projects)) {
    return [];
  }
  const found: { path: string; servers: Record<string, unknown> }[] = [];
  for (const [path, project] of Object.entries(projects as Record<string, unknown>)) {
    if (project === null || typeof project !== 'object' || Array.isArray(project)) continue;
    const servers = (project as Record<string, unknown>).mcpServers;
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) continue;
    const bag = servers as Record<string, unknown>;
    if (MCP_KEY in bag) {
      found.push({ path, servers: bag });
    }
  }
  return found;
}

/**
 * True when this file carries an entry of ours. The migration off `settings.json` needs it: rewriting a file just to
 * delete a key it never had would create an empty `settings.json` on a
 * Cursor-only machine and dirty a hand-maintained one for no reason.
 */
export function hasOurMcpEntry(existing: string): boolean {
  if (existing.trim() === '') return false;
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return false;
  }
  const servers = (root as Record<string, unknown> | null)?.mcpServers;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return false;
  const keys = servers as Record<string, unknown>;
  return MCP_KEY in keys;
}

/**
 * True when `~/.claude.json` carries an entry of ours in EITHER scope.
 *
 * `hasOurMcpEntry` is the user scope only, which is right for the
 * `settings.json` migration it was written for and wrong for a teardown: a
 * project entry holds its own copy of the bearer (`ourProjectEntries`), so
 * asking only the user scope is how `uninstall` and `logout` skipped a file
 * that still held a live key.
 */
export function carriesOurMcpEntry(existing: string): boolean {
  if (hasOurMcpEntry(existing)) return true;
  if (existing.trim() === '') return false;
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return false;
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return false;
  return ourProjectEntries(root as Record<string, unknown>).length > 0;
}

/**
 * Idempotent: the `harbor` key is replaced wholesale on every call.
 *
 * **It also re-stamps the bearer on every PROJECT entry it finds, and that is
 * not housekeeping.** Project scope replaces user scope rather than merging, so
 * each project entry holds its own copy of the token; a rotation that refreshed
 * only the user-scope entry would leave every repo a person has ever run `init` in
 * authenticating with a dead bearer, and the failure would look like the MCP
 * server being down rather than like a stale config. Each entry keeps its own
 * `x-harbor-origin` - that is the one field the sweep must not touch.
 */
export function mergeMcpServer(
  existing: string,
  mcpUrl: string,
  token: string
): string {
  const root = parseRoot(existing, true, '.claude.json');
  let servers = root.mcpServers;
  if (servers === undefined) {
    servers = {};
    root.mcpServers = servers;
  }
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('mcpServers is not an object');
  }
  // Clear the old spellings before writing the current one, so a re-install is
  // a rename rather than an accumulation of dead sibling entries.
  deleteAllOurKeys(servers as Record<string, unknown>);
  (servers as Record<string, unknown>)[MCP_KEY] = buildMcpServerEntry(mcpUrl, token);
  for (const { servers: bag } of ourProjectEntries(root)) {
    const origin = originOfEntry(bag[MCP_KEY]);
    deleteAllOurKeys(bag);
    bag[MCP_KEY] = buildMcpServerEntry(mcpUrl, token, origin);
  }
  return serialise(root);
}

/**
 * File this repo's own entry under `projects.<repoPath>`, carrying its
 * origin.
 *
 * `repoPath` is the git root, because that is where Claude Code is launched from
 * in the ordinary case and `projects` is keyed by launch directory. A session
 * started in a subdirectory finds no project entry and falls back to the
 * user-scope one, which carries no origin.
 */
export function mergeProjectMcpServer(
  existing: string,
  opts: {
    readonly repoPath: string;
    readonly mcpUrl: string;
    readonly token: string;
    readonly originUrl: string;
  }
): string {
  const root = parseRoot(existing, true, '.claude.json');
  let projects = root.projects;
  if (projects === undefined) {
    projects = {};
    root.projects = projects;
  }
  if (projects === null || typeof projects !== 'object' || Array.isArray(projects)) {
    throw new Error('projects is not an object');
  }
  const bag = projects as Record<string, unknown>;
  // Merge into whatever Claude Code already keeps here. This object is its
  // per-project history (`allowedTools`, `mcpContextUris`, the transcript
  // pointers); replacing it wholesale to add one key would delete the lot.
  let project = bag[opts.repoPath];
  if (project === undefined || project === null || typeof project !== 'object' || Array.isArray(project)) {
    project = {};
    bag[opts.repoPath] = project;
  }
  const entry = project as Record<string, unknown>;
  let servers = entry.mcpServers;
  if (servers === undefined || servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    servers = {};
    entry.mcpServers = servers;
  }
  const bagServers = servers as Record<string, unknown>;
  deleteAllOurKeys(bagServers);
  bagServers[MCP_KEY] = buildMcpServerEntry(opts.mcpUrl, opts.token, opts.originUrl);
  return serialise(root);
}

/**
 * The `harbor` entry already filed under `projects.<repoPath>`, or undefined.
 *
 * Navigates rather than reusing `ourProjectEntries`, which answers a different
 * question (every path carrying an entry of ours) and would make the caller
 * search a list to find the one key it already knows.
 */
function installedProjectEntry(existing: string, repoPath: string): unknown {
  if (existing.trim() === '') return undefined;
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return undefined;
  }
  const projects = (root as Record<string, unknown> | null)?.projects;
  if (projects === null || typeof projects !== 'object' || Array.isArray(projects)) {
    return undefined;
  }
  const project = (projects as Record<string, unknown>)[repoPath];
  if (project === null || typeof project !== 'object' || Array.isArray(project)) {
    return undefined;
  }
  const servers = (project as Record<string, unknown>).mcpServers;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    return undefined;
  }
  return (servers as Record<string, unknown>)[MCP_KEY];
}

/**
 * True when the project entry on disk is byte-for-byte the one we would write.
 *
 * This is about write frequency, so the daily job can call
 * `installProjectOrigin` on every run. `updateFileLocked` skips an unchanged
 * write, but `~/.claude.json` belongs to Claude Code, which rewrites it and owes
 * us no formatting; comparing the value we would write does not depend on that.
 * It compares the whole entry, not just the origin, so an entry on a rotated
 * bearer is re-stamped.
 */
export function projectEntryIsCurrent(
  existing: string,
  repoPath: string,
  opts: { readonly mcpUrl: string; readonly token: string; readonly originUrl: string }
): boolean {
  const current = installedProjectEntry(existing, repoPath);
  if (current === undefined) return false;
  return (
    JSON.stringify(current) ===
    JSON.stringify(buildMcpServerEntry(opts.mcpUrl, opts.token, opts.originUrl))
  );
}

/** Clears BOTH scopes - a user-scope-only removal would leave every repo wired. */
export function removeMcpServer(existing: string, label = '.claude.json'): string {
  if (existing.trim() === '') return existing;
  const root = parseRoot(existing, false, label);
  const servers = root.mcpServers;
  if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
    deleteAllOurKeys(servers as Record<string, unknown>);
  }
  const projects = root.projects as Record<string, unknown> | undefined;
  for (const { path, servers: bag } of ourProjectEntries(root)) {
    deleteAllOurKeys(bag);
    // `mergeProjectMcpServer` CREATES `{ mcpServers: {...} }` for a repo Claude
    // Code never opened, so an entry holding nothing else once ours is gone is
    // ours to take back. One Claude Code wrote keeps its history, and its own
    // (possibly empty) `mcpServers`, untouched.
    const project = projects?.[path] as Record<string, unknown> | undefined;
    if (project && Object.keys(project).length === 1 && Object.keys(bag).length === 0) {
      delete projects?.[path];
    }
  }
  return serialise(root);
}

/** The bearer one MCP entry carries, or null. */
function bearerOf(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const headers = (entry as Record<string, unknown>).headers;
  if (headers === null || typeof headers !== 'object') return null;
  const auth = (headers as Record<string, unknown>).Authorization;
  if (typeof auth !== 'string' || auth.trim() === '') return null;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

/** The bearer currently installed, or null. This is what the hooks read too. */
export function readInstalledToken(existing: string): string | null {
  if (existing.trim() === '') return null;
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return null;
  }
  const servers = (root as Record<string, unknown> | null)?.mcpServers;
  if (servers === null || typeof servers !== 'object') return null;
  return bearerOf((servers as Record<string, unknown>)[MCP_KEY]);
}

/**
 * Every distinct bearer an entry of ours holds, in either scope: the user
 * entry first, then each `projects.<path>` copy.
 *
 * The hooks read only the user entry, but `installProjectOrigin` stamps the
 * bearer into every repo Harbor was bound in, so a teardown must also revoke
 * the copies. Otherwise removing the user entry by hand leaves a working key
 * per repo.
 */
export function readEveryInstalledToken(existing: string): string[] {
  if (existing.trim() === '') return [];
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return [];
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return [];
  const record = root as Record<string, unknown>;
  const bags: Record<string, unknown>[] = [];
  const servers = record.mcpServers;
  if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
    bags.push(servers as Record<string, unknown>);
  }
  for (const { servers: bag } of ourProjectEntries(record)) bags.push(bag);

  const found = new Set<string>();
  for (const bag of bags) {
    const bearer = bearerOf(bag[MCP_KEY]);
    if (bearer !== null) found.add(bearer);
  }
  return [...found];
}

/** The MCP URL currently installed, or null - `doctor` prints where it points. */
export function readInstalledMcpUrl(existing: string): string | null {
  if (existing.trim() === '') return null;
  try {
    const root = JSON.parse(existing) as Record<string, unknown>;
    const servers = root.mcpServers as Record<string, unknown> | undefined;
    const entry = servers?.[MCP_KEY] as Record<string, unknown> | undefined;
    return typeof entry?.url === 'string' ? entry.url : null;
  } catch {
    return null;
  }
}

// ─── Hooks block ───────────────────────────────────────────────────────

/** "Ours" is decided by basename, so a re-install finds prior entries whatever
 *  path they were installed from. */
export function isOurHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const base = command.trim().split(/[\\/]/).pop();
  return (
    base === HOOK_CONTEXT_BASENAME ||
    base === HOOK_REPORT_BASENAME ||
    base === HOOK_CAPTURE_BASENAME ||
    base === HOOK_COMPACT_BASENAME ||
    // A new hook script must be added here as well as to `mergeHooks`. This
    // predicate is how uninstall and re-install recognise our entries: omit a
    // script and `harbor off` leaves it behind and every re-install appends
    // another copy.
    base === HOOK_TOOLCONTEXT_BASENAME
  );
}

/** Strip our hooks from one event array, preserving every foreign entry. */
function stripOurHooks(event: unknown): unknown[] {
  if (!Array.isArray(event)) return [];
  const out: unknown[] = [];
  for (const group of event) {
    if (group === null || typeof group !== 'object' || Array.isArray(group)) {
      out.push(group);
      continue;
    }
    const g = group as Record<string, unknown>;
    if (!Array.isArray(g.hooks)) {
      out.push(group);
      continue;
    }
    const kept = (g.hooks as unknown[]).filter((h) => {
      if (h === null || typeof h !== 'object' || Array.isArray(h)) return true;
      // A dead entry goes too - see `hook-entry.ts` for whose it was and why
      // removing it cannot cost anyone a working hook.
      if (isUnrunnableCommandEntry(h)) return false;
      return !isOurHookCommand((h as Record<string, unknown>).command);
    });
    if (kept.length === 0) continue;
    out.push({ ...g, hooks: kept });
  }
  return out;
}

const commandHookGroup = (command: string, timeout: number): unknown => ({
  hooks: [{ type: 'command', command, timeout }],
});

/** Same shape plus a `matcher` - the tool-scoped events need one. */
const matchedHookGroup = (
  matcher: string,
  command: string,
  timeout: number
): unknown => ({
  matcher,
  hooks: [{ type: 'command', command, timeout }],
});

export interface HookPaths {
  readonly contextHookPath: string;
  readonly reportHookPath: string;
  readonly captureHookPath: string;
  readonly toolContextHookPath: string;
  readonly compactHookPath: string;
}

/** One hook group a complete Claude Code install registers. */
export interface ClaudeHookRegistration {
  readonly event: (typeof MANAGED_HOOK_EVENTS)[number];
  /** Tool matcher, for the tool-scoped events only. */
  readonly matcher?: string;
  /** Which installed script runs, as `HookPaths` names it... */
  readonly path: keyof HookPaths;
  /** ...and as the file under `~/.harbor/bin` is called. */
  readonly basename: string;
  readonly timeout: number;
}

/**
 * Every group `mergeHooks` writes, in the order it writes them.
 *
 * Exported for `harbor init --repo`, and one table for that reason. It
 * registers these same events in a repo's own `.claude/settings.json`, through
 * `.harbor/hook.sh` rather than an absolute path. Two lists would be two installs
 * that drift, and the symptom of that drift is a cloud agent with no guardrail.
 */
export const CLAUDE_HOOK_REGISTRATIONS: readonly ClaudeHookRegistration[] = [
  {
    event: 'UserPromptSubmit',
    path: 'contextHookPath',
    basename: HOOK_CONTEXT_BASENAME,
    timeout: HOOK_CONTEXT_TIMEOUT_S,
  },
  {
    event: 'SessionEnd',
    path: 'reportHookPath',
    basename: HOOK_REPORT_BASENAME,
    timeout: HOOK_REPORT_TIMEOUT_S,
  },
  {
    event: 'Stop',
    path: 'captureHookPath',
    basename: HOOK_CAPTURE_BASENAME,
    timeout: HOOK_CAPTURE_TIMEOUT_S,
  },
  // The pull side. Two events, one script (see its header): the split is by
  // ability rather than preference. `PostToolUse` is the event whose
  // `additionalContext` support is unambiguous, and `PreToolUse` is the only one
  // that can stop a destructive command before it runs.
  {
    event: 'PostToolUse',
    matcher: TOOLCONTEXT_EDIT_MATCHER,
    path: 'toolContextHookPath',
    basename: HOOK_TOOLCONTEXT_BASENAME,
    timeout: HOOK_TOOLCONTEXT_TIMEOUT_S,
  },
  {
    event: 'PreToolUse',
    matcher: TOOLCONTEXT_BASH_MATCHER,
    path: 'toolContextHookPath',
    basename: HOOK_TOOLCONTEXT_BASENAME,
    timeout: HOOK_TOOLCONTEXT_TIMEOUT_S,
  },
  // The compaction latch. `SessionStart` is the only Claude Code event that
  // fires after a compaction; the hook itself filters on `source`.
  {
    event: 'SessionStart',
    path: 'compactHookPath',
    basename: HOOK_COMPACT_BASENAME,
    timeout: HOOK_COMPACT_TIMEOUT_S,
  },
  // The recall script, on its own branch: the subagent is handed what the
  // parent was given (`hooks/_subagent.mjs`). No matcher, so every subagent type.
  {
    event: 'SubagentStart',
    path: 'contextHookPath',
    basename: HOOK_CONTEXT_BASENAME,
    timeout: HOOK_SUBAGENT_TIMEOUT_S,
  },
];

/** The settings.json group for one registration, running `command`. */
export function hookGroupFor(
  row: ClaudeHookRegistration,
  command: string,
  timeout: number = row.timeout
): unknown {
  return row.matcher === undefined
    ? commandHookGroup(command, timeout)
    : matchedHookGroup(row.matcher, command, timeout);
}

/** Idempotent: prior entries are stripped first, so re-install never doubles. */
export function mergeHooks(existing: string, paths: HookPaths): string {
  const root = parseRoot(existing, true);
  let hooks = root.hooks;
  if (hooks === undefined) {
    hooks = {};
    root.hooks = hooks;
  }
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error('hooks is not an object');
  }
  const h = hooks as Record<string, unknown>;
  for (const row of CLAUDE_HOOK_REGISTRATIONS) {
    h[row.event] = [...stripOurHooks(h[row.event]), hookGroupFor(row, paths[row.path])];
  }
  return serialise(root);
}

/** Leaves no cruft: an emptied event key goes, and an emptied `hooks` too. */
export function removeHooks(existing: string): string {
  if (existing.trim() === '') return existing;
  const root = parseRoot(existing, false);
  const hooks = root.hooks;
  if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) {
    const h = hooks as Record<string, unknown>;
    for (const event of HOOK_EVENTS) {
      if (!(event in h)) continue;
      const stripped = stripOurHooks(h[event]);
      if (stripped.length === 0) delete h[event];
      else h[event] = stripped;
    }
    if (Object.keys(h).length === 0) delete root.hooks;
  }
  return serialise(root);
}

export interface InstalledHooks {
  /**
   * ANY of ours is live, anywhere.
   *
   * Deliberately not *"the install is complete"*, and the two must not be
   * confused. `harbor off` needs this reading: a hand-edited settings.json, or an
   * install interrupted between events, leaves one hook firing on every turn,
   * and a toggle that read `false` there would report a silence that is not
   * happening. Ask `events` when the question is coverage.
   */
  readonly installed: boolean;
  /** Absolute command paths found, so `doctor` can report a stale one. */
  readonly commands: readonly string[];
  /**
   * Which of `MANAGED_HOOK_EVENTS` actually carry one of our commands.
   *
   * Ask this, not `installed` or `commands.length`, when the question is
   * whether the install is complete: a `settings.json` carrying only
   * `UserPromptSubmit` has one command live and capture and tool context
   * wired to nothing.
   */
  readonly events: readonly string[];
}

export function readInstalledHooks(existing: string): InstalledHooks {
  const commands: string[] = [];
  const events: string[] = [];
  const empty = { installed: false, commands, events };
  if (existing.trim() === '') return empty;
  let root: unknown;
  try {
    root = JSON.parse(existing);
  } catch {
    return empty;
  }
  const hooks = (root as Record<string, unknown> | null)?.hooks;
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return empty;
  }
  for (const event of HOOK_EVENTS) {
    const groups = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(groups)) continue;
    const before = commands.length;
    for (const group of groups) {
      if (group === null || typeof group !== 'object') continue;
      const inner = (group as Record<string, unknown>).hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        if (h === null || typeof h !== 'object') continue;
        const command = (h as Record<string, unknown>).command;
        if (isOurHookCommand(command)) commands.push(String(command));
      }
    }
    if (commands.length > before) events.push(event);
  }
  return { installed: commands.length > 0, commands, events };
}

// ─── File-level operations ─────────────────────────────────────────────

const ensureClaudeDir = ensureConfigDir;

/**
 * `updateFileLocked`, with the path attached to anything the transform threw.
 *
 * Every write in this file goes through here. A transform knows the
 * bytes and a label; only the caller knows which of the four files called
 * `settings.json` on a Claude Code machine it was reading, and the reader who
 * has to fix it needs exactly that. `config-fault.ts`.
 */
async function updateClaudeFile(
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
 * Can `init` write both of Claude's files, before it tries?
 *
 * Uses `parseRoot` rather than a second reader. A preflight that parses
 * more leniently than the writer would pass a file the writer then refuses,
 * which is the half-installed machine this check exists to prevent, arrived at
 * by a longer route.
 */
export async function configFaults(home?: string): Promise<readonly ConfigFault[]> {
  const paths = resolveClaudePaths(home);
  const targets: readonly (readonly [string, string])[] = [
    [paths.settingsPath, 'settings.json'],
    [paths.mcpConfigPath, '.claude.json'],
  ];
  const faults: ConfigFault[] = [];
  for (const [path, label] of targets) {
    let existing: string;
    try {
      existing = await readIfExists(path);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
      continue;
    }
    try {
      // `allowEmpty`: an absent file is what every fresh machine has, and the
      // writers create it. Only bytes that are THERE and unreadable are a fault.
      parseRoot(existing, true, label);
    } catch (err) {
      faults.push({ path, detail: (err as Error).message });
    }
  }
  return faults;
}

/**
 * Read `~/.claude/settings.json` once so several `doctor` checks share one I/O.
 *
 * This answers HOOK questions only. Anything asking about the MCP server -
 * is it installed, where does it point, what bearer does it hold - must read
 * `readClaudeMcpConfig` instead, or it is reading the file we stopped writing.
 */
export async function readClaudeSettings(home?: string): Promise<string> {
  return readIfExists(resolveClaudePaths(home).settingsPath);
}

/** Read `~/.claude.json` - the file every MCP question has to be asked of. */
export async function readClaudeMcpConfig(home?: string): Promise<string> {
  return readIfExists(resolveClaudePaths(home).mcpConfigPath);
}

/**
 * Register the MCP server, and remove the entry from `settings.json`, where
 * older versions wrote it and nothing reads it.
 *
 * `~/.claude.json` is Claude Code's own live file. We parse and reserialise it
 * whole, so an `init` racing a running Claude Code can lose that session's
 * write. `claude mcp add` takes the same risk; `init` is an interactive,
 * once-per-machine command, so this is accepted.
 */
export async function installMcpServer(opts: {
  readonly mcpUrl: string;
  readonly token: string;
  readonly home?: string;
  /**
   * The repo this install is standing in, when it is one. Both or
   * neither: an origin with nowhere to file it, or a path with no origin to
   * carry, is not a project entry worth writing.
   */
  readonly repoPath?: string;
  readonly originUrl?: string;
}): Promise<string> {
  const paths = resolveClaudePaths(opts.home);
  await ensureClaudeDir(paths.claudeDir);
  await updateClaudeFile(paths.mcpConfigPath, (existing) =>
    mergeMcpServer(existing, opts.mcpUrl, opts.token)
  );
  // Separate lock pass, deliberately: the user-scope entry is what makes the
  // server reachable at all, and it must land even if this repo turns out to
  // have no origin. One combined write would tie the two outcomes together.
  if (opts.repoPath && opts.originUrl) {
    await updateClaudeFile(paths.mcpConfigPath, (existing) =>
      mergeProjectMcpServer(existing, {
        repoPath: opts.repoPath!,
        mcpUrl: opts.mcpUrl,
        token: opts.token,
        originUrl: opts.originUrl!,
      })
    );
  }
  await stripLegacyMcpEntry(paths.settingsPath);
  return paths.mcpConfigPath;
}

/**
 * Give an already-installed machine this repo's origin, without
 * re-minting anything. `harbor bind` calls it: binding a repo is exactly the
 * moment "this local checkout is that Space" becomes true, and the entry is what
 * carries it to the MCP server.
 *
 * No-ops when the machine has no user-scope entry (Claude is not wired here) or
 * when the repo has no origin.
 */
export async function installProjectOrigin(opts: {
  readonly repoPath: string;
  readonly originUrl: string;
  readonly home?: string;
}): Promise<string | null> {
  if (opts.originUrl === '') return null;
  const paths = resolveClaudePaths(opts.home);
  const existing = await readIfExists(paths.mcpConfigPath);
  const token = readInstalledToken(existing);
  const mcpUrl = readInstalledMcpUrl(existing);
  if (!token || !mcpUrl) return null;
  // Nothing to do, and saying so BEFORE taking the lock is the point, see
  // `projectEntryIsCurrent`. This is the daily job's steady state.
  if (projectEntryIsCurrent(existing, opts.repoPath, { mcpUrl, token, originUrl: opts.originUrl })) {
    return paths.mcpConfigPath;
  }
  await updateClaudeFile(paths.mcpConfigPath, (current) =>
    mergeProjectMcpServer(current, {
      repoPath: opts.repoPath,
      mcpUrl,
      token,
      originUrl: opts.originUrl,
    })
  );
  return paths.mcpConfigPath;
}

/** Delete a pre-0.1.2 MCP entry from `settings.json`, touching nothing else. */
async function stripLegacyMcpEntry(settingsPath: string): Promise<void> {
  const existing = await readIfExists(settingsPath);
  if (!hasOurMcpEntry(existing)) return;
  await updateClaudeFile(settingsPath, (current) =>
    removeMcpServer(current, 'settings.json')
  );
}

export async function installHooks(
  paths: HookPaths,
  home?: string
): Promise<string> {
  const claude = resolveClaudePaths(home);
  await ensureClaudeDir(claude.claudeDir);
  await updateClaudeFile(claude.settingsPath, (existing) =>
    mergeHooks(existing, paths)
  );
  return claude.settingsPath;
}

export async function uninstallHooks(home?: string): Promise<string> {
  const claude = resolveClaudePaths(home);
  await updateClaudeFile(claude.settingsPath, (existing) => removeHooks(existing));
  return claude.settingsPath;
}

/** Removes from both homes - see `installMcpServer` for why there are two. */
export async function uninstallMcpServer(home?: string): Promise<string> {
  const claude = resolveClaudePaths(home);
  // Either scope: a project copy left behind is a live bearer (`carriesOurMcpEntry`).
  if (carriesOurMcpEntry(await readIfExists(claude.mcpConfigPath))) {
    await updateClaudeFile(claude.mcpConfigPath, (existing) => removeMcpServer(existing));
  }
  await stripLegacyMcpEntry(claude.settingsPath);
  return claude.mcpConfigPath;
}
