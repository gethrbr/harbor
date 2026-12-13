import React from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RoutedConflict } from "@/lib/api/conflicts";
import type { Recommendation } from "@/lib/api/recommendations";
import { useWorkspaceStore } from "@/stores/workspaces";

import {
  type ChatFixItem,
  type ChatToFix,
  ChatToFixContext,
  chatToFix,
  type FixChoice,
  toFixBySession,
  useChatToFix,
} from "./chat-to-fix";
import { MemoryCard } from "./memory-card";
import { ChatLearned } from "./memory-lines";
import type { AgentThread, ThreadLearning } from "./model";
import { ThreadList } from "./thread-list";

const post = vi.fn();
const get = vi.fn();
vi.mock("@/lib/api/axios", () => ({
  default: {
    post: (...args: unknown[]) => post(...args),
    get: (...args: unknown[]) => get(...args),
  },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
  }),
}));

const NOW = new Date("2026-12-11T15:00:00");

function learning(over: Partial<ThreadLearning> = {}): ThreadLearning {
  return {
    id: "c1",
    shortId: "lrn_0001",
    text: "Use pnpm, never npm",
    kind: "CONVENTION",
    status: "staged",
    createdAt: "2026-12-11T14:00:00.000Z",
    sessionId: "t1",
    said: null,
    recommendationId: "rec_1",
    rule: null,
    messageIndex: 0,
    ...over,
  };
}

function rec(over: Partial<Recommendation> = {}): Recommendation {
  return {
    id: "rec_1",
    type: "CONVENTION",
    body: "Use pnpm, never npm",
    status: "PENDING",
    sourceId: null,
    fact: null,
    sessionIds: ["t1"],
    ...over,
  } as unknown as Recommendation;
}

function conflict(over: Partial<RoutedConflict> = {}): RoutedConflict {
  return {
    id: "conf_1",
    detectedAt: "2026-12-11T14:01:00.000Z",
    scopeLevel: "WORKSPACE",
    spaceId: null,
    reportingSessions: null,
    decidedBy: null,
    substantiveVerdict: null,
    label: "CONTRADICTS",
    detectorScore: 0.9,
    incumbent: {
      id: "conv_old",
      body: "Use npm for installs",
      category: "TOOLING",
      ownerId: null,
      source: "MANUAL",
      createdAt: "2026-11-01T00:00:00.000Z",
    },
    challenger: {
      kind: "PROPOSAL",
      recommendationId: "rec_1",
      body: "Use pnpm, never npm",
      category: null,
      sourceType: null,
      provenance: null,
      createdAt: "2026-12-11T14:00:00.000Z",
    },
    ...over,
  } as unknown as RoutedConflict;
}

const thread: AgentThread = {
  id: "t1",
  vendor: "claude",
  originUrl: null,
  repo: "harbor",
  branch: "main",
  cwd: "/Users/me/harbor",
  at: "2026-12-11T14:00:00",
  prompts: [{ text: "set up the repo", at: "2026-12-11T13:00:00" }],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
};

/** A context with these items and a `decide` that answers `answer`. */
function context(
  items: ChatFixItem[],
  answer = true,
  total = 7,
): ChatToFix & { decide: ReturnType<typeof vi.fn> } {
  return {
    byLearning: new Map(items.map((item) => [item.learning.id, item])),
    total,
    decide: vi.fn(async (_item: ChatFixItem, _choice: FixChoice) => answer),
  };
}

function withContext(
  value: ChatToFix | null,
  node: React.ReactElement,
): React.ReactElement {
  return (
    <MemoryRouter>
      <ChatToFixContext.Provider value={value}>
        {node}
      </ChatToFixContext.Provider>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("chatToFix", () => {
  it("ties a staged learning to the suggestion it became", () => {
    const items = chatToFix([learning()], [rec()], []);
    expect(items.get("c1")).toMatchObject({
      kind: "review",
      recommendationIds: ["rec_1"],
      editable: true,
    });
  });

  it("decides a learning saved to several Spaces as one, and does not offer Edit on it", () => {
    const items = chatToFix(
      [learning()],
      [
        rec({ sourceId: "chunk_1" }),
        rec({ id: "rec_2", sourceId: "chunk_1" }),
        rec({ id: "rec_other", sourceId: "chunk_9" }),
      ],
      [],
    );
    expect(items.get("c1")).toMatchObject({
      kind: "review",
      recommendationIds: ["rec_1", "rec_2"],
      editable: false,
    });
  });

  it("offers no Edit on a memory with fields of its own, as the queue's editor holds them", () => {
    const items = chatToFix(
      [learning()],
      [rec({ type: "FACT", fact: { id: "f1" } as never })],
      [],
    );
    expect(items.get("c1")).toMatchObject({ editable: false });
  });

  it("names a learning held against a rule as the conflict, not again as a suggestion", () => {
    const items = chatToFix([learning()], [rec()], [conflict()]);
    expect(items.get("c1")).toMatchObject({
      kind: "conflict",
      conflict: { id: "conf_1" },
    });
  });

  it("finds a live learning that landed beside a rule it disagrees with", () => {
    const landed = conflict({
      challenger: {
        kind: "LANDED",
        conventionId: "conv_new",
        body: "Use pnpm",
        category: null,
        sourceType: null,
        provenance: null,
        createdAt: "2026-12-11T14:00:00.000Z",
      },
    });
    const items = chatToFix(
      [
        learning({
          status: "live",
          recommendationId: "rec_done",
          rule: { type: "convention", id: "conv_new" },
        }),
      ],
      [],
      [landed],
    );
    expect(items.get("c1")?.kind).toBe("conflict");
  });

  it("leaves out what has nothing to decide", () => {
    const items = chatToFix(
      [
        learning({ id: "gone", status: "dismissed" }),
        learning({ id: "live", status: "live", recommendationId: "rec_1" }),
        learning({ id: "early", recommendationId: null }),
        learning({ id: "decided", recommendationId: "rec_elsewhere" }),
      ],
      [rec()],
      [],
    );
    expect([...items.keys()]).toEqual([]);
  });
});

describe("toFixBySession", () => {
  it("counts each session's waiting rows, a fanned-out learning once", () => {
    const counts = toFixBySession([
      rec({ id: "a", sourceId: "chunk_1", sessionIds: ["t1"] }),
      rec({ id: "b", sourceId: "chunk_1", sessionIds: ["t1"] }),
      rec({ id: "c", sourceId: "chunk_2", sessionIds: ["t1", "agent-t1"] }),
      rec({ id: "d", sourceId: null, sessionIds: ["t2"] }),
      rec({ id: "e", sourceId: null, sessionIds: undefined }),
    ]);
    expect(Object.fromEntries(counts)).toEqual({
      t1: 2,
      "agent-t1": 1,
      t2: 1,
    });
  });
});

describe("the Harbor learned line in the chat", () => {
  const review: ChatFixItem = {
    kind: "review",
    learning: learning(),
    recommendationIds: ["rec_1"],
    editable: true,
  };

  it("says it waits and offers Keep, Edit and Drop in place of Undo", () => {
    render(
      withContext(
        context([review]),
        <ChatLearned learning={learning()} onUndo={vi.fn()} />,
      ),
    );
    expect(screen.getByText(/Waiting for your review/)).toBeTruthy();
    const choices = screen.getByRole("group", { name: "Keep it?" });
    expect(
      within(choices)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Keep", "Edit", "Drop"]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("keeps it and says so", async () => {
    const value = context([review]);
    render(withContext(value, <ChatLearned learning={learning()} />));
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    await screen.findByText(/Kept, every agent gets it now/);
    expect(value.decide).toHaveBeenCalledWith(review, { type: "keep" });
    expect(screen.queryByRole("group", { name: "Keep it?" })).toBeNull();
  });

  it("drops it and strikes the words through", async () => {
    const value = context([review]);
    render(withContext(value, <ChatLearned learning={learning()} />));
    fireEvent.click(screen.getByRole("button", { name: "Drop" }));
    await screen.findByText(/Dropped/);
    expect(value.decide).toHaveBeenCalledWith(review, { type: "drop" });
    expect(screen.getByText("Use pnpm, never npm").className).toContain(
      "line-through",
    );
  });

  it("keeps an edited rule in the person's words", async () => {
    const value = context([review]);
    render(withContext(value, <ChatLearned learning={learning()} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const box = screen.getByRole("textbox", {
      name: "The rule, in your words",
    });
    expect((box as HTMLTextAreaElement).value).toBe("Use pnpm, never npm");
    fireEvent.change(box, { target: { value: "Use pnpm for every install" } });
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    await screen.findByText(/Kept as you wrote it/);
    expect(value.decide).toHaveBeenCalledWith(review, {
      type: "edit",
      text: "Use pnpm for every install",
    });
  });

  it("leaves the choices up when the write failed", async () => {
    const value = context([review], false);
    render(withContext(value, <ChatLearned learning={learning()} />));
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(value.decide).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Keep" })).toBeTruthy();
    expect(screen.getByText(/Waiting for your review/)).toBeTruthy();
  });

  it("asks which rule wins when it disagrees with one Harbor has", async () => {
    const item: ChatFixItem = {
      kind: "conflict",
      learning: learning(),
      conflict: conflict(),
    };
    const value = context([item]);
    render(withContext(value, <ChatLearned learning={learning()} />));
    expect(screen.getByText(/Disagrees with a rule you have/)).toBeTruthy();
    expect(screen.getByText("Use npm for installs")).toBeTruthy();
    const choices = screen.getByRole("group", { name: "Which one wins" });
    expect(
      within(choices)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Use the new one", "Keep the old one", "Keep both"]);
    fireEvent.click(screen.getByRole("button", { name: "Use the new one" }));
    await screen.findByText(/it replaces your old rule/);
    expect(value.decide).toHaveBeenCalledWith(item, {
      type: "resolve",
      action: "KEEP_CHALLENGER",
    });
  });

  it("stays as it was outside Threads, with Undo", () => {
    render(
      withContext(null, <ChatLearned learning={learning()} onUndo={vi.fn()} />),
    );
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
  });
});

describe("the Memory panel", () => {
  const props = {
    thread,
    blocked: [],
    memory: null,
    elsewhere: [],
    now: NOW,
  };

  it("lists what this chat left to fix first among its learnings, once, with the way to the rest", () => {
    const waiting = learning();
    const settled = learning({ id: "c2", text: "Tabs", status: "live" });
    render(
      withContext(
        context([
          {
            kind: "review",
            learning: waiting,
            recommendationIds: ["rec_1"],
            editable: true,
          },
        ]),
        <MemoryCard {...props} learned={[waiting, settled]} />,
      ),
    );
    const sections = screen
      .getAllByRole("region")
      .map((s) => s.getAttribute("aria-label"));
    expect(sections[0]).toBe("Learned in this chat");
    expect(sections).not.toContain("To fix from this chat");
    const learned = screen.getByRole("region", {
      name: "Learned in this chat",
    });
    // The waiting one leads, with its choices; each learning shows once.
    const rows = within(learned).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Use pnpm, never npm");
    expect(within(rows[0]).getByRole("button", { name: "Keep" })).toBeTruthy();
    expect(within(learned).getAllByText("Use pnpm, never npm")).toHaveLength(1);
    expect(within(learned).getByText("Tabs")).toBeTruthy();
    const toFix = learned;
    const all = within(toFix).getByRole("link", { name: "All 7 in To fix" });
    expect(all.getAttribute("href")).toBe("/fix");
  });

  it("has no such section when the chat left nothing", () => {
    render(
      withContext(
        context([]),
        <MemoryCard {...props} learned={[learning({ status: "live" })]} />,
      ),
    );
    expect(screen.queryByRole("link", { name: /in To fix/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
  });
});

describe("the chat list", () => {
  it("shows a quiet count on a chat that left things to fix", () => {
    render(
      <ThreadList
        threads={[thread, { ...thread, id: "t2", prompts: [] }]}
        total={2}
        openId={null}
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={NOW}
        toFix={new Map([["t1", 2]])}
      />,
    );
    const count = screen.getByTitle("2 to fix from this chat");
    expect(count.textContent).toContain("2 to fix");
    // Grey, as the row's other facts: red is the sidebar's.
    expect(count.className).toContain("text-text-secondary");
    expect(count.className).not.toMatch(/red|destructive|alert/);
    expect(screen.getAllByTitle(/to fix from this chat/)).toHaveLength(1);
  });
});

describe("useChatToFix", () => {
  const WORKSPACE = "ws_test";
  let client: QueryClient;

  function mount(
    learned: ThreadLearning[],
    onDecided = vi.fn(),
  ): ReturnType<typeof renderHook<ChatToFix, unknown>> {
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    client.setQueryData(
      ["recommendations", WORKSPACE, { status: "PENDING" }],
      [rec()],
    );
    client.setQueryData(["conflicts", WORKSPACE, "routed"], []);
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client }, children);
    return renderHook(() => useChatToFix(learned, onDecided), { wrapper });
  }

  beforeEach(() => {
    useWorkspaceStore.setState({ activeWorkspace: { id: WORKSPACE } as never });
    get.mockResolvedValue({ data: { data: [] } });
  });

  afterEach(() => {
    useWorkspaceStore.setState({ activeWorkspace: null });
  });

  it("keeps with the review queue's approve, and the To fix count reads again", async () => {
    post.mockResolvedValue({
      data: { data: { recommendationId: "rec_1", conventionId: "conv_1" } },
    });
    const onDecided = vi.fn();
    const { result } = mount([learning()], onDecided);
    const item = result.current.byLearning.get("c1");
    expect(item?.kind).toBe("review");
    const invalidate = vi.spyOn(client, "invalidateQueries");

    let done = false;
    await act(async () => {
      done = await result.current.decide(item as ChatFixItem, {
        type: "keep",
      });
    });

    expect(done).toBe(true);
    expect(post).toHaveBeenCalledWith(
      `/workspaces/${WORKSPACE}/context/recommendations/rec_1/approve`,
      {},
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["recommendations", WORKSPACE],
    });
    expect(onDecided).toHaveBeenCalled();
  });

  it("sends the edited words with the approve", async () => {
    post.mockResolvedValue({
      data: { data: { recommendationId: "rec_1", conventionId: "conv_1" } },
    });
    const { result } = mount([learning()]);
    const item = result.current.byLearning.get("c1") as ChatFixItem;
    await act(async () => {
      await result.current.decide(item, {
        type: "edit",
        text: "  Use pnpm everywhere ",
      });
    });
    expect(post).toHaveBeenCalledWith(
      `/workspaces/${WORKSPACE}/context/recommendations/rec_1/approve`,
      { body: "Use pnpm everywhere" },
    );
  });

  it("drops with the review queue's dismiss", async () => {
    post.mockResolvedValue({
      data: {
        data: {
          dismissed: 1,
          failed: 0,
          results: [{ ok: true, recommendationId: "rec_1" }],
        },
      },
    });
    const { result } = mount([learning()]);
    const item = result.current.byLearning.get("c1") as ChatFixItem;
    await act(async () => {
      await result.current.decide(item, { type: "drop" });
    });
    expect(post.mock.calls[0]?.[0]).toBe(
      `/workspaces/${WORKSPACE}/context/recommendations/bulk-dismiss`,
    );
  });

  it("answers false, and does not read the chat again, when the write fails", async () => {
    post.mockRejectedValue(new Error("offline"));
    const onDecided = vi.fn();
    const { result } = mount([learning()], onDecided);
    const item = result.current.byLearning.get("c1") as ChatFixItem;
    let done = true;
    await act(async () => {
      done = await result.current.decide(item, { type: "keep" });
    });
    expect(done).toBe(false);
    expect(onDecided).not.toHaveBeenCalled();
  });
});
