/**
 * One MCP setup for every agent: the MCP servers each agent has, "Add to the
 * others" and Undo, as the desktop app's bridge answers them
 * (`desktop/src/mcp-sync-bridge.ts`, over `cli/src/mcp-sync.ts`). The files
 * are on this computer, so a plain browser has no bridge and no list.
 */
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";

// The `harbor` bridge's type on `window`.
import "./bridge";

/** The agents Harbor can add a server to. */
export type SyncAgent = "claude" | "codex" | "cursor" | "copilot";

/** One agent the server can be written to, and the exact lines it gets. */
export interface McpTarget {
  agent: SyncAgent;
  path: string;
  shownPath: string;
  where: string;
  lines: string[];
}

/** One agent that lacks the server and why Harbor cannot add it. */
export interface McpTargetRefused {
  agent: SyncAgent;
  why: string;
}

/** One MCP server across every agent (desktop `McpServerRow`). */
export interface McpServerRow {
  id: string;
  key: string;
  identity: string | null;
  transport: "remote" | "local" | "unknown";
  has: SyncAgent[];
  targets: McpTarget[];
  refused: McpTargetRefused[];
  /** Why it is never copied ("Has a secret, add it by hand"), or null. */
  blocked: string | null;
}

export interface McpSyncView {
  agents: SyncAgent[];
  servers: McpServerRow[];
  unreadable: { path: string; cause: string }[];
  lastWrite: { at: string; key: string; agents: SyncAgent[] } | null;
}

export interface McpWritten {
  agent: SyncAgent;
  path: string;
  backup: string | null;
}

export type McpServersReply =
  | { ok: true; view: McpSyncView }
  | { ok: false; error: string };

export type McpWriteReply =
  | { ok: true; written: McpWritten[] }
  | { ok: false; cancelled: true; error: string }
  | { ok: false; error: string };

/** The bridge calls; absent in a plain browser and on a desktop app from before them. */
export interface McpSyncBridge {
  mcpServers?(): Promise<McpServersReply>;
  addMcpServer?(id: string): Promise<McpWriteReply>;
  undoMcpWrite?(): Promise<McpWriteReply>;
}

/** The bridge, when this app can read and write agents' MCP servers. */
export function mcpSyncBridge(): Required<McpSyncBridge> | null {
  // Read at call time, so a test can install or remove it.
  const bridge = typeof window === "undefined" ? undefined : window.harbor;
  const read = bridge?.mcpServers;
  const add = bridge?.addMcpServer;
  const undo = bridge?.undoMcpWrite;
  if (!bridge || !read || !add || !undo) return null;
  return {
    mcpServers: () => read.call(bridge),
    addMcpServer: (id) => add.call(bridge, id),
    undoMcpWrite: () => undo.call(bridge),
  };
}

const MCP_KEY = ["km", "mcp-servers"] as const;

/** Each agent's MCP servers; an error says why in plain words. Off with no bridge. */
export function useMcpServers(): UseQueryResult<McpSyncView> {
  return useQuery({
    queryKey: MCP_KEY,
    enabled: mcpSyncBridge() !== null,
    queryFn: async () => {
      const bridge = mcpSyncBridge();
      if (!bridge)
        throw new Error("Reading MCP servers needs the Harbor desktop app.");
      const reply = await bridge.mcpServers();
      if (!reply.ok) throw new Error(reply.error);
      return reply.view;
    },
  });
}

function useMcpWrite<T>(
  call: (bridge: Required<McpSyncBridge>, input: T) => Promise<McpWriteReply>,
): UseMutationResult<McpWriteReply, Error, T> {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: T) => {
      const bridge = mcpSyncBridge();
      if (!bridge)
        throw new Error("Changing agent files needs the Harbor desktop app.");
      return call(bridge, input);
    },
    onSettled: () => void client.invalidateQueries({ queryKey: MCP_KEY }),
  });
}

/** "Add to the others" for one server; the app asks with the exact lines first. */
export function useAddMcpServer(): UseMutationResult<
  McpWriteReply,
  Error,
  string
> {
  return useMcpWrite((bridge, id: string) => bridge.addMcpServer(id));
}

/** Undo the last "Add to the others"; the app asks first. */
export function useUndoMcpWrite(): UseMutationResult<
  McpWriteReply,
  Error,
  void
> {
  return useMcpWrite((bridge) => bridge.undoMcpWrite());
}
