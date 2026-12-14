import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { harborCommand, harborCommands } from "./composer-help";
import {
  type AgentThread,
  chatLines,
  type ThreadDetail,
  type ThreadMessage,
  type ThreadRunEvent,
  type ThreadUsage,
} from "./model";
import {
  OpinionPanel,
  opinionUsageLine,
  useSecondOpinion,
} from "./second-opinion";
import {
  askOpinion,
  defaultOpinionAgent,
  lastTurn,
  OPINION_NOTE,
  OPINIONS_KEY,
  type Opinion,
  opinionAgentNamed,
  opinionText,
  readOpinionChoice,
  refusedModel,
  resetOpinions,
  saveOpinionChoice,
  stopOpinion,
  withoutOpinions,
} from "./second-opinion-model";
import { ThreadView } from "./thread-view";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as Record<string, unknown>[],
  stops: [] as string[],
  /** Replies to sends held back until released, as a busy app answers late. */
  held: null as (() => void)[] | null,
}));

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [{ id: "repo-shop", name: "shop" }] } }),
  useKnowledgeItems: () => ({
    data: [
      {
        text: "Run the cart tests before saying done.",
        repoId: "repo-shop",
        writtenAt: "2026-12-01T00:00:00.000Z",
        source: { kind: "harbor", path: "harbor:r1", line: null },
      },
    ],
  }),
}));
vi.mock("@/lib/api/handoffs", () => ({
  useCancelHandoff: () => ({ mutate: vi.fn(), isPending: false }),
  useHandoffs: () => ({ data: [] }),
}));

const USAGE: ThreadUsage = {
  input: 12_000,
  output: 1_200,
  cacheRead: 0,
  cacheWrite: 0,
  models: ["gpt-6"],
  estimatedCostUsd: 0.04,
  pricesAsOf: "2026-12-01",
  turns: [],
  billing: "api",
};

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: Record<string, unknown>) => {
      bridge.sent.push(request);
      const reply = { ok: true, runId: "run-1" };
      const held = bridge.held;
      if (held)
        return new Promise((resolve) => held.push(() => resolve(reply)));
      return Promise.resolve(reply);
    },
    stopThread: (id: string) => {
      bridge.stops.push(id);
      return Promise.resolve({ ok: true });
    },
    thread: () => Promise.resolve({ ok: true, thread: { usage: USAGE } }),
    agentCatalog: () =>
      Promise.resolve({
        agents: ["claude", "codex", "gemini", "cursor"].map((vendor) => ({
          vendor,
          name:
            {
              claude: "Claude Code",
              codex: "Codex",
              gemini: "Gemini CLI",
              cursor: "Cursor",
            }[vendor] ?? vendor,
          installed: vendor !== "cursor",
          version: null,
          models: [],
          defaultModel: null,
        })),
      }),
    onThreadEvent: (listener: (event: unknown) => void) => {
      bridge.listeners.push(listener);
      return () => undefined;
    },
  }),
}));

const at = (minute: number): string =>
  `2026-12-11T10:${String(minute).padStart(2, "0")}:00.000Z`;

const MESSAGES: ThreadMessage[] = [
  { role: "user", text: "the cart total skips tax", at: at(0) },
  { role: "agent", text: "It does, in cart.ts.", at: at(1) },
  { role: "user", text: "is the fix in cart.ts right?", at: at(2) },
  { role: "agent", text: "Yes, the tax line is fixed.", at: at(3) },
];

const THREAD: AgentThread = {
  id: "s1",
  vendor: "claude",
  originUrl: "github.com/acme/shop",
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: at(3),
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

function emit(event: ThreadRunEvent): void {
  act(() => {
    for (const listener of bridge.listeners) listener(event);
  });
}

beforeEach(() => {
  resetOpinions();
  window.localStorage.removeItem(OPINIONS_KEY);
  bridge.listeners.length = 0;
  bridge.sent.length = 0;
  bridge.stops.length = 0;
  bridge.held = null;
});

describe("what a second opinion asks", () => {
  it("goes to Codex from Claude Code, to Claude Code from any other, else the first installed", () => {
    expect(defaultOpinionAgent("claude", ["codex", "gemini"])).toBe("codex");
    expect(defaultOpinionAgent("gemini", ["claude", "codex"])).toBe("claude");
    expect(defaultOpinionAgent("claude", ["gemini"])).toBe("gemini");
    expect(defaultOpinionAgent("claude", [])).toBeNull();
  });

  it("reads the agent /second names", () => {
    const offered = [
      {
        vendor: "codex",
        name: "Codex",
        installed: true,
        version: null,
        models: [],
        defaultModel: null,
      },
      {
        vendor: "gemini",
        name: "Gemini CLI",
        installed: true,
        version: null,
        models: [],
        defaultModel: null,
      },
    ];
    expect(opinionAgentNamed("", "claude", offered)).toBe("codex");
    expect(opinionAgentNamed("Gemini", "claude", offered)).toBe("gemini");
    expect(opinionAgentNamed("gemini cli", "claude", offered)).toBe("gemini");
    expect(opinionAgentNamed("copilot", "claude", offered)).toBeNull();
  });

  it("takes the last question, the reply to it, and the chat before it", () => {
    const turn = lastTurn(MESSAGES);
    expect(turn?.question).toBe("is the fix in cart.ts right?");
    expect(turn?.reply.text).toBe("Yes, the tax line is fixed.");
    expect(turn?.before).toHaveLength(2);
    expect(lastTurn([{ role: "user", text: "hi", at: at(0) }])).toBeNull();
  });

  it("carries the chat and the rules in Harbor's fence, the question last, and never the first answer", () => {
    const turn = lastTurn(MESSAGES);
    if (!turn) throw new Error("no turn");
    const text = opinionText({
      turn,
      from: "claude",
      learned: ["Keep prices in cents."],
      folder: ["Run the cart tests before saying done."],
    });
    expect(text.startsWith("<carried_chat>")).toBe(true);
    expect(text).toContain("Me: the cart total skips tax");
    expect(text).toContain("Claude Code: It does, in cart.ts.");
    expect(text).toContain("- Keep prices in cents.");
    expect(text).toContain("- Run the cart tests before saying done.");
    expect(text).toContain(OPINION_NOTE);
    // The note is inside the fence, so Harbor never learns it as the person's words.
    expect(text.indexOf(OPINION_NOTE)).toBeLessThan(
      text.indexOf("</carried_chat>"),
    );
    expect(text).not.toContain("the tax line is fixed");
    expect(text.endsWith("\n\nis the fix in cart.ts right?")).toBe(true);
  });

  it("reads /second as Harbor's own command, offered where the page can ask", () => {
    expect(harborCommand("/second")).toEqual({ kind: "second", text: "" });
    expect(harborCommand("/second gemini")).toEqual({
      kind: "second",
      text: "gemini",
    });
    const help = { draftKey: null, vendor: "claude", cwd: "/w" };
    expect(
      harborCommands({ ...help, onSecond: () => null }).map(
        (item) => item.label,
      ),
    ).toContain("/second");
    expect(harborCommands(help).map((item) => item.label)).not.toContain(
      "/second",
    );
  });

  it("leaves the opinions' own chats out of the list", () => {
    const threads = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(withoutOpinions(threads, ["b"]).map((each) => each.id)).toEqual([
      "a",
      "c",
    ]);
    expect(withoutOpinions(threads, [])).toHaveLength(3);
  });

  it("tells a refused model from other errors", () => {
    expect(
      refusedModel(
        "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
      ),
    ).toBe(true);
    expect(refusedModel("Unknown model: opus-9")).toBe(true);
    expect(refusedModel("Codex is not signed in.")).toBe(false);
  });

  it("remembers the agent and model picked, per chat agent", () => {
    saveOpinionChoice("claude", { vendor: "codex", model: "gpt-5.5" });
    expect(readOpinionChoice("claude")).toEqual({
      vendor: "codex",
      model: "gpt-5.5",
    });
    expect(readOpinionChoice("codex")).toBeNull();
    window.localStorage.removeItem("harbor.threads.opinion-choice");
  });

  it("says what it used: tokens and cost, or the plan", () => {
    expect(opinionUsageLine(USAGE)).toBe("Used 12K in, 1.2K out, about $0.04");
    expect(opinionUsageLine({ ...USAGE, billing: "subscription" })).toBe(
      "Used 12K in, 1.2K out, on your plan",
    );
  });
});

function renderWithQuery(ui: React.ReactElement): void {
  render(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );
}

const OPINION: Opinion = {
  chatId: "s1",
  replyKey: "k",
  vendor: "codex",
  model: null,
  question: "is the fix in cart.ts right?",
  pageId: "p1",
  sessionId: "codex-1",
  runId: null,
  parts: [{ kind: "text", text: "No: tax is added twice." }],
  running: false,
  error: null,
  sentAt: at(4),
  usage: USAGE,
};

describe("the panel", () => {
  it("shows both answers side by side under their agents, with Keep in chat and Continue", () => {
    const onKeep = vi.fn();
    const onContinue = vi.fn();
    renderWithQuery(
      <OpinionPanel
        opinion={OPINION}
        first={{ vendor: "claude", text: "Yes, the tax line is fixed." }}
        onKeep={onKeep}
        onContinue={onContinue}
        onClose={vi.fn()}
        onStop={vi.fn()}
        onRetry={vi.fn()}
        onAskWith={vi.fn()}
      />,
    );
    const first = document.querySelector("[data-opinion='first']");
    const second = document.querySelector("[data-opinion='second']");
    expect(first?.textContent).toContain("Claude Code");
    expect(first?.textContent).toContain("Yes, the tax line is fixed.");
    expect(second?.textContent).toContain("Codex");
    expect(second?.textContent).toContain("No: tax is added twice.");
    expect(screen.getByText("Used 12K in, 1.2K out, about $0.04")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep in chat" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with Codex" }),
    );
    expect(onKeep).toHaveBeenCalledOnce();
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it("holds Continue while the chat's own answer runs", () => {
    renderWithQuery(
      <OpinionPanel
        opinion={OPINION}
        first={{ vendor: "claude", text: "Yes." }}
        onKeep={vi.fn()}
        onContinue={null}
        onClose={vi.fn()}
        onStop={vi.fn()}
        onRetry={vi.fn()}
        onAskWith={vi.fn()}
      />,
    );
    const button = screen.getByRole("button", { name: "Continue with Codex" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute(
      "title",
      "Wait for the answer to end first.",
    );
  });

  it("says to pick another model when the agent refuses the one it was asked", () => {
    renderWithQuery(
      <OpinionPanel
        opinion={{
          ...OPINION,
          parts: [],
          usage: null,
          error:
            "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
        }}
        first={{ vendor: "claude", text: "Yes." }}
        onKeep={vi.fn()}
        onContinue={vi.fn()}
        onClose={vi.fn()}
        onStop={vi.fn()}
        onRetry={vi.fn()}
        onAskWith={vi.fn()}
      />,
    );
    expect(
      screen.getByText(/Pick another Codex model above to ask again\./),
    ).toBeTruthy();
  });

  it("Stop pressed before the app has the run still stops it once the run starts", async () => {
    // The app answers the send late (it keeps the folder's state first), and a
    // stop before then finds no run there to stop.
    bridge.held = [];
    const asked = askOpinion({
      chatId: "s1",
      replyKey: "r",
      vendor: "codex",
      model: null,
      cwd: "/Users/me/shop",
      question: "is it right?",
      text: "is it right?",
    });
    const pageId = String(bridge.sent[0]?.id);
    stopOpinion("s1");
    expect(bridge.stops).toEqual([pageId]);
    for (const release of bridge.held) release();
    bridge.held = null;
    await asked;
    // The run exists now: the page asks again, and this time the app has it.
    expect(bridge.stops).toEqual([pageId, pageId]);
  });

  it("a new one asked before the app has the one before still stops that one", async () => {
    bridge.held = [];
    const ask = (question: string): Promise<string | null> =>
      askOpinion({
        chatId: "s1",
        replyKey: "r",
        vendor: "codex",
        model: null,
        cwd: "/Users/me/shop",
        question,
        text: question,
      });
    const first = ask("one");
    const firstId = String(bridge.sent[0]?.id);
    const second = ask("two");
    for (const release of bridge.held) release();
    bridge.held = null;
    await Promise.all([first, second]);
    expect(bridge.stops.filter((id) => id === firstId)).toHaveLength(2);
  });

  it("offers Stop while it answers, and no Keep", () => {
    const onStop = vi.fn();
    renderWithQuery(
      <OpinionPanel
        opinion={{ ...OPINION, running: true, usage: null, parts: [] }}
        first={{ vendor: "claude", text: "Yes." }}
        onKeep={vi.fn()}
        onContinue={vi.fn()}
        onClose={vi.fn()}
        onStop={onStop}
        onRetry={vi.fn()}
        onAskWith={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Keep in chat" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledOnce();
  });
});

function Chat({
  pick,
  onSecond,
}: {
  pick: (vendor: string, model: string | null) => boolean;
  onSecond?: (ask: (words: string) => string | null) => void;
}): React.ReactElement {
  const detail = { messages: MESSAGES } as unknown as ThreadDetail;
  const opinion = useSecondOpinion({
    open: THREAD,
    detail,
    vendor: "claude",
    busy: false,
    pick,
  });
  onSecond?.(opinion.onSecond);
  return (
    <ThreadView
      thread={THREAD}
      title="Cart"
      lines={chatLines(MESSAGES, [])}
      note={null}
      live={null}
      composer={{ disabledReason: null, hint: null, send: vi.fn() }}
      afterReply={opinion.afterReply}
      opinionFor={opinion.opinionFor}
    />
  );
}

function show(
  pick: (vendor: string, model: string | null) => boolean = vi.fn(() => true),
  onSecond?: (ask: (words: string) => string | null) => void,
): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Chat pick={pick} onSecond={onSecond} />
    </QueryClientProvider>,
  );
}

describe("in the chat", () => {
  it("asks Codex under the newest reply, look only, streams its answer beside the first, and keeps it", async () => {
    const pick = vi.fn(() => true);
    show(pick);
    // Only the newest reply offers it.
    const ask = await screen.findByRole("button", {
      name: /Second opinion from Codex/,
    });
    expect(
      screen.getAllByRole("button", { name: /Second opinion from Codex/ }),
    ).toHaveLength(1);
    await act(async () => {
      fireEvent.click(ask);
    });
    expect(bridge.sent).toHaveLength(1);
    const sent = bridge.sent[0] ?? {};
    expect(sent).toMatchObject({
      vendor: "codex",
      cwd: "/Users/me/shop",
      mode: "ask",
      newChat: true,
      lookOnly: true,
    });
    expect(String(sent["text"])).toContain("<earlier-chat>");
    expect(String(sent["text"])).toContain(
      "Run the cart tests before saying done.",
    );
    expect(String(sent["text"]).endsWith("is the fix in cart.ts right?")).toBe(
      true,
    );
    const pageId = String(sent["id"]);

    emit({
      runId: "run-1",
      threadId: pageId,
      kind: "session",
      sessionId: "codex-9",
    });
    emit({
      runId: "run-1",
      threadId: pageId,
      kind: "text",
      text: "No: tax is added twice.",
    });
    await act(async () => {
      emit({ runId: "run-1", threadId: pageId, kind: "done", ok: true });
    });
    const second = document.querySelector("[data-opinion='second']");
    expect(second?.textContent).toContain("No: tax is added twice.");
    expect(
      document.querySelector("[data-opinion='first']")?.textContent,
    ).toContain("Yes, the tax line is fixed.");
    expect(
      await screen.findByText("Used 12K in, 1.2K out, about $0.04"),
    ).toBeTruthy();
    // The opinion's own chat is kept out of the list.
    expect(window.localStorage.getItem(OPINIONS_KEY)).toContain("codex-9");

    fireEvent.click(screen.getByRole("button", { name: "Keep in chat" }));
    expect(document.querySelector("[data-opinion='second']")).toBeNull();
    expect(
      screen.getByRole("region", { name: "Second opinion from Codex" })
        .textContent,
    ).toContain("No: tax is added twice.");
    expect(pick).not.toHaveBeenCalled();
  });

  it("Continue with picks the agent for the next message through the switch", async () => {
    const pick = vi.fn(() => true);
    show(pick);
    const ask = await screen.findByRole("button", {
      name: /Second opinion from Codex/,
    });
    await act(async () => {
      fireEvent.click(ask);
    });
    const pageId = String(bridge.sent[0]?.["id"]);
    await act(async () => {
      emit({ runId: "run-1", threadId: pageId, kind: "done", ok: true });
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with Codex" }),
    );
    expect(pick).toHaveBeenCalledWith("codex", null);
  });

  it("/second names another agent, and says why not for one that is not offered", async () => {
    let second: ((words: string) => string | null) | null = null;
    show(undefined, (ask) => {
      second = ask;
    });
    await screen.findByRole("button", { name: /Second opinion from Codex/ });
    const ask = second as ((words: string) => string | null) | null;
    expect(ask?.("cursor")).toMatch(/^Name one of/);
    await act(async () => {
      expect(ask?.("gemini")).toBeNull();
    });
    expect(bridge.sent[0]).toMatchObject({ vendor: "gemini", lookOnly: true });
  });
});
