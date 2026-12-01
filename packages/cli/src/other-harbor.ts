// Harbor tool calls that went to some other Harbor.
//
// The failure this exists for. An agent can hold two MCP servers that both
// offer `harbor_record_learning`: the one `harbor init` registered, and another one,
// such as a claude.ai account connector added for another Harbor. The agent picks
// either, the call succeeds, and the learning lands in a graph this machine's recall
// never reads. Every surface stays green, because each server is healthy on its own.
//
// Read off the agents' own transcripts, not their configs. A claude.ai
// connector lives in the person's account and leaves no URL on this machine, so a
// config read cannot say where it points. The calls themselves are the evidence, and
// they also tell a live problem from a connector that is listed but never used.

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isLocalEndpoint, type Endpoints } from './endpoints.js';
import { resolveClaudePaths } from './providers/claude.js';
import { relativeTime, type Check } from './render.js';
import { readHistory, transcriptRoots, type PastCall } from './transcripts.js';

/** One MCP server entry as a Claude config file holds it. */
export interface McpEntry {
  readonly url: string | null;
  readonly stdio: boolean;
}

/**
 * Claude Code's three MCP scopes for one folder, by name. Precedence when two
 * scopes name the same server: local, then project, then user.
 */
export interface ClaudeMcpScopes {
  /** `~/.claude.json` → `projects[<root>].mcpServers` (`claude mcp add -s local`). */
  readonly local: Readonly<Record<string, McpEntry>>;
  /** `<root>/.mcp.json`. */
  readonly project: Readonly<Record<string, McpEntry>>;
  /** `~/.claude.json` → `mcpServers`. */
  readonly user: Readonly<Record<string, McpEntry>>;
}

/** Where each scope is read from, in words a person can open. */
export const SCOPE_SOURCE: Readonly<Record<keyof ClaudeMcpScopes, string>> = {
  local: '~/.claude.json (this folder)',
  project: '.mcp.json (project)',
  user: '~/.claude.json (user)',
};

function entriesOf(servers: unknown): Record<string, McpEntry> {
  if (!servers || typeof servers !== 'object') return {};
  const out: Record<string, McpEntry> = {};
  for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    out[name] = {
      url: typeof entry['url'] === 'string' ? entry['url'] : null,
      stdio: typeof entry['command'] === 'string',
    };
  }
  return out;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    // Absent or malformed: both mean "no entries from this file". A parse failure
    // is the person's own config and is reported by the agent that reads it.
    return null;
  }
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Every MCP server Claude Code would load in `cwd` (inside `projectRoot`), per scope.
 *
 * The local scope is keyed by a folder path, and a folder has more than one
 * spelling (`/var/...` and `/private/var/...` on macOS, the repo root or the
 * folder Claude was opened in). Every spelling is tried, the root first.
 */
export async function readClaudeMcpScopes(home: string, projectRoot: string, cwd: string = projectRoot): Promise<ClaudeMcpScopes> {
  const [userFile, projectFile] = await Promise.all([
    readJson(resolveClaudePaths(home).mcpConfigPath),
    readJson(join(projectRoot, '.mcp.json')),
  ]);
  const root = (userFile ?? {}) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
  const keys = [projectRoot, realOrSame(projectRoot), cwd, realOrSame(cwd)];
  const folder = keys.map((key) => root.projects?.[key]).find((entry) => entry?.mcpServers !== undefined);
  return {
    local: entriesOf(folder?.mcpServers),
    project: entriesOf((projectFile as { mcpServers?: unknown } | null)?.mcpServers),
    user: entriesOf(root.mcpServers),
  };
}

/** Harbor's tools that write to the graph. Every other `harbor_*` tool only reads. */
const WRITE_TOOLS = new Set([
  'harbor_record_learning',
  'harbor_save_how_to',
  'harbor_revoke_learning',
  'harbor_handoff',
]);

/** `mcp__claude_ai_harbor__harbor_record_learning` → server and tool, or null. */
export function splitHarborTool(name: string): { server: string; tool: string } | null {
  const match = /^mcp__(.+)__(harbor_[a-z_]+)$/.exec(name);
  return match ? { server: match[1]!, tool: match[2]! } : null;
}

/** Claude Code names a claude.ai account connector `claude.ai <name>`, and its tools `mcp__claude_ai_<name>__*`. */
const ACCOUNT_CONNECTOR = /^claude_ai_/;

/**
 * Where `server` sends Harbor calls, when that is provably not this Harbor; else null.
 *
 * Only provable cases count. A server name this machine cannot place (a plugin
 * install names its server `plugin_harbor_harbor`, Codex and Cursor have their own
 * configs) is not reported, because a warn on a healthy install teaches people to
 * skip the warns.
 */
export function elsewhere(server: string, scopes: ClaudeMcpScopes, endpoints: Endpoints): string | null {
  if (ACCOUNT_CONNECTOR.test(server)) {
    // An account connector runs from the vendor's cloud, so it cannot reach a
    // Harbor on this machine. Against a hosted Harbor it may well be the same one.
    return isLocalEndpoint(endpoints) ? `your claude.ai account's "${server.replace(ACCOUNT_CONNECTOR, '')}" connector` : null;
  }
  for (const scope of ['local', 'project', 'user'] as const) {
    const entry = scopes[scope][server];
    if (!entry) continue;
    if (entry.url !== null && entry.url !== endpoints.mcpUrl) {
      return `"${server}" (${entry.url}, from ${SCOPE_SOURCE[scope]})`;
    }
    return null;
  }
  return null;
}

interface ServerUse {
  writes: number;
  reads: number;
  lastAt: number | null;
}

/** The Harbor tool calls in `calls`, per server name. */
export function harborUseByServer(calls: Iterable<PastCall>): Map<string, ServerUse> {
  const byServer = new Map<string, ServerUse>();
  for (const call of calls) {
    if (call.kind !== 'mcp') continue;
    const split = splitHarborTool(call.tool);
    if (split === null) continue;
    const use = byServer.get(split.server) ?? { writes: 0, reads: 0, lastAt: null };
    if (WRITE_TOOLS.has(split.tool)) use.writes += 1;
    else use.reads += 1;
    if (call.at !== undefined && (use.lastAt === null || call.at > use.lastAt)) use.lastAt = call.at;
    byServer.set(split.server, use);
  }
  return byServer;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The `Other Harbor` line from already-read calls, or null when there were no Harbor calls. */
export function otherHarborCheck(
  byServer: ReadonlyMap<string, ServerUse>,
  scopes: ClaudeMcpScopes,
  endpoints: Endpoints,
  windowDays: number,
  now: Date = new Date()
): Check | null {
  if (byServer.size === 0) return null;
  const window = `last ${plural(windowDays, 'day', 'days')}`;

  const strays = [...byServer.entries()]
    .map(([server, use]) => ({ server, use, where: elsewhere(server, scopes, endpoints) }))
    .filter((s): s is { server: string; use: ServerUse; where: string } => s.where !== null)
    .sort((a, b) => b.use.writes - a.use.writes || b.use.reads - a.use.reads);

  if (strays.length === 0) {
    const total = [...byServer.values()].reduce((sum, use) => sum + use.writes + use.reads, 0);
    return {
      label: 'Other Harbor',
      state: 'ok',
      detail: `${plural(total, 'Harbor tool call', 'Harbor tool calls')} in the ${window}, none to another Harbor`,
    };
  }

  const parts = strays.map(({ use, where }) => {
    const last = use.lastAt === null ? '' : `, the latest ${relativeTime(new Date(use.lastAt), now)}`;
    return `${plural(use.writes, 'save', 'saves')} and ${plural(use.reads, 'search', 'searches')} went to ${where}${last}`;
  });
  const first = strays[0]!;
  return {
    label: 'Other Harbor',
    state: 'warn',
    detail:
      `in the ${window}, ${parts.join('; ')}. ` +
      `That is not this Harbor (${endpoints.mcpUrl}), so what was saved there never comes back in recall here.`,
    fix: ACCOUNT_CONNECTOR.test(first.server)
      ? 'disconnect Harbor in claude.ai → Settings → Connectors'
      : `remove the "${first.server}" MCP entry, or point it at ${endpoints.mcpUrl}`,
  };
}

/**
 * Reads the agents' transcripts for the window and returns the `Other Harbor` line.
 * `home` decides where transcripts are looked for, so a test never reads real ones.
 */
export async function readOtherHarborCheck(opts: {
  readonly home: string;
  readonly scopes: ClaudeMcpScopes;
  readonly endpoints: Endpoints;
  readonly windowDays: number;
}): Promise<Check | null> {
  const calls: PastCall[] = [];
  await readHistory(
    Date.now() - opts.windowDays * 24 * 60 * 60 * 1000,
    (call) => {
      if (call.kind === 'mcp') calls.push(call);
    },
    transcriptRoots(process.env, opts.home),
    // Every Harbor tool name holds this, and almost no other transcript line does.
    { needle: '__harbor_' }
  );
  return otherHarborCheck(harborUseByServer(calls), opts.scopes, opts.endpoints, opts.windowDays);
}
