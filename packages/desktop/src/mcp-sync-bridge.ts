/**
 * The app's side of "One MCP setup for every agent": the MCP servers each agent has, "Add to
 * the others", and Undo. The CLI's own code does the reading and writing
 * (`cli/src/mcp-sync.ts`); this file checks what the page sent, asks the person with the exact
 * lines before any write, and turns every failure into a plain reply.
 */
import { homedir } from 'node:os';

import { harborDir } from '../../cli/src/paths.js';
import {
  addMcpServer,
  McpSyncError,
  previewUndo,
  readMcpSync,
  SYNC_AGENT_NAMES,
  undoLastMcpWrite,
  type McpSyncOptions,
  type McpSyncView,
  type McpWritten,
} from '../../cli/src/mcp-sync.js';

export type { McpServerRow, McpSyncView, McpTarget, McpTargetRefused, McpWritten, SyncAgent } from '../../cli/src/mcp-sync.js';

export type McpServersReply = { ok: true; view: McpSyncView } | { ok: false; error: string };

export type McpWriteReply =
  | { ok: true; written: McpWritten[] }
  | { ok: false; cancelled: true; error: string }
  | { ok: false; error: string };

/** One question for the person: a title, and the exact lines to show under it. */
export interface McpQuestion {
  readonly message: string;
  readonly detail: string;
  readonly yes: string;
}

export interface McpSyncDeps {
  /** The paths to read and write, worked out at call time (never at import). */
  options: () => McpSyncOptions;
  /** Asks the person; true for yes. */
  confirm: (question: McpQuestion) => Promise<boolean>;
}

/** This machine's paths, read at call time: the person's home, and Harbor's own folder for the Undo record. */
export function machineMcpOptions(): McpSyncOptions {
  return { home: homedir(), stateDir: harborDir() };
}

function failure(err: unknown, doing: string): { ok: false; error: string } {
  if (err instanceof McpSyncError) return { ok: false, error: err.message };
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, error: `Harbor could not ${doing}: ${message}. Try again, or restart Harbor.` };
}

/** Every MCP server every agent has at user scope, and what each missing agent would get. */
export async function mcpServersFor(deps: McpSyncDeps): Promise<McpServersReply> {
  try {
    return { ok: true, view: await readMcpSync(deps.options()) };
  } catch (err) {
    return failure(err, 'read your agents’ MCP servers');
  }
}

/**
 * "Add to the others" for one server (`id` from the list). The plan is made again here, from
 * the files as they are now, and that plan's exact lines are what the person says yes to.
 */
export async function addMcpServerFor(rawId: unknown, deps: McpSyncDeps): Promise<McpWriteReply> {
  if (typeof rawId !== 'string' || rawId === '' || rawId.length > 2000) {
    return { ok: false, error: 'Harbor could not read which server to add, so it changed nothing.' };
  }
  try {
    const options = deps.options();
    const view = await readMcpSync(options);
    const row = view.servers.find((server) => server.id === rawId);
    if (row === undefined) {
      return { ok: false, error: 'That server is no longer in any agent’s config, so Harbor changed nothing. Reload the page.' };
    }
    if (row.blocked !== null) return { ok: false, error: `${row.key}: ${row.blocked}.` };
    if (row.targets.length === 0) {
      return { ok: false, error: `Every agent Harbor can write to already has ${row.key}, so it changed nothing. Reload the page.` };
    }
    const names = row.targets.map((target) => SYNC_AGENT_NAMES[target.agent]);
    const detail = row.targets
      .map((target) => `${target.shownPath}, ${target.where}:\n${target.lines.map((line) => `  ${line}`).join('\n')}`)
      .join('\n\n');
    const yes = await deps.confirm({
      message: `Add ${row.key} to ${names.join(', ')}?`,
      detail: `${detail}\n\nEach file is copied next to itself first, so you can undo this.`,
      yes: 'Add',
    });
    if (!yes) return { ok: false, cancelled: true, error: 'Nothing was added: you chose Cancel.' };
    return { ok: true, written: await addMcpServer(options, row) };
  } catch (err) {
    return failure(err, 'add the server');
  }
}

/** Undo the last "Add to the others", after asking. */
export async function undoMcpWriteFor(deps: McpSyncDeps): Promise<McpWriteReply> {
  try {
    const options = deps.options();
    const preview = await previewUndo(options);
    if (preview === null) return { ok: false, error: 'There is nothing to undo: Harbor has no record of adding a server.' };
    const yes = await deps.confirm({ message: `Undo adding ${preview.key}?`, detail: preview.lines.join('\n'), yes: 'Undo' });
    if (!yes) return { ok: false, cancelled: true, error: 'Nothing was undone: you chose Cancel.' };
    return { ok: true, written: await undoLastMcpWrite(options) };
  } catch (err) {
    return failure(err, 'undo the last change');
  }
}
