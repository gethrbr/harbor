// One MCP setup for every agent: which MCP servers each agent on this machine has at user
// scope, and "Add to the others", which writes a server into each agent that lacks it, in
// that agent's own config file and format.
//
// What it reads comes from `agent-inventory.ts`. What it writes:
// - Claude Code: `~/.claude.json` `mcpServers`, Cursor: `~/.cursor/mcp.json` `mcpServers`,
//   Copilot CLI: `~/.copilot/mcp-config.json` `mcpServers`. Parsed as plain JSON and
//   written back whole, so every other key is kept. A file that is not plain JSON (Cursor
//   allows comments) is never rewritten: the person adds the server by hand.
// - Codex: `~/.codex/config.toml`. One `[mcp_servers.<name>]` table appended at the end;
//   nothing above it is touched.
//
// Safety, before every write: the file as it was is copied next to it
// (`<file>.harbor-backup-<time>`), the new text goes to a temp file renamed over the old
// one, and the write is recorded so `undoLastMcpWrite` can take it back. A server whose
// entry holds a secret (an `env` value, a header, a token in its arguments or URL) is never
// copied. Every path comes from `options`, read at call time: a test passes a temp home.

import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  codexEntries,
  displayPath,
  readAgentInventory,
  UNREADABLE_URL,
  type McpServerFound,
  type McpTransport,
  type UnreadableFile,
} from './agent-inventory.js';
import { resolveCodexPaths } from './providers/codex.js';
import { resolveCopilotPaths } from './providers/copilot.js';
import { resolveCursorPaths, stripJsonComments } from './providers/cursor.js';

/** The agents Harbor can add a server to. Gemini and OpenCode are not read by the inventory yet. */
export type SyncAgent = 'claude' | 'codex' | 'cursor' | 'copilot';

export const SYNC_AGENTS: readonly SyncAgent[] = ['claude', 'codex', 'cursor', 'copilot'];

export const SYNC_AGENT_NAMES: Readonly<Record<SyncAgent, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
};

export interface McpSyncOptions {
  readonly home: string;
  /** Where the record of the last write is kept, for Undo (`~/.harbor` in the app). */
  readonly stateDir: string;
  /** Overrides, so a test never depends on `CODEX_HOME` / `COPILOT_HOME` in its environment. */
  readonly codexDir?: string;
  readonly copilotDir?: string;
  readonly vscodeUserDirs?: readonly string[];
  /** The clock, for backup names and the record. */
  readonly now?: () => Date;
}

/** A write Harbor refused, worded for the person: what, why, and what to do. */
export class McpSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpSyncError';
  }
}

/** One agent the server can be written to, and the exact lines that will land in its file. */
export interface McpTarget {
  readonly agent: SyncAgent;
  /** The file, absolute. */
  readonly path: string;
  /** The file as a person reads it: `~/.codex/config.toml`. */
  readonly shownPath: string;
  /** Where in the file the lines go, in plain words: "under mcpServers", "at the end". */
  readonly where: string;
  /** The exact lines Harbor writes. */
  readonly lines: readonly string[];
  /** For a JSON file, the entry those lines are; null for Codex. */
  readonly entry: Record<string, unknown> | null;
}

/** One agent that lacks the server but cannot be given it by Harbor, and why. */
export interface McpTargetRefused {
  readonly agent: SyncAgent;
  readonly why: string;
}

/** One MCP server as a person thinks of it, across every agent. */
export interface McpServerRow {
  /** Stable while the configs do not change: what the server is, or its name. */
  readonly id: string;
  readonly key: string;
  readonly identity: string | null;
  readonly transport: McpTransport;
  /** The agents that have it at user scope. */
  readonly has: readonly SyncAgent[];
  /** The agents that lack it and Harbor can add it to. */
  readonly targets: readonly McpTarget[];
  /** The agents that lack it and Harbor cannot add it to, with why. */
  readonly refused: readonly McpTargetRefused[];
  /** Why the server is never copied ("Has a secret, add it by hand"), or null. */
  readonly blocked: string | null;
}

/** What the last write did, for the Undo line. */
export interface LastWriteSummary {
  readonly at: string;
  readonly key: string;
  readonly agents: readonly SyncAgent[];
}

export interface McpSyncView {
  /** The agents found on this machine, in a fixed order. */
  readonly agents: readonly SyncAgent[];
  readonly servers: readonly McpServerRow[];
  readonly unreadable: readonly UnreadableFile[];
  readonly lastWrite: LastWriteSummary | null;
}

export interface McpWritten {
  readonly agent: SyncAgent;
  readonly path: string;
  /** The copy kept before the write, or null when the file did not exist. */
  readonly backup: string | null;
}

// ─── Paths ─────────────────────────────────────────────────────────────

interface AgentFiles {
  readonly dir: Readonly<Record<SyncAgent, readonly string[]>>;
  readonly target: Readonly<Record<SyncAgent, string>>;
}

function agentFiles(options: McpSyncOptions): AgentFiles {
  const { home } = options;
  const codexDir = options.codexDir ?? resolveCodexPaths(home).codexDir;
  const copilotDir = options.copilotDir ?? resolveCopilotPaths(home).copilotDir;
  const cursor = resolveCursorPaths(home);
  return {
    dir: {
      claude: [join(home, '.claude'), join(home, '.claude.json')],
      codex: [codexDir],
      cursor: [cursor.cursorDir],
      copilot: [copilotDir],
    },
    target: {
      claude: join(home, '.claude.json'),
      codex: join(codexDir, 'config.toml'),
      cursor: cursor.mcpJsonPath,
      copilot: join(copilotDir, 'mcp-config.json'),
    },
  };
}

function lastWriteFile(options: McpSyncOptions): string {
  return join(options.stateDir, 'mcp-sync-last.json');
}

async function exists(path: string): Promise<boolean> {
  try {
    await fsp.lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The file's text, or null when it is not there. Other errors throw. */
async function readOrNull(path: string): Promise<string | null> {
  try {
    return await fsp.readFile(path, 'utf8');
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// ─── What a server is, made portable ───────────────────────────────────

/** The part of a server that carries across agents: how it starts, or where it is. */
interface PortableSpec {
  readonly command: string | null;
  readonly args: readonly string[];
  readonly url: string | null;
  /** A remote server's protocol. Null for a local one. */
  readonly remote: 'http' | 'sse' | null;
}

type SpecResult = { readonly ok: true; readonly spec: PortableSpec } | { readonly ok: false; readonly why: string };

const HAS_SECRET = 'Has a secret, add it by hand';
const UNKNOWN_START = 'Harbor cannot tell how it starts, add it by hand';

function settingsWords(names: readonly string[]): string {
  return `Has ${names.length === 1 ? 'a setting' : 'settings'} Harbor does not copy (${names.join(', ')}), add it by hand`;
}

/** Keys of a JSON entry that carry across, when they hold what is expected. */
const JSON_KEYS = new Set(['type', 'command', 'args', 'url', 'serverUrl', 'disabled', 'enabled', 'env', 'headers', 'tools']);

function remoteKind(type: unknown, url: string): 'http' | 'sse' {
  if (type === 'sse') return 'sse';
  if (typeof type === 'string' && type !== '') return 'http';
  try {
    return /\/sse\/?$/.test(new URL(url).pathname) ? 'sse' : 'http';
  } catch {
    return 'http';
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** A JSON entry (Claude, Cursor, Copilot, VS Code) as a portable spec, or why it is not copied. */
function specFromJson(entry: unknown, holdsCredential: boolean): SpecResult {
  if (holdsCredential) return { ok: false, why: HAS_SECRET };
  if (!isRecord(entry)) return { ok: false, why: UNKNOWN_START };
  if (isRecord(entry.headers) && Object.keys(entry.headers).length > 0) return { ok: false, why: HAS_SECRET };
  const other = Object.keys(entry).filter((name) => !JSON_KEYS.has(name));
  if (isRecord(entry.env) && Object.keys(entry.env).length > 0) other.unshift('env');
  if (entry.tools !== undefined && !(isStringArray(entry.tools) && entry.tools.length === 1 && entry.tools[0] === '*')) {
    other.push('tools');
  }
  if (other.length > 0) return { ok: false, why: settingsWords(other) };
  const url = typeof entry.url === 'string' ? entry.url : typeof entry.serverUrl === 'string' ? entry.serverUrl : null;
  const command = typeof entry.command === 'string' ? entry.command : null;
  const args = entry.args === undefined ? [] : entry.args;
  if (!isStringArray(args)) return { ok: false, why: UNKNOWN_START };
  if (url !== null) return { ok: true, spec: { command: null, args: [], url, remote: remoteKind(entry.type, url) } };
  if (command !== null && command.trim() !== '') return { ok: true, spec: { command, args, url: null, remote: null } };
  return { ok: false, why: UNKNOWN_START };
}

/** The top-level keys and subtables each `[mcp_servers.<name>]` server sets, by name. */
function codexKeyNames(toml: string): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  let server: string | null = null;
  // In `[mcp_servers.<name>.env]` and the like, the keys are variable names, not settings.
  let inSubtable = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const header = /^\[([^[\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) {
      const path = tomlPathParts(header[1]!);
      server = path[0] === 'mcp_servers' && path.length >= 2 ? path[1]! : null;
      inSubtable = path.length >= 3;
      if (server !== null) {
        const found = names.get(server) ?? new Set<string>();
        if (path.length >= 3) found.add(path[2]!);
        names.set(server, found);
      }
      continue;
    }
    if (line.startsWith('[')) {
      server = null;
      continue;
    }
    if (server === null || inSubtable) continue;
    const assignment = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=/.exec(line);
    if (assignment) names.get(server)?.add(assignment[1] ?? assignment[2] ?? assignment[3] ?? '');
  }
  return names;
}

/** `mcp_servers."my server".env` as its parts. */
function tomlPathParts(path: string): string[] {
  const parts: string[] = [];
  const pattern = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/y;
  let match: RegExpExecArray | null;
  while (pattern.lastIndex < path.length && (match = pattern.exec(path)) !== null) {
    parts.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return parts;
}

const CODEX_KEYS = new Set(['command', 'args', 'url', 'enabled']);

function specFromCodex(toml: string, key: string, holdsCredential: boolean): SpecResult {
  if (holdsCredential) return { ok: false, why: HAS_SECRET };
  const entry = codexEntries(toml).find((found) => found.key === key);
  if (entry === undefined) return { ok: false, why: UNKNOWN_START };
  if (entry.bearerToken !== null || Object.keys(entry.headers).length > 0) return { ok: false, why: HAS_SECRET };
  const set = codexKeyNames(toml).get(key) ?? new Set<string>();
  if (['http_headers', 'env_http_headers', 'bearer_token', 'bearer_token_env_var'].some((name) => set.has(name))) {
    return { ok: false, why: HAS_SECRET };
  }
  const other = [...set].filter((name) => !CODEX_KEYS.has(name));
  if (other.length > 0) return { ok: false, why: settingsWords(other) };
  if (entry.url !== null) return { ok: true, spec: { command: null, args: [], url: entry.url, remote: 'http' } };
  if (entry.command !== null && entry.command.trim() !== '') {
    return { ok: true, spec: { command: entry.command, args: entry.args, url: null, remote: null } };
  }
  return { ok: false, why: UNKNOWN_START };
}

/** The JSON field a source file lists its servers under: VS Code's `mcp.json` uses `servers`. */
function jsonField(found: McpServerFound): 'mcpServers' | 'servers' {
  return found.agent === 'copilot' && basename(found.sourcePath) === 'mcp.json' ? 'servers' : 'mcpServers';
}

/** One found server's portable spec, read raw from its file. */
async function specOf(found: McpServerFound, texts: Map<string, string | null>): Promise<SpecResult> {
  if (!texts.has(found.sourcePath)) texts.set(found.sourcePath, await readOrNull(found.sourcePath).catch(() => null));
  const text = texts.get(found.sourcePath) ?? null;
  if (text === null) return { ok: false, why: UNKNOWN_START };
  if (found.agent === 'codex') return specFromCodex(text, found.key, found.holdsCredential);
  try {
    const root: unknown = JSON.parse(stripJsonComments(text).text);
    const servers = isRecord(root) ? root[jsonField(found)] : undefined;
    return specFromJson(isRecord(servers) ? servers[found.key] : undefined, found.holdsCredential);
  } catch {
    return { ok: false, why: UNKNOWN_START };
  }
}

// ─── Each agent's own format ───────────────────────────────────────────

/** The entry an agent's JSON file gets, in the shape that agent's own `mcp add` writes. */
function jsonEntry(agent: Exclude<SyncAgent, 'codex'>, spec: PortableSpec): Record<string, unknown> {
  if (spec.url !== null) {
    if (agent === 'claude') return { type: spec.remote ?? 'http', url: spec.url };
    if (agent === 'copilot') return { type: spec.remote ?? 'http', url: spec.url, tools: ['*'] };
    return { url: spec.url };
  }
  const command = spec.command ?? '';
  if (agent === 'claude') return { type: 'stdio', command, args: [...spec.args], env: {} };
  if (agent === 'copilot') return { type: 'local', command, args: [...spec.args], tools: ['*'] };
  return { command, args: [...spec.args] };
}

/** A TOML basic string. JSON's escapes are TOML's, for every well-formed string. */
function tomlQuote(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlQuote(key);
}

/** The `[mcp_servers.<name>]` table Codex gets, as lines. */
function codexBlock(key: string, spec: PortableSpec): string[] {
  const lines = [`[mcp_servers.${tomlKey(key)}]`];
  if (spec.url !== null) {
    lines.push(`url = ${tomlQuote(spec.url)}`);
    return lines;
  }
  lines.push(`command = ${tomlQuote(spec.command ?? '')}`);
  if (spec.args.length > 0) lines.push(`args = [${spec.args.map(tomlQuote).join(', ')}]`);
  return lines;
}

/** The lines a JSON entry lands as inside `mcpServers`, at two spaces. */
function jsonLines(key: string, entry: Record<string, unknown>): string[] {
  const body = JSON.stringify(entry, null, 2).split('\n');
  return [`${JSON.stringify(key)}: ${body[0] ?? ''}`, ...body.slice(1)];
}

/** Lone surrogates do not survive a round trip through either format. */
function wellFormed(spec: PortableSpec): boolean {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  return [spec.command ?? '', spec.url ?? '', ...spec.args].every((value) => !lone.test(value));
}

// ─── A target file, read before planning ───────────────────────────────

type TargetState =
  | { readonly ok: true; readonly keys: ReadonlySet<string> }
  | { readonly ok: false; readonly why: string };

/** Can Harbor write this agent's file, and which server names does it hold already. */
function targetState(agent: SyncAgent, text: string | null, shownPath: string): TargetState {
  if (text === null || text.trim() === '') return { ok: true, keys: new Set() };
  if (agent === 'codex') return { ok: true, keys: new Set(codexEntries(text).map((entry) => entry.key)) };
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    const commented = stripJsonComments(text).hadComments;
    return {
      ok: false,
      why: commented
        ? `${shownPath} has comments, which Harbor would lose, so add it by hand`
        : `${shownPath} is not valid JSON, so Harbor will not change it. Fix the file, then try again`,
    };
  }
  if (!isRecord(root)) return { ok: false, why: `${shownPath} does not hold a JSON object, so Harbor will not change it` };
  const servers = root.mcpServers;
  if (servers === undefined) return { ok: true, keys: new Set() };
  if (!isRecord(servers)) return { ok: false, why: `mcpServers in ${shownPath} is not an object, so Harbor will not change it` };
  return { ok: true, keys: new Set(Object.keys(servers)) };
}

// ─── Reading ───────────────────────────────────────────────────────────

/** What a server is, for matching it across agents: its identity, else its name. */
function matchId(found: McpServerFound): string {
  return found.identity !== null && found.identity !== UNREADABLE_URL ? `is:${found.identity}` : `key:${found.key}`;
}

function isSyncAgent(value: string): value is SyncAgent {
  return (SYNC_AGENTS as readonly string[]).includes(value);
}

/**
 * Every MCP server set for every project (user scope) in the agents Harbor can write to, which
 * agents have each, and what "Add to the others" would write into each one that lacks it.
 *
 * Reads only. A file that cannot be read is listed in `unreadable`, never thrown.
 */
export async function readMcpSync(options: McpSyncOptions): Promise<McpSyncView> {
  const files = agentFiles(options);
  const inventory = await readAgentInventory({
    home: options.home,
    repoPath: null,
    ...(options.codexDir === undefined ? {} : { codexDir: options.codexDir }),
    ...(options.copilotDir === undefined ? {} : { copilotDir: options.copilotDir }),
    ...(options.vscodeUserDirs === undefined ? {} : { vscodeUserDirs: options.vscodeUserDirs }),
  });
  const found = inventory.servers.filter(
    (server): server is McpServerFound & { agent: SyncAgent } => server.scope === 'user' && isSyncAgent(server.agent)
  );

  const present = await Promise.all(
    SYNC_AGENTS.map(async (agent) => {
      if (found.some((server) => server.agent === agent)) return true;
      const any = await Promise.all(files.dir[agent].map(exists));
      return any.some(Boolean);
    })
  );
  const agents = SYNC_AGENTS.filter((_, index) => present[index]);

  const texts = new Map<string, string | null>();
  const unreadable = [...inventory.unreadable];
  const targets = new Map<SyncAgent, TargetState>();
  for (const agent of agents) {
    const path = files.target[agent];
    const shown = displayPath(path, options.home, null);
    try {
      const text = await readOrNull(path);
      texts.set(path, text);
      targets.set(agent, targetState(agent, text, shown));
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown error';
      targets.set(agent, { ok: false, why: `Harbor could not read ${shown} (${code})` });
    }
  }

  const groups = new Map<string, Array<McpServerFound & { agent: SyncAgent }>>();
  for (const server of found) groups.set(matchId(server), [...(groups.get(matchId(server)) ?? []), server]);

  const servers: McpServerRow[] = [];
  for (const [id, copies] of groups) {
    const first = copies[0]!;
    const has = SYNC_AGENTS.filter((agent) => copies.some((copy) => copy.agent === agent));
    // The copy to carry: the first one that holds no secret, an enabled one first.
    const ordered = [...copies].sort((a, b) => Number(b.enabled) - Number(a.enabled));
    let spec: PortableSpec | null = null;
    let blocked: string | null = null;
    for (const copy of ordered) {
      const result = await specOf(copy, texts);
      if (result.ok) {
        spec = result.spec;
        break;
      }
      blocked ??= result.why;
    }
    if (spec !== null && !wellFormed(spec)) {
      spec = null;
      blocked = UNKNOWN_START;
    }
    const lacking = agents.filter((agent) => !has.includes(agent));
    const rowTargets: McpTarget[] = [];
    const refused: McpTargetRefused[] = [];
    for (const agent of spec === null ? [] : lacking) {
      const state = targets.get(agent);
      const path = files.target[agent];
      const shownPath = displayPath(path, options.home, null);
      if (state === undefined || !state.ok) {
        refused.push({ agent, why: state?.ok === false ? state.why : `Harbor could not read ${shownPath}` });
        continue;
      }
      if (state.keys.has(first.key)) {
        refused.push({ agent, why: `${SYNC_AGENT_NAMES[agent]} already has a different server named ${first.key}` });
        continue;
      }
      if (agent === 'codex' && spec!.remote === 'sse') {
        refused.push({ agent, why: 'Codex reaches remote servers over HTTP only, and this one uses SSE' });
        continue;
      }
      rowTargets.push({
        agent,
        path,
        shownPath,
        where: agent === 'codex' ? 'at the end' : 'under mcpServers',
        ...(agent === 'codex'
          ? { lines: codexBlock(first.key, spec!), entry: null }
          : { lines: jsonLines(first.key, jsonEntry(agent, spec!)), entry: jsonEntry(agent, spec!) }),
      });
    }
    servers.push({
      id,
      key: first.key,
      identity: first.identity,
      transport: first.transport,
      has,
      targets: rowTargets,
      refused,
      blocked: spec === null ? (blocked ?? UNKNOWN_START) : null,
    });
  }
  servers.sort((a, b) => a.key.localeCompare(b.key));

  const last = await readLastWrite(options);
  return {
    agents,
    servers,
    unreadable,
    lastWrite: last === null ? null : { at: last.at, key: last.key, agents: last.files.map((file) => file.agent) },
  };
}

// ─── Writing ───────────────────────────────────────────────────────────

/** One file a write changed, as the record keeps it for Undo. */
interface WrittenFile {
  readonly agent: SyncAgent;
  readonly path: string;
  readonly backup: string | null;
  /** The sha256 of the text Harbor wrote, to tell whether the file changed since. */
  readonly sha: string;
  /** JSON files: the entry added under `mcpServers`. */
  readonly entry: Record<string, unknown> | null;
  /** Codex: the exact text appended. */
  readonly appended: string | null;
}

interface LastWrite {
  readonly at: string;
  readonly key: string;
  readonly files: readonly WrittenFile[];
}

async function readLastWrite(options: McpSyncOptions): Promise<LastWrite | null> {
  const text = await readOrNull(lastWriteFile(options)).catch(() => null);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || typeof parsed.at !== 'string' || typeof parsed.key !== 'string' || !Array.isArray(parsed.files)) {
      return null;
    }
    const files = parsed.files.filter(
      (file): file is WrittenFile =>
        isRecord(file) &&
        typeof file.path === 'string' &&
        typeof file.sha === 'string' &&
        typeof file.agent === 'string' &&
        isSyncAgent(file.agent) &&
        (file.backup === null || typeof file.backup === 'string')
    );
    return files.length === 0 ? null : { at: parsed.at, key: parsed.key, files };
  } catch {
    return null;
  }
}

/** `2026-12-15T10-42-07-123Z`: sortable, and safe in a file name on every OS. */
function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** The real file a path names, so a symlinked dotfile is written through, not replaced. */
async function realTarget(path: string): Promise<string> {
  try {
    return await fsp.realpath(path);
  } catch {
    return path;
  }
}

async function modeOf(path: string): Promise<number | null> {
  try {
    return (await fsp.stat(path)).mode & 0o777;
  } catch {
    return null;
  }
}

/** Write `text` to a temp file beside `path`, then rename it over `path`. */
async function writeAtomic(path: string, text: string, mode: number): Promise<void> {
  await fsp.mkdir(dirname(path), { recursive: true });
  const temp = `${path}.harbor-tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await fsp.writeFile(temp, text, { encoding: 'utf8', mode, flag: 'wx' });
    await fsp.chmod(temp, mode);
    await fsp.rename(temp, path);
  } catch (error: unknown) {
    await fsp.rm(temp, { force: true });
    throw error;
  }
}

/** Keep `text` (the file as it is) next to it, owner-only, under a name no other copy has. */
async function keepBackup(path: string, text: string, now: Date): Promise<string> {
  const base = `${path}.harbor-backup-${stamp(now)}`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    try {
      await fsp.writeFile(candidate, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return candidate;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error;
    }
  }
  throw new McpSyncError(`Harbor could not find a free name for a backup of ${path}, so it changed nothing.`);
}

/** The indent a JSON file already uses, so it reads the same after the write. */
function indentOf(text: string): string | number {
  const match = /^[\t ]*[{[][\t ]*\r?\n([\t ]+)\S/.exec(text);
  return match ? match[1]! : 2;
}

/** `text` with `entry` added under `mcpServers[key]`, everything else kept. */
export function addJsonServer(text: string | null, key: string, entry: Record<string, unknown>, shownPath: string): string {
  if (text === null || text.trim() === '') return `${JSON.stringify({ mcpServers: { [key]: entry } }, null, 2)}\n`;
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new McpSyncError(`${shownPath} is not plain JSON (it may have comments), so Harbor did not change it. Add the server by hand.`);
  }
  if (!isRecord(root)) throw new McpSyncError(`${shownPath} does not hold a JSON object, so Harbor did not change it.`);
  const servers = root.mcpServers ?? {};
  if (!isRecord(servers)) throw new McpSyncError(`mcpServers in ${shownPath} is not an object, so Harbor did not change it.`);
  if (key in servers) throw new McpSyncError(`${shownPath} already has a server named ${key}, so Harbor did not change it.`);
  root.mcpServers = { ...servers, [key]: entry };
  const ending = text.endsWith('\n') ? '\n' : '';
  return `${JSON.stringify(root, null, indentOf(text))}${ending}`;
}

/** `text` with one table appended at the end; nothing before it changes. */
export function appendCodexServer(text: string | null, block: readonly string[]): { text: string; appended: string } {
  const before = text ?? '';
  const appended = `${before === '' ? '' : before.endsWith('\n') ? '\n' : '\n\n'}${block.join('\n')}\n`;
  return { text: `${before}${appended}`, appended };
}

/** One file's new text, from the text it holds now. */
function nextText(
  target: McpTarget,
  key: string,
  current: string | null
): { text: string; entry: Record<string, unknown> | null; appended: string | null } {
  if (target.agent === 'codex') {
    if (current !== null && codexEntries(current).some((entry) => entry.key === key)) {
      throw new McpSyncError(`${target.shownPath} already has a server named ${key}, so Harbor did not change it.`);
    }
    const { text, appended } = appendCodexServer(current, target.lines);
    return { text, entry: null, appended };
  }
  const entry = target.entry ?? {};
  return { text: addJsonServer(current, key, entry, target.shownPath), entry, appended: null };
}

/** Put one written file back as it was: its backup, or nothing when Harbor made it. */
async function putBack(file: WrittenFile): Promise<void> {
  if (file.backup === null) {
    await fsp.rm(file.path, { force: true });
    return;
  }
  const text = await fsp.readFile(file.backup, 'utf8');
  await writeAtomic(file.path, text, (await modeOf(file.path)) ?? 0o600);
}

/**
 * Write `row`'s server into every agent in `targets`, each in its own format. `targets` is what
 * the person was shown and said yes to. Before each file: a backup beside it, then an atomic
 * write. One failure puts back the files already written, so a write is all or nothing.
 * The write is recorded for `undoLastMcpWrite`, replacing the last record.
 */
export async function addMcpServer(options: McpSyncOptions, row: McpServerRow): Promise<McpWritten[]> {
  if (row.blocked !== null) throw new McpSyncError(`${row.key}: ${row.blocked}.`);
  if (row.targets.length === 0) throw new McpSyncError(`Every agent Harbor can write to already has ${row.key}.`);
  const now = (options.now ?? ((): Date => new Date()))();
  const written: WrittenFile[] = [];
  for (const target of row.targets) {
    try {
      written.push(await writeOne(target, row.key, now));
    } catch (error: unknown) {
      const undone = await Promise.allSettled(written.map(putBack));
      const failedBack = written.filter((_, index) => undone[index]!.status === 'rejected').map((file) => file.path);
      const cause = error instanceof McpSyncError ? error.message : `Harbor could not write ${target.shownPath}: ${(error as Error).message}.`;
      const after =
        written.length === 0
          ? 'Nothing was changed.'
          : failedBack.length === 0
            ? 'Harbor put back the files it had already changed, so nothing was changed.'
            : `Harbor could not put back ${failedBack.join(', ')}; its backup is beside it.`;
      throw new McpSyncError(`${cause} ${after}`);
    }
  }
  const record: LastWrite = { at: now.toISOString(), key: row.key, files: written };
  await fsp.mkdir(options.stateDir, { recursive: true });
  await writeAtomic(lastWriteFile(options), `${JSON.stringify(record, null, 2)}\n`, 0o600);
  return written.map((file) => ({ agent: file.agent, path: file.path, backup: file.backup }));
}

/**
 * One file: read, back up, write beside, check nobody wrote it meanwhile, rename. An agent that
 * rewrote the file while Harbor worked (Claude Code saves `~/.claude.json` often) gets a retry
 * from its new text, so its change is never lost.
 */
async function writeOne(target: McpTarget, key: string, now: Date): Promise<WrittenFile> {
  const path = await realTarget(target.path);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await readOrNull(path);
    const next = nextText(target, key, current);
    const backup = current === null ? null : await keepBackup(path, current, now);
    const mode = (await modeOf(path)) ?? 0o600;
    await fsp.mkdir(dirname(path), { recursive: true });
    const temp = `${path}.harbor-tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await fsp.writeFile(temp, next.text, { encoding: 'utf8', mode, flag: 'wx' });
      await fsp.chmod(temp, mode);
      if ((await readOrNull(path)) !== current) {
        await fsp.rm(temp, { force: true });
        if (backup !== null) await fsp.rm(backup, { force: true });
        continue;
      }
      await fsp.rename(temp, path);
    } catch (error: unknown) {
      await fsp.rm(temp, { force: true });
      if (backup !== null) await fsp.rm(backup, { force: true });
      throw error;
    }
    return { agent: target.agent, path, backup, sha: sha(next.text), entry: next.entry, appended: next.appended };
  }
  throw new McpSyncError(`${target.shownPath} kept changing while Harbor wrote it. Close ${SYNC_AGENT_NAMES[target.agent]} and try again.`);
}

// ─── Undo ──────────────────────────────────────────────────────────────

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** What Undo does to one file. */
type UndoStep =
  | { readonly kind: 'restore'; readonly file: WrittenFile }
  | { readonly kind: 'rewrite'; readonly file: WrittenFile; readonly current: string; readonly text: string }
  | { readonly kind: 'gone'; readonly file: WrittenFile };

/** One line per file, for the question before Undo. */
export interface UndoPreview {
  readonly key: string;
  readonly lines: readonly string[];
}

async function undoSteps(options: McpSyncOptions, last: LastWrite): Promise<UndoStep[]> {
  const steps: UndoStep[] = [];
  for (const file of last.files) {
    const shown = displayPath(file.path, options.home, null);
    const current = await readOrNull(file.path);
    if (current === null) {
      if (file.backup === null) {
        steps.push({ kind: 'gone', file });
        continue;
      }
      throw new McpSyncError(
        `${shown} is gone since Harbor added ${last.key}, so nothing was undone. Its copy from before is ${file.backup}.`
      );
    }
    if (sha(current) === file.sha) {
      steps.push({ kind: 'restore', file });
      continue;
    }
    // Changed since: take out only what Harbor added, when it is still exactly as written.
    const stuck = new McpSyncError(
      `${shown} changed since Harbor added ${last.key}, and the entry is no longer as Harbor wrote it, so nothing was undone. ` +
        (file.backup === null ? 'Take the server out by hand.' : `Its copy from before is ${file.backup}.`)
    );
    if (file.appended !== null) {
      const at = current.lastIndexOf(file.appended);
      if (at < 0) throw stuck;
      steps.push({ kind: 'rewrite', file, current, text: current.slice(0, at) + current.slice(at + file.appended.length) });
      continue;
    }
    let root: unknown;
    try {
      root = JSON.parse(current);
    } catch {
      throw stuck;
    }
    const servers = isRecord(root) ? root.mcpServers : undefined;
    if (!isRecord(root) || !isRecord(servers) || !sameJson(servers[last.key], file.entry)) throw stuck;
    const rest = Object.fromEntries(Object.entries(servers).filter(([name]) => name !== last.key));
    root.mcpServers = rest;
    const ending = current.endsWith('\n') ? '\n' : '';
    steps.push({ kind: 'rewrite', file, current, text: `${JSON.stringify(root, null, indentOf(current))}${ending}` });
  }
  return steps;
}

/** What Undo would do, for the question; null when there is nothing to undo. */
export async function previewUndo(options: McpSyncOptions): Promise<UndoPreview | null> {
  const last = await readLastWrite(options);
  if (last === null) return null;
  return {
    key: last.key,
    lines: last.files.map((file) => `Take ${last.key} out of ${displayPath(file.path, options.home, null)}.`),
  };
}

/**
 * Take back the last "Add to the others". A file untouched since is put back from its backup
 * (or removed, when Harbor created it). A file an agent changed since keeps that change: only
 * the entry Harbor added comes out, and only when it is still exactly as written. Nothing is
 * changed unless every file can be.
 */
export async function undoLastMcpWrite(options: McpSyncOptions): Promise<McpWritten[]> {
  const last = await readLastWrite(options);
  if (last === null) throw new McpSyncError('There is nothing to undo: Harbor has no record of adding a server.');
  const steps = await undoSteps(options, last);
  const now = (options.now ?? ((): Date => new Date()))();
  for (const step of steps) {
    if (step.kind === 'restore') await putBack(step.file);
    if (step.kind === 'rewrite') {
      await keepBackup(step.file.path, step.current, now);
      await writeAtomic(step.file.path, step.text, (await modeOf(step.file.path)) ?? 0o600);
    }
  }
  await fsp.rm(lastWriteFile(options), { force: true });
  return last.files.map((file) => ({ agent: file.agent, path: file.path, backup: file.backup }));
}
