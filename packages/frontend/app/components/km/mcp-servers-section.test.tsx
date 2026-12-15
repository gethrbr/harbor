// The Agents page's MCP servers: each row says which agents have the server,
// "Add to the others" goes through the desktop app (which asks first), a
// server with a secret is never offered, and Undo takes the last add back.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { McpServersSection, serverLine } from "./mcp-servers-section";
import type {
  McpServerRow,
  McpServersReply,
  McpSyncView,
  McpWriteReply,
} from "./mcp-sync";

const hoisted = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: hoisted.toastSuccess } }));
vi.mock("@/lib/api/error-toast", () => ({ toastError: hoisted.toastError }));

const playwright: McpServerRow = {
  id: "is:npx @playwright/mcp",
  key: "playwright",
  identity: "npx @playwright/mcp",
  transport: "local",
  has: ["claude"],
  targets: [
    {
      agent: "codex",
      path: "/h/.codex/config.toml",
      shownPath: "~/.codex/config.toml",
      where: "at the end",
      lines: ["[mcp_servers.playwright]", 'command = "npx"'],
    },
  ],
  refused: [
    {
      agent: "cursor",
      why: "~/.cursor/mcp.json has comments, which Harbor would lose, so add it by hand",
    },
  ],
  blocked: null,
};

const github: McpServerRow = {
  id: "is:npx @modelcontextprotocol/server-github",
  key: "github",
  identity: "npx @modelcontextprotocol/server-github",
  transport: "local",
  has: ["claude", "codex"],
  targets: [],
  refused: [],
  blocked: "Has a secret, add it by hand",
};

function view(extra: Partial<McpSyncView> = {}): McpSyncView {
  return {
    agents: ["claude", "codex", "cursor"],
    servers: [github, playwright],
    unreadable: [],
    lastWrite: null,
    ...extra,
  };
}

interface FakeBridge {
  mcpServers: ReturnType<typeof vi.fn<() => Promise<McpServersReply>>>;
  addMcpServer: ReturnType<
    typeof vi.fn<(id: string) => Promise<McpWriteReply>>
  >;
  undoMcpWrite: ReturnType<typeof vi.fn<() => Promise<McpWriteReply>>>;
}

function install(first: McpSyncView): FakeBridge {
  const bridge: FakeBridge = {
    mcpServers: vi.fn(async () => ({ ok: true as const, view: first })),
    addMcpServer: vi.fn(async () => ({ ok: true as const, written: [] })),
    undoMcpWrite: vi.fn(async () => ({ ok: true as const, written: [] })),
  };
  (window as unknown as { harbor: FakeBridge }).harbor = bridge;
  return bridge;
}

function show(): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <McpServersSection />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  hoisted.toastSuccess.mockReset();
  hoisted.toastError.mockReset();
});

afterEach(() => {
  delete (window as unknown as { harbor?: unknown }).harbor;
});

describe("McpServersSection", () => {
  it("says the desktop app is needed in a plain browser", () => {
    show();
    expect(
      screen.getByText(
        /Seeing and adding MCP servers needs the Harbor desktop app/,
      ),
    ).toBeInTheDocument();
  });

  it("lists each server, who lacks it, and never offers one with a secret", async () => {
    install(view());
    show();

    expect(await screen.findByText("playwright")).toBeInTheDocument();
    expect(
      screen.getByText("Codex and Cursor don't have it"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Cursor: ~/.cursor/mcp.json has comments, which Harbor would lose, so add it by hand.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Has a secret, add it by hand"),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Add / })).toHaveLength(1);
  });

  it("adds through the app, then reads the list again", async () => {
    const bridge = install(view());
    show();

    fireEvent.click(
      await screen.findByRole("button", { name: "Add playwright to Codex" }),
    );

    await waitFor(() =>
      expect(bridge.addMcpServer).toHaveBeenCalledWith(
        "is:npx @playwright/mcp",
      ),
    );
    await waitFor(() =>
      expect(hoisted.toastSuccess).toHaveBeenCalledWith(
        "Added playwright to Codex",
      ),
    );
    await waitFor(() => expect(bridge.mcpServers).toHaveBeenCalledTimes(2));
  });

  it("stays quiet on Cancel and says what went wrong on a refusal", async () => {
    const bridge = install(view());
    bridge.addMcpServer.mockResolvedValueOnce({
      ok: false,
      cancelled: true,
      error: "Nothing was added: you chose Cancel.",
    });
    show();
    const button = await screen.findByRole("button", {
      name: "Add playwright to Codex",
    });
    fireEvent.click(button);
    await waitFor(() => expect(bridge.addMcpServer).toHaveBeenCalledTimes(1));
    expect(hoisted.toastError).not.toHaveBeenCalled();

    bridge.addMcpServer.mockResolvedValueOnce({
      ok: false,
      error: "~/.codex/config.toml is not readable.",
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Add playwright to Codex" }),
    );
    await waitFor(() =>
      expect(hoisted.toastError).toHaveBeenCalledWith(
        "Couldn't add playwright",
        "~/.codex/config.toml is not readable.",
      ),
    );
  });

  it("offers Undo for the last add", async () => {
    const bridge = install(
      view({
        lastWrite: {
          at: "2026-12-15T10:42:07.000Z",
          key: "fetch",
          agents: ["codex", "cursor"],
        },
      }),
    );
    show();

    expect(
      await screen.findByText("Last added fetch to Codex and Cursor."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(bridge.undoMcpWrite).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(hoisted.toastSuccess).toHaveBeenCalledWith(
        "Took the last add back",
      ),
    );
  });
});

describe("serverLine", () => {
  it("names who lacks it, or says every agent has it", () => {
    expect(serverLine({ ...playwright, refused: [] })).toBe(
      "Codex doesn't have it",
    );
    expect(serverLine({ ...playwright, targets: [], refused: [] })).toBe(
      "Every agent has it",
    );
  });
});
