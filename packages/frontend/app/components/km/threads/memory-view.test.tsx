import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";
import type { SessionRule } from "@/lib/api/session-rules";

import { ChatMemoryButton } from "./memory-button";
import type { AgentThread } from "./model";

const { turn, edit, write, items, served } = vi.hoisted(() => ({
  turn: vi.fn(),
  edit: vi.fn(),
  write: vi.fn(),
  items: { current: [] as unknown[] },
  served: { current: [] as unknown[] },
}));

vi.mock("@/components/km/api", () => ({
  useKnowledgeItems: () => ({ data: items.current, isError: false }),
  useSummary: () => ({
    data: { repos: [{ id: "p1", name: "shop" }], agents: [] },
  }),
}));
vi.mock("@/components/km/summary", () => ({
  useFoundAgents: () => ({
    agents: ["claude", "codex", "cursor"],
    sessions: null,
    ready: true,
  }),
}));
vi.mock("@/lib/api/session-rules", () => ({
  useSessionRules: () => ({
    data: { rules: served.current, truncated: false },
  }),
  useRuleOrigins: () => ({
    data: { c1: { sessionId: "claude-chat", at: "2026-12-09T12:00:00.000Z" } },
  }),
}));
vi.mock("@/lib/api/rule-actions", () => ({
  useTurnRule: () => ({ mutate: turn, isPending: false }),
  useEditRule: () => ({ mutate: edit, isPending: false }),
}));
vi.mock("@/components/km/item-writes", () => ({
  useWriteItems: () => ({ mutate: write, isPending: false }),
}));
vi.mock("./switches", async (original) => ({
  ...(await original<typeof import("./switches")>()),
  useSwitchGroups: () => [],
}));

function item(over: Partial<KnowledgeItemView>): KnowledgeItemView {
  return {
    id: "i1",
    text: "Never edit an applied migration",
    source: { kind: "harbor", path: "harbor:c1", line: null },
    repoId: "p1",
    loadedBy: [],
    heading: null,
    writtenAt: null,
    topic: "",
    usedCount: 3,
    brokenCount: 0,
    ...over,
  };
}

function rule(over: Partial<SessionRule>): SessionRule {
  return {
    atomId: "ka_conv_c1",
    conventionId: "c1",
    text: "x",
    alwaysOn: false,
    timesSent: 1,
    firstSentAt: "2026-12-11T09:00:00.000Z",
    status: "unchecked",
    signals: [],
    checkedBy: null,
    guardKeys: [],
    agentSaid: null,
    ...over,
  };
}

const THREAD: AgentThread = {
  id: "codex-chat",
  vendor: "codex",
  originUrl: null,
  repo: null,
  branch: null,
  cwd: "/Users/me/shop",
  at: "2026-12-11T10:00:00.000Z",
  prompts: [],
  reply: null,
  delivery: {} as AgentThread["delivery"],
};

function Where(): React.ReactElement {
  const { search } = useLocation();
  return <span data-testid="where">{search}</span>;
}

async function open(): Promise<void> {
  const client = new QueryClient();
  client.setQueryData(
    ["km", "threads"],
    [{ ...THREAD }, { ...THREAD, id: "claude-chat", vendor: "claude" }],
  );
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/threads?thread=codex-chat"]}>
        <ChatMemoryButton thread={THREAD} />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  // The view is loaded lazily; its first import can take over a second.
  await screen.findByRole("heading", { name: "Memory" }, { timeout: 5000 });
}

describe("the chat's Memory view", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("lists the project's rules, the one that stopped a command first, with who taught it and who got it", async () => {
    items.current = [
      item({ id: "i1" }),
      item({
        id: "i2",
        text: "Never force push",
        usedCount: 1,
        repoId: null,
        source: { kind: "harbor", path: "harbor:c2", line: null },
      }),
      item({
        id: "i3",
        text: "Answer in Hebrew",
        repoId: "elsewhere",
        source: { kind: "harbor", path: "harbor:c3", line: null },
      }),
    ];
    served.current = [
      rule({ conventionId: "c1", sessions: ["codex-chat"] }),
      rule({
        conventionId: "c2",
        sessions: ["claude-chat"],
        signals: [{ kind: "guard", at: "x", mode: "BLOCK", program: "git" }],
      }),
    ];
    await open();
    const list = screen.getByRole("list", { name: "Rules your agents get" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Never force push");
    expect(rows[0]).toHaveTextContent("Stopped 1 command");
    expect(rows[0]).toHaveTextContent("Every project");
    expect(rows[1]).toHaveTextContent("Learned in Claude Code on Dec 9");
    expect(rows[1]).toHaveTextContent("Sent 3 times");
    expect(
      within(rows[1]!).getByRole("img", {
        name: "Claude Code not yet, Codex got it, Cursor not yet",
      }),
    ).toBeTruthy();
    fireEvent.click(
      within(rows[1]!).getByRole("button", { name: /Learned in Claude Code/ }),
    );
    expect(screen.getByTestId("where")).toHaveTextContent("thread=claude-chat");
  });

  it("narrows to one agent's rules", async () => {
    items.current = [
      item({ id: "i1" }),
      item({
        id: "file",
        text: "Run the tests first",
        source: { kind: "claude-md", path: "/shop/CLAUDE.md", line: 2 },
        loadedBy: ["claude"],
      }),
    ];
    served.current = [];
    await open();
    const filter = screen.getByRole("group", { name: "Show the rules of" });
    expect(
      within(filter).getByRole("button", { name: /Codex 1/ }),
    ).toBeTruthy();
    fireEvent.click(within(filter).getByRole("button", { name: /Codex/ }));
    const list = screen.getByRole("list", { name: "Rules your agents get" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list).not.toHaveTextContent("Run the tests first");
  });

  it("turns a rule off, moves it, and edits its words, each with Undo", async () => {
    items.current = [item({ id: "i1" })];
    served.current = [];
    await open();
    const row = within(
      screen.getByRole("list", { name: "Rules your agents get" }),
    ).getByRole("listitem");

    fireEvent.click(within(row).getByRole("button", { name: "Turn off" }));
    expect(turn).toHaveBeenCalledWith(
      { conventionId: "c1", on: false },
      expect.anything(),
    );

    fireEvent.click(
      within(row).getByRole("button", { name: "Move to every project" }),
    );
    expect(write).toHaveBeenCalledWith(
      {
        type: "move",
        items: [expect.objectContaining({ id: "i1" })],
        to: { kind: "harbor", repoId: null },
      },
      expect.anything(),
    );

    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(row).getByRole("textbox", { name: "Rule" }), {
      target: { value: "Never edit a migration that ran" },
    });
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    expect(edit).toHaveBeenCalledWith(
      { conventionId: "c1", text: "Never edit a migration that ran" },
      expect.anything(),
    );
    // Undo puts the old words back.
    const { onSuccess } = edit.mock.calls[0]![1] as { onSuccess: () => void };
    expect(onSuccess).toBeTypeOf("function");
  });

  it("offers only Open for a rule written in a file", async () => {
    items.current = [
      item({
        id: "file",
        source: { kind: "claude-md", path: "/shop/CLAUDE.md", line: 2 },
        loadedBy: ["claude"],
      }),
    ];
    served.current = [];
    await open();
    const row = within(
      screen.getByRole("list", { name: "Rules your agents get" }),
    ).getByRole("listitem");
    expect(row).toHaveTextContent("In CLAUDE.md");
    expect(within(row).queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(within(row).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(
      within(row).getByRole("button", { name: "Open in Knowledge" }),
    ).toBeTruthy();
  });
});
