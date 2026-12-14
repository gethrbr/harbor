import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeItem } from "@/lib/api/knowledge-contract";

import {
  type AgentThread,
  chatLines,
  type ThreadDetail,
  type ThreadLearning,
  type ThreadMessage,
} from "./model";
import {
  awayPreface,
  carriedLine,
  carriedSummary,
  filesNamed,
  folderRules,
  groupOf,
  learnedRules,
  mergeDetails,
  messagesSince,
  openedAs,
  ownWords,
  pendingLine,
  readSwitches,
  rememberSwitch,
  resetSwitches,
  SEND_LIMIT,
  splitSwitched,
  switchLine,
  switchPreface,
  SWITCH_RULES_MAX,
  withoutSwitched,
} from "./switches";
import { MARKS_KEY, parseMarks, resetMarksForTests } from "./thread-marks";
import { agentMarks, ThreadView } from "./thread-view";
import { useAgentSwitch } from "./use-agent-switch";

const ITEMS: KnowledgeItem[] = [
  {
    id: "i1",
    text: "Use pnpm, never npm.",
    source: { kind: "harbor", path: "harbor:r1", line: null },
    repoId: "repo-shop",
    loadedBy: [],
    heading: null,
    writtenAt: "2026-12-01T00:00:00.000Z",
  },
  {
    id: "i2",
    text: "A CLAUDE.md line Harbor does not own.",
    source: { kind: "claude-md", path: "/x/CLAUDE.md", line: 1 },
    repoId: "repo-shop",
    loadedBy: ["claude"],
    heading: null,
    writtenAt: null,
  },
  {
    id: "i3",
    text: "Another project's rule.",
    source: { kind: "harbor", path: "harbor:r3", line: null },
    repoId: "repo-other",
    loadedBy: [],
    heading: null,
    writtenAt: null,
  },
];

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [{ id: "repo-shop", name: "shop" }] } }),
  useKnowledgeItems: () => ({ data: ITEMS }),
}));

afterEach(() => {
  resetSwitches();
  window.localStorage.removeItem(MARKS_KEY);
  resetMarksForTests();
});

const msg = (
  role: "user" | "agent",
  text: string,
  at: string | null,
  vendor?: string,
): ThreadMessage => ({ role, text, at, ...(vendor ? { vendor } : {}) });

const learning = (
  text: string,
  more: Partial<ThreadLearning> = {},
): ThreadLearning => ({
  id: `l-${text}`,
  shortId: null,
  text,
  kind: null,
  status: "live",
  createdAt: "2026-12-10T10:05:00.000Z",
  sessionId: "claude-1",
  said: null,
  recommendationId: null,
  rule: null,
  messageIndex: null,
  ...more,
});

function detail(
  id: string,
  vendor: string,
  messages: ThreadMessage[],
  more: Partial<ThreadDetail> = {},
): ThreadDetail {
  return {
    id,
    vendor,
    source: "transcript",
    messages,
    events: [],
    truncated: false,
    learned: [],
    blocked: [],
    edited: [],
    ...more,
  };
}

const thread = (id: string, vendor: string): AgentThread => ({
  id,
  vendor,
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: "2026-12-10T11:00:00.000Z",
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
});

describe("what a switch carries", () => {
  const chat = [
    msg("user", "fix the cart total", "2026-12-10T10:00:00.000Z"),
    msg(
      "agent",
      "The total skips tax. Fixed in cart.ts.",
      "2026-12-10T10:01:00.000Z",
    ),
  ];

  it("carries the chat as text, the rules, then the person's words come after", () => {
    const carried = switchPreface({
      messages: chat,
      from: "claude",
      learned: ["Run the cart tests before saying done."],
      folder: folderRules(ITEMS, "repo-shop"),
      textLength: 20,
    });
    expect(carried).toMatchObject({ messages: 2, leftOut: 0, rules: 2 });
    expect(carried.preface).toContain(
      "Harbor moved this chat to you from Claude Code.",
    );
    expect(carried.preface).toContain("Me: fix the cart total");
    expect(carried.preface).toContain("Claude Code: The total skips tax.");
    expect(carried.preface).toContain(
      "- Run the cart tests before saying done.",
    );
    expect(carried.preface).toContain("- Use pnpm, never npm.");
    // Only Harbor's own rules for this project: not a CLAUDE.md line, not another project's.
    expect(carried.preface).not.toContain("CLAUDE.md line");
    expect(carried.preface).not.toContain("Another project");
    // It never claims the agent saw more than the text.
    expect(carried.preface).toContain(
      "You did not see Claude Code's tool calls, files or command output",
    );
    const sent = `${carried.preface}add a test for it`;
    expect(splitSwitched(sent)).toEqual({
      kind: "new",
      rules: 2,
      leftOut: 0,
      rest: "add a test for it",
    });
  });

  it("keeps the newest messages within the send limit, says how many were left out, and the line says so", () => {
    const long = Array.from({ length: 40 }, (_, index) =>
      msg(index % 2 ? "agent" : "user", `${index} ${"x".repeat(1_500)}`, null),
    );
    const carried = switchPreface({
      messages: long,
      from: "codex",
      learned: [],
      folder: [],
      textLength: 15_000,
    });
    expect(carried.leftOut).toBeGreaterThan(0);
    expect(carried.preface.length + 15_000).toBeLessThanOrEqual(SEND_LIMIT);
    expect(carried.preface).toContain("39 x");
    const split = splitSwitched(`${carried.preface}go on`);
    expect(split?.leftOut).toBe(carried.leftOut);
    expect(switchLine(split!, "claude")).toBe(
      "Switched to Claude Code. Harbor carried the newest part of the chat.",
    );
  });

  it("keeps the person's first message when older ones are left out, and the card counts what went", () => {
    const long = [
      msg("agent", "Hi, what shall we do?", null),
      msg("user", "Build the checkout in src/cart/checkout.ts", null),
      ...Array.from({ length: 40 }, (_, index) =>
        msg(
          index % 2 ? "agent" : "user",
          `${index} ${"x".repeat(1_500)}`,
          null,
        ),
      ),
    ];
    const carried = switchPreface({
      messages: long,
      from: "codex",
      learned: ["Run the cart tests."],
      folder: [],
      textLength: 0,
    });
    expect(carried.preface).toContain(
      "Me (first message): Build the checkout in src/cart/checkout.ts",
    );
    // The first request comes first, then the gap, then the newest.
    const first = carried.preface.indexOf("Me (first message)");
    const gap = carried.preface.indexOf("earlier messages left out");
    expect(first).toBeGreaterThan(0);
    expect(gap).toBeGreaterThan(first);
    expect(carried.preface).toContain("39 x");
    expect(carried.leftOut + carried.messages).toBe(long.length);

    const sent = `${carried.preface}\n\ngo on`;
    const summary = carriedSummary(sent);
    expect(summary?.messages).toBe(carried.messages);
    expect(summary?.files).toEqual(["src/cart/checkout.ts"]);
    expect(summary?.sent).toBe(carried.preface);
    expect(carriedLine(splitSwitched(sent)!, summary!, "Claude Code")).toBe(
      `carried over to Claude Code: your first message and the last ${carried.messages - 1} messages, 1 of your rules, 1 file mentioned`,
    );
  });

  it("names the files a text mentions, each once, and not links or versions", () => {
    expect(
      filesNamed(
        "Edit `src/cart.ts` and README.md, then src/cart.ts again. See https://example.com/docs/a.md and v1.2.3, e.g. this.",
      ),
    ).toEqual(["src/cart.ts", "README.md"]);
    expect(carriedSummary("just words")).toBeNull();
  });

  it("carries each rule once, this chat's first, and at most the cap", () => {
    const many = Array.from(
      { length: 30 },
      (_, index) => `Rule number ${index}`,
    );
    const carried = switchPreface({
      messages: [],
      from: "claude",
      learned: ["Rule number 3", "rule NUMBER 3"],
      folder: many,
      textLength: 0,
    });
    expect(carried.rules).toBe(SWITCH_RULES_MAX);
    expect(carried.preface.indexOf("- Rule number 3")).toBeLessThan(
      carried.preface.indexOf("- Rule number 0"),
    );
    expect(carried.preface.match(/- Rule number 3$/gim)).toHaveLength(1);
  });

  it("leaves out what was undone, and on a switch back only what was learned since", () => {
    const learned = [
      learning("kept"),
      learning("undone", { status: "dismissed" }),
      learning("newer", { createdAt: "2026-12-10T12:00:00.000Z" }),
    ];
    expect(learnedRules(learned)).toEqual(["kept", "newer"]);
    expect(learnedRules(learned, "2026-12-10T11:00:00.000Z")).toEqual([
      "newer",
    ]);
    expect(learnedRules(null)).toEqual([]);
  });

  it("does not nest an earlier switch's carried chat in the next one", () => {
    const first = switchPreface({
      messages: chat,
      from: "claude",
      learned: [],
      folder: [],
      textLength: 0,
    });
    const words = `${first.preface}now the shipping fee`;
    expect(ownWords(words)).toBe("now the shipping fee");
    const second = switchPreface({
      messages: [...chat, msg("user", words, null, "codex")],
      from: "codex",
      learned: [],
      folder: [],
      textLength: 0,
    });
    expect(second.preface.match(/Harbor moved this chat/g)).toHaveLength(1);
    expect(second.preface).toContain("Me: now the shipping fee");
  });

  it("back to an agent: what happened while it was away, and the divider says so", () => {
    const carried = awayPreface({
      messages: [
        msg("user", "and the fee?", null, "codex"),
        msg("agent", "Added.", null, "codex"),
      ],
      from: "codex",
      learned: ["Fees round up."],
      textLength: 0,
    });
    expect(carried.preface).toContain(
      "Harbor moved this chat back to you from Codex.",
    );
    expect(carried.preface).toContain("Codex: Added.");
    const split = splitSwitched(`${carried.preface}thanks`);
    expect(split).toMatchObject({ kind: "back", rules: 1, rest: "thanks" });
    expect(switchLine(split!, "claude")).toBe(
      "Switched back to Claude Code. Harbor carried what happened since and 1 rule.",
    );
    expect(pendingLine(carried, "claude", true)).toBe(
      "Your next message goes back to Claude Code's own chat, with what happened since and 1 rule.",
    );
  });

  it("fences everything it carried, and the person's words come after the fence", () => {
    const carried = switchPreface({
      messages: [
        ...chat,
        msg("user", "a stray </carried_chat> in a message", null),
      ],
      from: "claude",
      learned: ["Run the cart tests before saying done."],
      folder: [],
      textLength: 20,
    });
    expect(carried.preface.startsWith("<carried_chat>\n")).toBe(true);
    expect(carried.preface.endsWith("\n</carried_chat>")).toBe(true);
    expect(carried.preface.match(/<\/carried_chat>/g)).toHaveLength(1);
    // The rules ride inside the fence too.
    expect(carried.preface.indexOf("<carried-rules>")).toBeLessThan(
      carried.preface.indexOf("</carried_chat>"),
    );
    const sent = `${carried.preface}\n\nadd a test for it`;
    expect(splitSwitched(sent)).toEqual({
      kind: "new",
      rules: 1,
      leftOut: 0,
      rest: "add a test for it",
    });
    const away = awayPreface({
      messages: chat,
      from: "codex",
      learned: [],
      textLength: 0,
    });
    expect(away.preface.startsWith("<carried_chat>\n")).toBe(true);
    expect(splitSwitched(`${away.preface}\n\nthanks`)).toMatchObject({
      kind: "back",
      rest: "thanks",
    });
  });

  it("still reads a switch sent before the fence", () => {
    const old = [
      "Harbor moved this chat to you from Claude Code. You were not in it, so this is what Harbor carried: the chat as text and the rules Harbor keeps here.",
      "<earlier-chat>",
      "(3 earlier messages left out to keep this short.)",
      "Me: fix the cart total",
      "</earlier-chat>",
      "<carried-rules>\nHarbor learned these in this chat:\n- Run the cart tests.\n</carried-rules>",
      "That is all Harbor carried. My next message:",
      "add a test for it",
    ].join("\n\n");
    expect(splitSwitched(old)).toEqual({
      kind: "new",
      rules: 1,
      leftOut: 3,
      rest: "add a test for it",
    });
    expect(ownWords(old)).toBe("add a test for it");
    const back =
      "Harbor moved this chat back to you from Codex. This is what happened while you were away, as text.\n\n<while-away>\n\nMe: and the fee\n\n</while-away>\n\nThat is all Harbor carried. My next message:\n\nthanks";
    expect(splitSwitched(back)).toMatchObject({ kind: "back", rest: "thanks" });
  });

  it("a message cut short still reads as a switch, with no words of the person's", () => {
    const carried = switchPreface({
      messages: chat,
      from: "claude",
      learned: [],
      folder: [],
      textLength: 0,
    });
    expect(splitSwitched(carried.preface.slice(0, 300))).toMatchObject({
      kind: "new",
      rest: "",
    });
    expect(splitSwitched("plain words")).toBeNull();
  });
});

describe("one chat across agents", () => {
  it("keeps the link, shows the group once by its newest listed session, and opens older ids there", () => {
    rememberSwitch(
      { sessionId: "claude-1", vendor: "claude" },
      { sessionId: "codex-1", vendor: "codex" },
      "2026-12-10T10:30:00.000Z",
    );
    const groups = readSwitches();
    expect(
      groupOf(groups, "codex-1")?.segments.map((segment) => segment.sessionId),
    ).toEqual(["claude-1", "codex-1"]);
    const all = [
      thread("claude-1", "claude"),
      thread("codex-1", "codex"),
      thread("other", "claude"),
    ];
    expect(withoutSwitched(all, groups).map((each) => each.id)).toEqual([
      "codex-1",
      "other",
    ]);
    expect(openedAs(groups, all, "claude-1")).toBe("codex-1");
    // Until the new session is listed, the old one stands for the chat.
    const notYet = [thread("claude-1", "claude")];
    expect(withoutSwitched(notYet, groups).map((each) => each.id)).toEqual([
      "claude-1",
    ]);
    expect(openedAs(groups, notYet, "claude-1")).toBe("claude-1");
    // Switching back adds to the same group.
    rememberSwitch(
      { sessionId: "codex-1", vendor: "codex" },
      { sessionId: "claude-1", vendor: "claude" },
      "2026-12-10T11:00:00.000Z",
    );
    const again = readSwitches();
    expect(again).toHaveLength(1);
    expect(withoutSwitched(all, again).map((each) => each.id)).toEqual([
      "claude-1",
      "other",
    ]);
  });

  it("adds up a switched chat's tokens and cost, and keeps the open agent's context", () => {
    const usage = (
      tokens: number,
      cost: number | null,
      used: number,
    ): ThreadDetail["usage"] => ({
      input: tokens,
      output: tokens,
      cacheRead: tokens,
      cacheWrite: 0,
      models: [`m${tokens}`],
      estimatedCostUsd: cost,
      pricesAsOf: "2026-12-11",
      turns: [],
      context: { used, window: 200_000, model: `m${tokens}` },
    });
    const parts = (codexCost: number | null) => [
      {
        detail: detail("claude-1", "claude", [], {
          usage: usage(10, 1, 50_000),
        }),
        vendor: "claude",
      },
      {
        detail: detail("codex-1", "codex", [], {
          usage: usage(5, codexCost, 8_000),
        }),
        vendor: "codex",
      },
    ];
    const merged = mergeDetails(parts(0.5), { id: "codex-1", vendor: "codex" });
    expect(merged.usage?.input).toBe(15);
    expect(merged.usage?.estimatedCostUsd).toBe(1.5);
    expect(merged.usage?.context?.used).toBe(8_000);
    // One session without a price: the total is unknown, not short.
    expect(
      mergeDetails(parts(null), { id: "codex-1", vendor: "codex" }).usage
        ?.estimatedCostUsd,
    ).toBeNull();
  });

  it("merges the sessions in time order, each message marked with its agent, and Harbor's lines keep their message", () => {
    const merged = mergeDetails(
      [
        {
          detail: detail(
            "claude-1",
            "claude",
            [
              msg("user", "fix the cart", "2026-12-10T10:00:00.000Z"),
              msg("agent", "Fixed.", "2026-12-10T10:01:00.000Z"),
              msg("user", "back to you", "2026-12-10T11:00:00.000Z"),
            ],
            { learned: [learning("Run tests", { messageIndex: 2 })] },
          ),
          vendor: "claude",
        },
        {
          detail: detail(
            "codex-1",
            "codex",
            [
              msg("user", "and the fee", "2026-12-10T10:30:00.000Z"),
              msg("agent", "Added.", null),
            ],
            { source: "snapshot" },
          ),
          vendor: "codex",
        },
      ],
      { id: "claude-1", vendor: "claude" },
    );
    expect(
      merged.messages.map((each) => `${each.vendor} ${each.text}`),
    ).toEqual([
      "claude fix the cart",
      "claude Fixed.",
      "codex and the fee",
      "codex Added.",
      "claude back to you",
    ]);
    expect(merged.learned?.[0]?.messageIndex).toBe(4);
    expect(merged.source).toBe("snapshot");
    const since = messagesSince(
      {
        id: "claude-1",
        segments: [
          { sessionId: "claude-1", vendor: "claude", at: "" },
          {
            sessionId: "codex-1",
            vendor: "codex",
            at: "2026-12-10T10:20:00.000Z",
          },
        ],
      },
      "claude",
      merged.messages,
    );
    expect(since.messages.map((each) => each.text)).toEqual([
      "and the fee",
      "Added.",
    ]);
  });
});

describe("the chat view of a switched chat", () => {
  const carried = switchPreface({
    messages: [msg("user", "fix the cart", null), msg("agent", "Fixed.", null)],
    from: "claude",
    learned: ["Run the cart tests."],
    folder: ["Use pnpm, never npm."],
    textLength: 0,
  });
  const messages = [
    msg("user", "fix the cart", "2026-12-10T10:00:00.000Z", "claude"),
    msg("agent", "Fixed.", "2026-12-10T10:01:00.000Z", "claude"),
    msg(
      "user",
      `${carried.preface}\n\nadd a test`,
      "2026-12-10T10:30:00.000Z",
      "codex",
    ),
    msg("agent", "Test added.", "2026-12-10T10:31:00.000Z", "codex"),
    msg("agent", "All green.", "2026-12-10T10:32:00.000Z", "codex"),
  ];
  const lines = chatLines(messages, []);

  it("marks the first reply of each turn with its agent, and nothing in a one-agent chat", () => {
    expect(agentMarks(lines)).toEqual([null, "claude", null, "codex", null]);
    expect(
      agentMarks(chatLines([msg("agent", "hi", null, "claude")], [])),
    ).toEqual([null]);
  });

  it("shows the divider with what was carried, the person's own words, and each agent's mark", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={thread("codex-1", "codex")}
          title="Cart"
          lines={lines}
          note={null}
          live={null}
          composer={{ disabledReason: null, hint: null, send: vi.fn() }}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.getByText(
        /carried over to Codex: all 2 messages, 2 of your rules ·/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("add a test")).toBeInTheDocument();
    expect(
      screen.queryByText(/Harbor moved this chat/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/carried_chat/)).not.toBeInTheDocument();
    // "See what was sent" opens the exact text the new agent got.
    fireEvent.click(screen.getByRole("button", { name: /See what was sent/ }));
    const sent = screen.getByLabelText("What Harbor sent");
    expect(sent.textContent).toBe(carried.preface);
    expect(sent.textContent).toContain("Me: fix the cart");
    expect(sent.textContent).toContain("- Use pnpm, never npm.");
    expect(
      [...document.querySelectorAll("[data-agent-mark]")].map((each) =>
        each.getAttribute("data-agent-mark"),
      ),
    ).toEqual(["claude", "codex"]);
  });

  it("the box names the agent the next message goes to", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={thread("claude-1", "claude")}
          lines={[]}
          note={null}
          live={null}
          composer={{
            disabledReason: null,
            hint: null,
            send: vi.fn(),
            vendor: "codex",
          }}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("textbox", { name: "Message Codex in shop…" }),
    ).toBeInTheDocument();
  });
});

describe("switching in an open chat", () => {
  const wrapper = ({
    children,
  }: {
    children: React.ReactNode;
  }): React.ReactElement => (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
  const claudeChat = detail(
    "claude-1",
    "claude",
    [
      msg("user", "fix the cart", "2026-12-10T10:00:00.000Z"),
      msg("agent", "Fixed.", "2026-12-10T10:01:00.000Z"),
    ],
    { learned: [learning("Run the cart tests.")] },
  );

  it("starts the new agent's own chat with the carried chat first, links it, then resumes it", async () => {
    window.localStorage.setItem(
      MARKS_KEY,
      JSON.stringify({
        names: { "claude-1": "Cart work" },
        pinned: ["claude-1"],
      }),
    );
    resetMarksForTests();
    const open = thread("claude-1", "claude");
    const { result, rerender } = renderHook(
      (props: { groups: ReturnType<typeof readSwitches> }) =>
        useAgentSwitch({
          groups: props.groups,
          threads: [open],
          open,
          openDetail: claudeChat,
          read: () => Promise.resolve(claudeChat),
          queryKey: ["t"],
          enabled: false,
        }),
      { wrapper, initialProps: { groups: readSwitches() } },
    );
    expect(result.current.target).toEqual({
      id: "claude-1",
      vendor: "claude",
      cwd: "/Users/me/shop",
      newChat: false,
    });
    // Picking the chat's own agent is no switch.
    let switched = true;
    act(() => {
      switched = result.current.pick("claude", "opus");
    });
    expect(switched).toBe(false);
    act(() => {
      switched = result.current.pick("codex", "gpt-6.2-sol");
    });
    expect(switched).toBe(true);
    const target = result.current.target;
    expect(target).toMatchObject({
      vendor: "codex",
      cwd: "/Users/me/shop",
      newChat: true,
    });
    expect(result.current.carried).toMatchObject({ messages: 2, rules: 2 });

    const send = vi.fn().mockResolvedValue(true);
    await act(async () => {
      await result.current.wrapSend(send)("add a test");
    });
    const [words, images, options] = send.mock.calls[0] as [
      string,
      unknown,
      { preface: string },
    ];
    expect(words).toBe("add a test");
    expect(images).toBeUndefined();
    expect(options.preface).toContain("Me: fix the cart");
    expect(options.preface).toContain("- Run the cart tests.");
    expect(options.preface).toContain("- Use pnpm, never npm.");
    expect(splitSwitched(`${options.preface}add a test`)?.rest).toBe(
      "add a test",
    );

    // Another chat's answer ending first is not the switch's.
    expect(result.current.onDone("other-1", "other-1")).toBeNull();
    expect(result.current.pending).not.toBeNull();
    let done: ReturnType<typeof result.current.onDone> = null;
    act(() => {
      done = result.current.onDone("codex-thread-9", target?.id ?? "");
    });
    expect(done).toEqual({
      sessionId: "codex-thread-9",
      model: "gpt-6.2-sol",
      isNew: true,
    });
    // The pin and name you gave the chat stay on it under Codex's session.
    const marks = parseMarks(window.localStorage.getItem(MARKS_KEY));
    expect(marks.pinned).toContain("codex-thread-9");
    expect(marks.names["codex-thread-9"]).toBe("Cart work");
    expect(result.current.pending).toBeNull();
    // A run that was no switch says nothing.
    expect(
      result.current.onDone("codex-thread-9", target?.id ?? ""),
    ).toBeNull();

    // From now on the chat's messages go to Codex's own chat, resumed.
    rerender({ groups: readSwitches() });
    expect(result.current.target).toEqual({
      id: "codex-thread-9",
      vendor: "codex",
      cwd: "/Users/me/shop",
      newChat: false,
    });

    // Switching back resumes Claude Code's own chat with what happened since.
    act(() => {
      result.current.pick("claude", null);
    });
    expect(result.current.target).toEqual({
      id: "claude-1",
      vendor: "claude",
      cwd: "/Users/me/shop",
      newChat: false,
    });
    expect(result.current.pending).toMatchObject({
      vendor: "claude",
      back: true,
    });
    const back = vi.fn().mockResolvedValue(true);
    await act(async () => {
      await result.current.wrapSend(back)("thanks");
    });
    const backPreface = (
      back.mock.calls[0] as [string, unknown, { preface: string }]
    )[2].preface;
    expect(backPreface).toContain(
      "Harbor moved this chat back to you from Codex.",
    );
    act(() => {
      done = result.current.onDone("claude-1", "claude-1");
    });
    expect(done).toMatchObject({ sessionId: "claude-1", isNew: false });
    expect(
      groupOf(readSwitches(), "claude-1")?.segments.map((each) => each.vendor),
    ).toEqual(["claude", "codex", "claude"]);
  });

  it("a send that did not start links nothing, and cancel drops the switch", async () => {
    const open = thread("claude-1", "claude");
    const { result } = renderHook(
      () =>
        useAgentSwitch({
          groups: [],
          threads: [open],
          open,
          openDetail: claudeChat,
          read: () => Promise.resolve(claudeChat),
          queryKey: ["t"],
          enabled: false,
        }),
      { wrapper },
    );
    act(() => {
      result.current.pick("codex", null);
    });
    await act(async () => {
      await result.current.wrapSend(vi.fn().mockResolvedValue(false))("words");
    });
    expect(result.current.onDone("x", "x")).toBeNull();
    expect(readSwitches()).toEqual([]);
    act(() => result.current.cancel());
    expect(result.current.pending).toBeNull();
    expect(result.current.target?.vendor).toBe("claude");
  });
});
