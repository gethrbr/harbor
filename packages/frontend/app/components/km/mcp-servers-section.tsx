/**
 * "MCP servers" on the Agents page: each MCP server set for every project in
 * Claude Code, Codex, Cursor or Copilot, which of them have it, and "Add to
 * the others", which writes it into each agent that lacks it, in that agent's
 * own file and format. The desktop app asks with the exact lines first, keeps
 * a copy of each file beside it, and Undo takes the last add back. A server
 * whose entry holds a secret is never copied: its row says so.
 *
 * It sits on Agents, not Knowledge: an MCP server is how an agent is set up,
 * like the rules each agent reads, not a piece of knowledge with a History.
 */
import { toast } from "sonner";

import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/api/error-toast";

import { AgentLogo } from "./agent-logo";
import { namesList } from "./frame-head";
import {
  mcpSyncBridge,
  useAddMcpServer,
  useMcpServers,
  useUndoMcpWrite,
  type McpServerRow,
  type McpWriteReply,
  type SyncAgent,
} from "./mcp-sync";
import { AGENTS } from "./model";

function names(agents: readonly SyncAgent[]): string {
  return namesList(agents.map((agent) => AGENTS[agent].name));
}

/** What one row says under its name. */
export function serverLine(row: McpServerRow): string {
  if (row.blocked !== null) return row.blocked;
  const lacking = [
    ...row.targets.map((target) => target.agent),
    ...row.refused.map((refused) => refused.agent),
  ];
  if (lacking.length === 0) return "Every agent has it";
  return `${names(lacking)} ${lacking.length === 1 ? "doesn't" : "don't"} have it`;
}

/** The toast after a write: what changed, or nothing on Cancel. */
function reportWrite(reply: McpWriteReply, done: string, failed: string): void {
  if (reply.ok) {
    toast.success(done);
    return;
  }
  if ("cancelled" in reply) return;
  toastError(failed, reply.error);
}

function ServerItem({
  row,
  busy,
  onAdd,
}: {
  row: McpServerRow;
  busy: boolean;
  onAdd: (row: McpServerRow) => void;
}): React.ReactElement {
  return (
    <li className="flex items-start gap-4 px-8 py-3">
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2 text-sm">
          <span className="font-medium text-text-primary">{row.key}</span>
          {row.identity !== null && row.identity !== row.key && (
            <span className="truncate text-xs text-text-tertiary">
              {row.identity}
            </span>
          )}
        </p>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-text-secondary">
          <span
            className="flex items-center gap-1"
            aria-label={`In ${names(row.has)}`}
          >
            {row.has.map((agent) => (
              <AgentLogo key={agent} id={agent} size={14} alone />
            ))}
          </span>
          <span>{serverLine(row)}</span>
        </p>
        {row.blocked === null &&
          row.refused.map((refused) => (
            <p key={refused.agent} className="mt-1 text-xs text-text-tertiary">
              {AGENTS[refused.agent].name}: {refused.why}.
            </p>
          ))}
      </div>
      {row.blocked === null && row.targets.length > 0 && (
        <Button
          size="sm"
          className="h-8 flex-none rounded-lg px-3 text-xs font-medium"
          disabled={busy}
          aria-label={`Add ${row.key} to ${names(row.targets.map((target) => target.agent))}`}
          onClick={() => onAdd(row)}
        >
          Add to the others
        </Button>
      )}
    </li>
  );
}

/** The Agents page's MCP servers section. */
export function McpServersSection(): React.ReactElement {
  const servers = useMcpServers();
  const add = useAddMcpServer();
  const undo = useUndoMcpWrite();
  const busy = add.isPending || undo.isPending;

  const head = (
    <>
      <h2 className="mt-8 text-sm font-medium text-text-primary">
        MCP servers
      </h2>
      <p className="mb-3 mt-1 max-w-[72ch] text-xs leading-5 text-text-secondary">
        The MCP servers each agent has for every project. Add one to the agents
        that don&apos;t have it yet.
      </p>
    </>
  );

  if (mcpSyncBridge() === null) {
    return (
      <section aria-label="MCP servers">
        {head}
        <p className="text-xs text-text-tertiary">
          Seeing and adding MCP servers needs the Harbor desktop app. Open it to
          do this.
        </p>
      </section>
    );
  }
  if (servers.error) {
    return (
      <section aria-label="MCP servers">
        {head}
        <LoadError
          what="your agents' MCP servers"
          hint={servers.error.message}
          onRetry={() => void servers.refetch()}
          bare
        />
      </section>
    );
  }
  if (!servers.data) {
    return (
      <section aria-label="MCP servers">
        {head}
        <p className="text-xs text-text-tertiary">
          Reading your agents&apos; MCP servers...
        </p>
      </section>
    );
  }

  const view = servers.data;
  const onAdd = (row: McpServerRow): void => {
    const to = names(row.targets.map((target) => target.agent));
    add.mutate(row.id, {
      onSuccess: (reply) =>
        reportWrite(
          reply,
          `Added ${row.key} to ${to}`,
          `Couldn't add ${row.key}`,
        ),
      onError: (err) => toastError(`Couldn't add ${row.key}`, err.message),
    });
  };
  const onUndo = (): void => {
    undo.mutate(undefined, {
      onSuccess: (reply) =>
        reportWrite(reply, "Took the last add back", "Couldn't undo"),
      onError: (err) => toastError("Couldn't undo", err.message),
    });
  };

  return (
    <section aria-label="MCP servers">
      {head}
      {view.lastWrite && (
        <div className="mb-3 flex items-center gap-3 text-xs text-text-secondary">
          <span>
            Last added {view.lastWrite.key} to {names(view.lastWrite.agents)}.
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 rounded-lg px-2.5 text-xs"
            disabled={busy}
            onClick={onUndo}
          >
            Undo
          </Button>
        </div>
      )}
      {view.servers.length === 0 ? (
        <p className="text-xs text-text-tertiary">
          None of your agents has an MCP server set for every project.
        </p>
      ) : (
        <ul
          aria-label="MCP servers"
          className="-mx-6 divide-y divide-border/70 border-y border-border"
        >
          {view.servers.map((row) => (
            <ServerItem key={row.id} row={row} busy={busy} onAdd={onAdd} />
          ))}
        </ul>
      )}
      {view.unreadable.map((file) => (
        <p key={file.path} className="mt-2 text-xs text-text-tertiary">
          Harbor could not read {file.path}: {file.cause}. Fix the file, then
          reload.
        </p>
      ))}
    </section>
  );
}
