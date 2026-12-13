// Agent chats in ⌘K: found by title, repo, branch or agent, opened with Enter,
// and a new chat started from the keyboard. A plain browser cannot read chats,
// so there the palette shows no Chats group and no chat actions at all.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandPalette } from "./command-palette";
import { fakeApi } from "./test-kit";
import type { AgentCatalog, AgentThread, ThreadsBridge } from "./threads/model";

const hoisted = vi.hoisted(() => ({ api: null as unknown }));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));

function thread(
  id: string,
  text: string,
  overrides: Partial<AgentThread> = {},
): AgentThread {
  const made: AgentThread = {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor",
    branch: "master",
    cwd: "/Users/me/harbor",
    at: new Date(Date.now() - 4 * 60_000).toISOString(),
    prompts: [{ text, at: new Date().toISOString() }],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
  // The CLI names a chat (`title`); here, by its first prompt, so these tests stay on the list.
  return { ...made, title: made.title ?? made.prompts[0]?.text };
}

const THREADS: AgentThread[] = [
  thread("t-login", "Fix the login redirect", {
    vendor: "codex",
    repo: "shop-api",
    branch: "feat/auth",
  }),
  thread("t-hebrew", "שלום עולם"),
  ...Array.from({ length: 6 }, (_, index) =>
    thread(`t-old-${index}`, `older chat ${index}`, {
      at: `2026-11-0${index + 1}T09:00:00.000Z`,
    }),
  ),
];

const CATALOG: AgentCatalog = {
  agents: [
    {
      vendor: "claude",
      name: "Claude Code",
      installed: true,
      version: null,
      models: [],
      defaultModel: null,
    },
    {
      vendor: "codex",
      name: "Codex",
      installed: true,
      version: null,
      models: [],
      defaultModel: null,
    },
    {
      vendor: "cursor",
      name: "Cursor",
      installed: false,
      version: null,
      models: [],
      defaultModel: null,
    },
  ],
};

function installBridge(): void {
  const bridge: ThreadsBridge = {
    threads: () => Promise.resolve({ ok: true, threads: THREADS }),
    agentCatalog: () => Promise.resolve(CATALOG),
  };
  Object.defineProperty(window, "harbor", {
    value: bridge,
    configurable: true,
    writable: true,
  });
}

function Where(): React.ReactElement {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderPalette(): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/overview"]}>
        <CommandPalette open onOpenChange={vi.fn()} />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function input(): HTMLElement {
  return screen.getByRole("combobox");
}

/** Knowledge rows the palette lists beside the chats; these tests need a few, not all. */
const FEW_ITEMS = 3;

beforeEach(() => {
  const fake = fakeApi();
  // The fixture's full knowledge list puts about 180 options in the palette,
  // and every role query by name walks all of them: about 1.5s a query in
  // jsdom, so a test of three queries ran past 5s under a full run's load.
  // The chats are what these tests read, so the list keeps a few rows.
  const get = fake.get;
  fake.get = async (url, config) => {
    const answer = await get(url, config);
    if (!url.endsWith("/items") || !Array.isArray(answer.data)) return answer;
    return { data: answer.data.slice(0, FEW_ITEMS) };
  };
  hoisted.api = fake;
});

afterEach(() => {
  delete window.harbor;
});

describe("CommandPalette chats, in the desktop app", () => {
  beforeEach(installBridge);

  it("lists the five newest chats before anything is typed", async () => {
    renderPalette();
    expect(await screen.findByText("Recent chats")).toBeInTheDocument();
    await screen.findByRole("option", { name: /Fix the login redirect/ });
    const chats = screen
      .getAllByRole("option")
      .filter((option) =>
        option.getAttribute("data-value")?.startsWith("chat:"),
      );
    expect(chats).toHaveLength(5);
    expect(
      screen.queryByRole("option", { name: /older chat 0/ }),
    ).not.toBeInTheDocument();
  });

  it("shows the agent, the repo on its branch and how long ago", async () => {
    renderPalette();
    const row = await screen.findByRole("option", {
      name: "Fix the login redirect, Codex, shop-api on feat/auth",
    });
    expect(row).toHaveTextContent("shop-api on feat/auth");
    expect(row).toHaveTextContent("4m");
    expect(screen.getByText("שלום עולם").getAttribute("dir")).toBe("auto");
  });

  it("finds a chat by its branch and opens it with Enter", async () => {
    renderPalette();
    await screen.findByText("Recent chats");
    fireEvent.change(input(), { target: { value: "feat/auth" } });
    await waitFor(() =>
      expect(screen.getAllByRole("option")[0]).toHaveAccessibleName(
        /Fix the login redirect/,
      ),
    );
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent(
        "/threads?thread=t-login",
      ),
    );
  });

  it("finds an older chat past the first five by its words", async () => {
    renderPalette();
    await screen.findByText("Recent chats");
    fireEvent.change(input(), { target: { value: "older chat 0" } });
    expect(
      await screen.findByRole("option", { name: /older chat 0/ }),
    ).toBeInTheDocument();
  });

  it("starts a new chat with an installed agent from the keyboard", async () => {
    renderPalette();
    await screen.findByRole("option", { name: "New chat with Codex" });
    expect(
      screen.queryByRole("option", { name: "New chat with Cursor" }),
    ).not.toBeInTheDocument();
    fireEvent.change(input(), { target: { value: "new chat with codex" } });
    await waitFor(() =>
      expect(screen.getAllByRole("option")[0]).toHaveAccessibleName(
        "New chat with Codex",
      ),
    );
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent(
        "/threads?new&agent=codex",
      ),
    );
  });
});

describe("CommandPalette chats, in a plain browser", () => {
  it("shows no Chats group and no chat actions", async () => {
    renderPalette();
    expect(
      await screen.findByRole("option", { name: /Overview|Graph/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Recent chats")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: "New chat" }),
    ).not.toBeInTheDocument();
    fireEvent.change(input(), { target: { value: "login" } });
    expect(screen.queryByText("Chats")).not.toBeInTheDocument();
  });
});
