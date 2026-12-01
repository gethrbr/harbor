// `harbor scan`: the coding agents on this machine and the MCP servers each one
// can reach. No account needed; it works where `harbor init` never ran.
//
// Sends nothing. The only processes it starts are the agents' own `--version`,
// with a 2 second limit. It never prints a secret (see `agent-inventory.ts`).
//
// With an approved-servers list on this machine, each server gets an "Approved"
// cell from the hook's own `approvalOf`, so the scan and the hook agree. It
// exits 0 unless it could not run at all: a broken config file is a line that
// names the file, the cause and what to do.

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';

import {
  UNREADABLE_URL,
  displayPath,
  distinctServers,
  readAgentInventory,
  type DistinctServer,
  type InventoryOptions,
  type UnreadableFile,
} from '../agent-inventory.js';
import { activeRules, approvalOf, approvedListIn, type ApprovedList } from '../guardrail-rules.js';
import { gitRoot, repoOrigin } from '../origin.js';
import { printable } from '../printable.js';
import { detectAgents, whichOnPath, type AgentId, type AgentPresence } from '../providers/detect.js';

/** The order agents are listed in, and the name a person knows each by. */
const AGENTS: readonly { readonly id: AgentId; readonly name: string; readonly binaries: readonly string[] }[] = [
  { id: 'claude', name: 'Claude Code', binaries: ['claude'] },
  { id: 'cursor', name: 'Cursor', binaries: ['cursor-agent', 'cursor'] },
  { id: 'codex', name: 'Codex', binaries: ['codex'] },
  { id: 'copilot', name: 'Copilot', binaries: ['copilot'] },
];

const AGENT_NAME: Record<AgentId, string> = Object.fromEntries(AGENTS.map((agent) => [agent.id, agent.name])) as Record<
  AgentId,
  string
>;

/** How long an agent's `--version` may take before it is reported unknown. */
export const VERSION_TIMEOUT_MS = 2000;

/** Asks one agent its version. Injected in tests, so no test runs a real binary. */
export type VersionProbe = (agent: AgentId, binaries: readonly string[]) => Promise<string | null>;

export interface AgentRow {
  readonly id: AgentId;
  readonly name: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly servers: number;
}

export interface ScanOptions {
  readonly cwd: string;
  readonly home?: string;
  /** Overrides detection (tests). */
  readonly presence?: AgentPresence;
  readonly probeVersion?: VersionProbe;
  /** Passed to the inventory: test overrides for `CODEX_HOME` and friends. */
  readonly inventory?: Pick<InventoryOptions, 'codexDir' | 'copilotDir' | 'vscodeUserDirs'>;
  /** Overrides the approved-servers list read from this machine's rule files (tests). */
  readonly approved?: ApprovedList | null;
}

export interface ScanResult {
  readonly home: string;
  readonly repoPath: string | null;
  readonly agents: readonly AgentRow[];
  readonly servers: readonly DistinctServer[];
  readonly unreadable: readonly UnreadableFile[];
  /** The approved-servers list in force in `cwd`'s repo, or `null` when there is none. */
  readonly approved: ApprovedList | null;
}

/** One server's "Approved" cell. */
export type ScanApproval = 'yes' | 'no' | 'Harbor' | "can't tell";

/** What the approved list says about `server`, as the hook would decide it. */
export function approvalCell(server: DistinctServer, list: ApprovedList): ScanApproval {
  const verdict = approvalOf(list.servers, server.identity);
  if (verdict === 'approved') return 'yes';
  if (verdict === 'harbor') return 'Harbor';
  if (verdict === 'unknown') return "can't tell";
  return 'no';
}

/** The rule files' list for the repo at `cwd`. A file that cannot be read is no list. */
function readApprovedList(cwd: string): ApprovedList | null {
  try {
    return approvedListIn(activeRules(repoOrigin(cwd)));
  } catch {
    return null;
  }
}

/** `2.1.301 (Claude Code)` → `2.1.301`. The first version-shaped token, or `null`. */
export function versionFrom(output: string): string | null {
  const match = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?/.exec(output);
  return match ? match[0] : null;
}

/** Runs `<binary> --version` for the first of the agent's binaries on PATH. */
export const probeVersion: VersionProbe = async (_agent, binaries) => {
  for (const name of binaries) {
    const file = await whichOnPath(name);
    if (file === null) continue;
    const output = await new Promise<string | null>((resolve) => {
      execFile(file, ['--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
        resolve(error ? null : String(stdout));
      });
    });
    return output === null ? null : versionFrom(output);
  }
  return null;
};

export async function runScan(opts: ScanOptions): Promise<ScanResult> {
  const home = opts.home ?? homedir();
  const repoPath = gitRoot(opts.cwd);
  const presence = opts.presence ?? (await detectAgents(home));
  const probe = opts.probeVersion ?? probeVersion;

  const [inventory, versions] = await Promise.all([
    readAgentInventory({ home, repoPath, ...opts.inventory }),
    Promise.all(AGENTS.map(async (agent) => (presence[agent.id] ? probe(agent.id, agent.binaries).catch(() => null) : null))),
  ]);
  const servers = distinctServers(inventory.servers);

  const agents = AGENTS.map(
    (agent, index): AgentRow => ({
      id: agent.id,
      name: agent.name,
      // A config file with servers in it means the agent was here, even if detection missed it.
      installed: presence[agent.id] || servers.some((server) => server.agent === agent.id),
      version: versions[index] ?? null,
      servers: servers.filter((server) => server.agent === agent.id).length,
    })
  );

  const approved = opts.approved !== undefined ? opts.approved : readApprovedList(opts.cwd);
  return { home, repoPath, agents, servers, unreadable: inventory.unreadable, approved };
}

// ─── Rendering ─────────────────────────────────────────────────────────

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What a server is, as one cell: its identity, or what kind of entry it is when that is unknown. */
function whereItRuns(server: DistinctServer): string {
  const where =
    server.identity === UNREADABLE_URL || (server.identity === null && server.transport === 'remote')
      ? 'a URL that could not be read'
      : (server.identity ?? 'not stated');
  return server.enabled ? where : `${where} (turned off)`;
}

/** Every place a server is set, folded: `~/.claude.json, 12 projects`. */
function setIn(server: DistinctServer, home: string, repoPath: string | null): string {
  const files = new Map<string, number>();
  for (const source of server.sources) {
    const label = displayPath(source.sourcePath, home, repoPath);
    files.set(label, (files.get(label) ?? 0) + (source.scope === 'project' ? 1 : 0));
  }
  return [...files.entries()]
    .map(([label, projects]) => (projects > 0 ? `${label}, ${plural(projects, 'project')}` : label))
    .join('; ');
}

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join('   ')}`.trimEnd());
}

export function renderScan(result: ScanResult): string {
  const out: string[] = ['Coding agents on this machine', ''];

  out.push(
    ...table(
      result.agents.map((agent) =>
        agent.installed
          ? [agent.name, agent.version ?? 'version unknown', plural(agent.servers, 'MCP server')]
          : [agent.name, 'not installed', '']
      )
    )
  );

  if (result.servers.length > 0) {
    out.push('', 'MCP servers', '');
    const sorted = [...result.servers].sort(
      (a, b) =>
        AGENTS.findIndex((agent) => agent.id === a.agent) - AGENTS.findIndex((agent) => agent.id === b.agent) ||
        a.key.localeCompare(b.key)
    );
    const list = result.approved;
    out.push(
      ...table([
        ['Agent', 'Server', 'Where it runs', 'Set in', 'Holds a credential', ...(list ? ['Approved'] : [])],
        ...sorted.map((server) => [
          AGENT_NAME[server.agent],
          printable(server.key),
          printable(whereItRuns(server)),
          printable(setIn(server, result.home, result.repoPath)),
          server.holdsCredential ? 'yes' : 'no',
          ...(list ? [approvalCell(server, list)] : []),
        ]),
      ])
    );
  }

  if (result.unreadable.length > 0) out.push('');
  for (const file of result.unreadable) {
    out.push(
      `  Could not read ${printable(displayPath(file.path, result.home, result.repoPath))}: ${file.cause}. Fix the file, or open it in its agent to see the same error. Its servers are not counted.`
    );
  }

  const agentsWithServers = result.agents.filter((agent) => agent.servers > 0).length;
  const withCredential = result.servers.filter((server) => server.holdsCredential).length;
  out.push('');
  out.push(
    result.servers.length === 0
      ? 'No MCP servers found.'
      : `${plural(result.servers.length, 'MCP server')} across ${plural(agentsWithServers, 'agent')}. ${withCredential} ${withCredential === 1 ? 'holds' : 'hold'} a credential in a config file.`
  );
  if (result.approved !== null && result.servers.length > 0) out.push(approvedSummary(result.servers, result.approved));
  out.push('Nothing left this machine.');
  return out.join('\n');
}

/** What the mode does to a call to a server that is not on the list. */
const MODE_EFFECT: Record<ApprovedList['mode'], (them: string) => string> = {
  observe: (them) => `The list is in Observe: calls to ${them} are counted, not stopped.`,
  hold: (them) => `The list is in Hold: a person confirms each call to ${them}.`,
  block: (them) => `The list is in Block: calls to ${them} are stopped.`,
};

/** `2 servers are not on the approved list. The list is in Observe: ...` */
function approvedSummary(servers: readonly DistinctServer[], list: ApprovedList): string {
  const cells = servers.map((server) => approvalCell(server, list));
  const off = cells.filter((cell) => cell === 'no').length;
  const unknown = cells.filter((cell) => cell === "can't tell").length;
  const head =
    off === 0
      ? 'Every server the list can check is approved.'
      : `${plural(off, 'server')} ${off === 1 ? 'is' : 'are'} not on the approved list. ${MODE_EFFECT[list.mode](off === 1 ? 'it' : 'them')}`;
  const tail =
    unknown === 0 ? '' : ` ${plural(unknown, 'server')} could not be named from ${unknown === 1 ? 'its' : 'their'} config, so the list lets ${unknown === 1 ? 'its' : 'their'} calls through.`;
  return `${head}${tail}`;
}

/** `--json`: the same data for a script. Paths are absolute; nothing secret is in it. */
export function scanToJson(result: ScanResult): unknown {
  return {
    repoPath: result.repoPath,
    agents: result.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      installed: agent.installed,
      version: agent.version,
      servers: agent.servers,
    })),
    servers: result.servers.map((server) => ({
      agent: server.agent,
      key: server.key,
      transport: server.transport,
      identity: server.identity,
      holdsCredential: server.holdsCredential,
      enabled: server.enabled,
      ...(result.approved === null ? {} : { approved: approvalCell(server, result.approved) }),
      setIn: server.sources.map((source) => ({
        path: source.sourcePath,
        scope: source.scope,
        ...(source.project === null ? {} : { project: source.project }),
      })),
    })),
    unreadable: result.unreadable.map((file) => ({ path: file.path, cause: file.cause })),
    ...(result.approved === null
      ? {}
      : { approvedList: { mode: result.approved.mode, servers: result.approved.servers.length } }),
  };
}
