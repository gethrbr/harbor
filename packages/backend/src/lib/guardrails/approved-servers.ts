/**
 * Approved MCP servers: Harbor Guard rule B, one list per workspace of the MCP
 * servers its agents may call, by what each server IS: a remote server's host
 * (`mcp.linear.app`) or a local server's program and package
 * (`npx @modelcontextprotocol/server-postgres`), exactly as `harbor scan`
 * prints them.
 *
 * One guardrail row, not a new table: the list is the matcher
 * `{ id: "mcp-approved-servers", mcpApproved: [...] }`, so it reuses the mode
 * ladder, the sync to every machine and the fire count. A new list starts in
 * Observe (the create path's default), so you see what would be stopped
 * before anything is.
 *
 * The Guardrails page and `harbor guardrails servers` both edit it through
 * `POST /guardrails/approved-servers`, so the checks below are the only ones.
 */

/** The id the workspace's one approved-servers list is filed under. */
export const MCP_APPROVED_ID = 'mcp-approved-servers';

/** The title a new list is filed under; it is what an agent is told when stopped. */
export const APPROVED_LIST_TITLE = 'Only approved MCP servers run';

/** The schema's limits (`mcpApprovedMatcherSchema`). */
export const MAX_SERVERS = 200;
export const MAX_SERVER_LENGTH = 200;

/** How many recent fires the "not on the list" answer reads. */
export const FIRES_READ = 500;

/** Whether a stored matcher is the approved-servers list. */
export function isApprovedList(
  matcher: unknown
): matcher is { id: string; mcpApproved: string[] } {
  return (
    typeof matcher === 'object' &&
    matcher !== null &&
    Array.isArray((matcher as { mcpApproved?: unknown }).mcpApproved)
  );
}

/** Why `value` cannot be added to `list`, or null when it can. */
export function approvedServerError(
  value: string,
  list: readonly string[]
): string | null {
  if (value === '')
    return 'Name the server to allow, as harbor scan prints it.';
  if (value.length > MAX_SERVER_LENGTH) {
    return `That is ${value.length} characters; a server name is at most ${MAX_SERVER_LENGTH}.`;
  }
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return 'Paste one server per line, as harbor scan prints it.';
  }
  // Mirrors `isOpaqueIdentity` in the CLI's `_mcp-identity.mjs`: such a name stands
  // for many commands, so a machine never approves it.
  if (
    /(^|\s)\?(\s|$)/.test(value) ||
    value.includes('…') ||
    value.includes('(unrecognised option') ||
    /^\S+ -c$/.test(value)
  ) {
    return 'That name hides part of the command, so it cannot be approved. Approve the server by its host or package instead.';
  }
  if (list.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
    return 'That server is already on the list.';
  }
  if (list.length >= MAX_SERVERS) {
    return `The list holds at most ${MAX_SERVERS} servers. Remove one first.`;
  }
  return null;
}

/** One fire of the list, as much of it as the "not on the list" answer reads. */
export interface ApprovedListFire {
  readonly program: string;
  readonly mode: string;
  readonly firedAt: Date | string;
}

/** One server the list stopped or counted, from its fires. */
export interface OffListServer {
  readonly name: string;
  /** Fires that stopped a call (Block or Hold at the time). */
  readonly stopped: number;
  /** Fires that only counted a call (Observe at the time). */
  readonly counted: number;
  readonly lastAt: string;
  /** False when the name approves nothing: an older Harbor's tool name, or a name with a part cut out. */
  readonly approvable: boolean;
}

/**
 * The servers this list's fires name, newest first, leaving out any approved since.
 * An older Harbor named the tool (`mcp__notion__search`, `MCP:search`), and a name with a
 * path cut out on the wire ends in `…`; no list approves either, so those rows are shown
 * but offer no Allow.
 */
export function offListServers(
  fires: readonly ApprovedListFire[],
  list: readonly string[]
): OffListServer[] {
  const approved = new Set(list.map((entry) => entry.toLowerCase()));
  const byName = new Map<
    string,
    { stopped: number; counted: number; lastAt: string }
  >();
  for (const fire of fires) {
    if (approved.has(fire.program.toLowerCase())) continue;
    const at =
      typeof fire.firedAt === 'string'
        ? fire.firedAt
        : fire.firedAt.toISOString();
    const seen = byName.get(fire.program) ?? {
      stopped: 0,
      counted: 0,
      lastAt: at,
    };
    if (fire.mode === 'OBSERVE') seen.counted += 1;
    else seen.stopped += 1;
    if (at > seen.lastAt) seen.lastAt = at;
    byName.set(fire.program, seen);
  }
  return [...byName.entries()]
    .map(([name, seen]) => ({
      name,
      ...seen,
      approvable:
        !/^(mcp__|MCP:)/.test(name) && approvedServerError(name, list) === null,
    }))
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}
