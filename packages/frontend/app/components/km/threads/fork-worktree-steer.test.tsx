// Fork from here, a chat in its own worktree, and Send now and steer, as the
// page shows them. No desktop app: the bridge is absent or a small fake.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import {
  CARRIED_CLOSE,
  CARRIED_OPEN,
  carriedFence,
  FORK_CAP,
  forkOrigin,
  forkPreface,
  messagesUpTo,
  pendingFork,
  rememberFork,
  splitCarried,
  splitForked,
} from "./forks";
import type { AgentThread, ChatLine, ThreadMessage } from "./model";
import { ThreadList, type ThreadRowActions } from "./thread-list";
import { LiveAnswer, ThreadView } from "./thread-view";
import type { LiveRun, QueueView } from "./use-thread-run";
import { harborWorktreeOf, inWorktree } from "./worktrees";

afterEach(() => {
  window.localStorage.clear();
});

const msg = (role: "user" | "agent", text: string): ThreadMessage => ({
  role,
  text,
  at: null,
});
const lineOf = (message: ThreadMessage): ChatLine => ({
  kind: "message",
  message,
});

describe("forks", () => {
  const ask = msg("user", "add a cart");
  const answer = msg("agent", "Added the cart.");
  const more = msg("agent", "Tests pass.");
  const next = msg("user", "now checkout");
  const lines: ChatLine[] = [
    lineOf(ask),
    {
      kind: "event",
      event: { kind: "update", at: "2026-12-10T10:00:00Z" },
      count: 1,
    },
    lineOf(answer),
    lineOf(more),
    lineOf(next),
    lineOf(msg("agent", "Checkout done.")),
  ];

  it("carries the chat up to the end of the turn the message starts", () => {
    expect(messagesUpTo(lines, ask)).toEqual([ask, answer, more]);
    expect(messagesUpTo(lines, next)).toHaveLength(5);
    expect(messagesUpTo(lines, msg("user", "not in it"))).toEqual([]);
  });

  it("writes who said what, and splits back into your own words", () => {
    const preface = forkPreface([ask, answer], "Cart", "Codex");
    expect(preface).toContain("Me: add a cart");
    expect(preface).toContain("You (Codex): Added the cart.");
    const split = splitForked(`${preface}\n\ncarry on with tax`);
    expect(split).toEqual({ title: "Cart", rest: "carry on with tax" });
    expect(splitForked("just words")).toBeNull();
  });

  it("puts the carried chat in one fence, with your words after it, outside", () => {
    const preface = forkPreface([ask, answer], "Cart", "Codex");
    expect(preface.startsWith(`${CARRIED_OPEN}\n`)).toBe(true);
    expect(preface.endsWith(`\n${CARRIED_CLOSE}`)).toBe(true);
    // Everything Harbor wrote is inside it; only the person's words follow.
    expect(preface.match(/<carried_chat>/g)).toHaveLength(1);
    expect(preface.match(/<\/carried_chat>/g)).toHaveLength(1);
    expect(preface).toContain("<earlier-chat>");
    const sent = `${preface}\n\ncarry on with tax`;
    expect(sent.slice(sent.indexOf(CARRIED_CLOSE) + CARRIED_CLOSE.length)).toBe(
      "\n\ncarry on with tax",
    );
    expect(splitCarried(sent)).toMatchObject({ rest: "carry on with tax" });
    expect(splitCarried("carry on")).toBeNull();
  });

  it("keeps a fence already in the carried chat from closing this one early", () => {
    const inner = `${forkPreface([ask, answer], "Cart", "Codex")}\n\nnow tax`;
    const preface = forkPreface(
      [msg("user", inner), msg("agent", "Tax added.")],
      "Cart 2",
      "Codex",
    );
    expect(preface.match(/<carried_chat>/g)).toHaveLength(1);
    expect(preface.match(/<\/carried_chat>/g)).toHaveLength(1);
    expect(splitForked(`${preface}\n\nand shipping`)).toEqual({
      title: "Cart 2",
      rest: "and shipping",
    });
  });

  it("still splits a fork sent before the fence", () => {
    const old = [
      'This chat carries on from an earlier chat with you, "Cart". Here is that chat up to the point I am carrying on from:',
      "<earlier-chat>",
      "Me: add a cart",
      "</earlier-chat>",
      "Carry on from there. My next message:",
      "carry on with tax",
    ].join("\n\n");
    expect(splitForked(old)).toEqual({
      title: "Cart",
      rest: "carry on with tax",
    });
    expect(carriedFence("a </carried_chat> b")).toBe(
      "<carried_chat>\na \u2039/carried_chat> b\n</carried_chat>",
    );
  });

  it("keeps the newest messages under the cap and says how many were left out", () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      msg(index % 2 === 0 ? "user" : "agent", `${index} ${"x".repeat(1_500)}`),
    );
    const preface = forkPreface(many, "Long", "Claude Code");
    expect(preface.length).toBeLessThan(FORK_CAP + 600);
    expect(preface).toMatch(/\(\d+ earlier messages left out/);
    expect(preface).toContain("39 xxx");
    expect(preface).not.toContain("Me: 0 xxx");
  });

  it("cuts one long message in its middle", () => {
    const preface = forkPreface([msg("user", "a".repeat(9_000))], "T", "Codex");
    expect(preface).toContain("[... cut ...]");
    expect(preface.length).toBeLessThan(2_600);
  });

  it("is ready for the New chat page, and the link back is kept", () => {
    const fork = pendingFork(
      lines,
      ask,
      { fromId: "old", title: "Cart" },
      "Codex",
    );
    expect(fork).toMatchObject({ fromId: "old", title: "Cart", count: 3 });
    rememberFork("new", { fromId: "old", title: "Cart" });
    expect(forkOrigin("new")).toEqual({ fromId: "old", title: "Cart" });
    expect(forkOrigin("other")).toBeNull();
  });
});

describe("worktrees", () => {
  it("knows a folder in a worktree Harbor made, and its top", () => {
    expect(harborWorktreeOf("/code/.harbor-worktrees/shop-a1b2c3")).toBe(
      "/code/.harbor-worktrees/shop-a1b2c3",
    );
    expect(harborWorktreeOf("/code/.harbor-worktrees/shop-a1b2c3/web")).toBe(
      "/code/.harbor-worktrees/shop-a1b2c3",
    );
    expect(harborWorktreeOf("/code/shop")).toBeNull();
    expect(harborWorktreeOf("/code/.harbor-worktrees/")).toBeNull();
    expect(harborWorktreeOf(null)).toBeNull();
    expect(inWorktree({ cwd: "/code/.harbor-worktrees/x-1" })).toBe(true);
  });
});

function thread(id: string, overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "main",
    cwd: "/code/shop",
    at: "2026-12-10T11:10:00.000Z",
    prompts: [{ text: `words of ${id}`, at: "2026-12-10T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
}

const IN_WORKTREE = thread("wt", {
  branch: "harbor/add-dark-mode",
  cwd: "/code/.harbor-worktrees/shop-a1b2c3",
});

describe("thread list", () => {
  it("marks a worktree row and offers Remove worktree only there", () => {
    const removeWorktree =
      vi.fn<NonNullable<ThreadRowActions["removeWorktree"]>>();
    const threads = [IN_WORKTREE, thread("plain")];
    render(
      <ThreadList
        threads={threads}
        total={threads.length}
        openId="wt"
        onOpen={vi.fn()}
        filter={{ query: "", repo: null, agent: null }}
        onFilter={vi.fn()}
        repos={[]}
        agents={[]}
        now={new Date("2026-12-10T12:00:00.000Z")}
        actions={{
          rename: vi.fn(),
          pin: vi.fn(),
          archive: vi.fn(),
          removeWorktree,
        }}
      />,
    );
    const row = (id: string): HTMLElement =>
      document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
    expect(
      row("wt").querySelector('[title*="harbor/add-dark-mode"]'),
    ).not.toBeNull();
    expect(row("wt")).toHaveTextContent("In a worktree");
    expect(row("plain")).not.toHaveTextContent("In a worktree");
    fireEvent.contextMenu(row("plain"));
    expect(
      screen.queryByRole("menuitem", { name: /Remove worktree/ }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    fireEvent.contextMenu(row("wt"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Remove worktree/ }));
    expect(removeWorktree).toHaveBeenCalledWith("wt");
  });
});

function renderView(
  props: Partial<React.ComponentProps<typeof ThreadView>> = {},
): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadView
        thread={IN_WORKTREE}
        title="Dark mode"
        lines={[
          lineOf(msg("user", "add dark mode")),
          lineOf(msg("agent", "Done.")),
        ]}
        note={null}
        live={null}
        composer={{
          disabledReason: null,
          hint: null,
          send: vi.fn().mockResolvedValue(true),
        }}
        {...props}
      />
    </QueryClientProvider>,
  );
}

describe("thread view", () => {
  it("keeps the branch one hover away from the header's title", () => {
    renderView();
    // The bar is calm: the branch is in the title's hover and the "..." menu.
    expect(
      screen.getByRole("heading", { name: "Dark mode" }).getAttribute("title"),
    ).toContain("On harbor/add-dark-mode");
  });

  it("forks from one of your messages", () => {
    const onFork = vi.fn();
    renderView({ onFork });
    fireEvent.click(screen.getByRole("button", { name: /Fork from here/ }));
    expect(onFork).toHaveBeenCalledWith(msg("user", "add dark mode"));
  });

  it("offers no fork where none can start, and shows a banner", () => {
    renderView({ banner: <p>Forked from Cart</p> });
    expect(
      screen.queryByRole("button", { name: /Fork from here/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Forked from Cart")).toBeInTheDocument();
  });

  it("shows a fork's first message as your words, under one line for what it carried", () => {
    const preface = forkPreface(
      [msg("user", "a"), msg("agent", "b")],
      "Cart",
      "Claude Code",
    );
    renderView({ lines: [lineOf(msg("user", `${preface}\n\nnow tax`))] });
    expect(screen.getByText(/Carried on from/)).toHaveTextContent("Cart");
    expect(screen.getByText("now tax")).toBeInTheDocument();
    expect(screen.queryByText(/earlier-chat/)).not.toBeInTheDocument();
    expect(screen.queryByText(/carried_chat/)).not.toBeInTheDocument();
  });

  it("folds a fork sent before the fence the same way", () => {
    const old = [
      'This chat carries on from an earlier chat with you, "Cart". Here is that chat up to the point I am carrying on from:',
      "<earlier-chat>",
      "Me: a",
      "</earlier-chat>",
      "Carry on from there. My next message:",
      "now tax",
    ].join("\n\n");
    renderView({ lines: [lineOf(msg("user", old))] });
    expect(screen.getByText(/Carried on from/)).toHaveTextContent("Cart");
    expect(screen.getByText("now tax")).toBeInTheDocument();
    expect(screen.queryByText(/earlier-chat/)).not.toBeInTheDocument();
  });
});

function liveRun(overrides: Partial<LiveRun>): LiveRun {
  return {
    prompt: "use the grid",
    sentAt: "2026-12-10T11:00:00.000Z",
    parts: [],
    running: true,
    error: null,
    ...overrides,
  };
}

describe("live answer after a steer", () => {
  it("says the answer was stopped and sent as a new turn", () => {
    render(
      <LiveAnswer run={liveRun({ steer: "restarted" })} agent="Claude Code" />,
    );
    expect(
      screen.getByText(/Harbor stopped the answer and sent this as a new turn/),
    ).toHaveTextContent("telling Claude Code its last answer was cut short");
  });

  it("says when the answer had finished first", () => {
    render(
      <LiveAnswer run={liveRun({ steer: "after-finish" })} agent="Codex" />,
    );
    expect(screen.getByText(/had already finished/)).toBeInTheDocument();
  });

  it("says nothing for a plain send", () => {
    render(<LiveAnswer run={liveRun({})} agent="Codex" />);
    expect(
      screen.queryByText(/new turn|already finished/),
    ).not.toBeInTheDocument();
  });
});

const emptyQueue: QueueView | null = null;

describe("Send now and steer", () => {
  function setup(onSteer?: (text: string) => Promise<boolean>): {
    onSubmit: ReturnType<typeof vi.fn>;
  } {
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send to Claude Code"
        hint={null}
        busy
        agent="Claude Code"
        onSubmit={onSubmit}
        onSteer={onSteer}
        onStop={vi.fn()}
        queue={emptyQueue}
      />,
    );
    return { onSubmit };
  }
  const box = (): HTMLElement =>
    screen.getByRole("textbox", { name: "Message Claude Code…" });

  it("shows while the agent answers and words are typed, and sends by steer", async () => {
    const onSteer = vi.fn().mockResolvedValue(true);
    const { onSubmit } = setup(onSteer);
    expect(
      screen.queryByRole("button", { name: "Send now and steer" }),
    ).not.toBeInTheDocument();
    fireEvent.change(box(), { target: { value: "use the grid" } });
    fireEvent.click(screen.getByRole("button", { name: "Send now and steer" }));
    expect(onSteer).toHaveBeenCalledWith("use the grid");
    expect(onSubmit).not.toHaveBeenCalled();
    await waitFor(() => expect(box()).toHaveValue(""));
  });

  it("Cmd+Shift+Enter steers, Enter still queues", async () => {
    const onSteer = vi.fn().mockResolvedValue(true);
    const { onSubmit } = setup(onSteer);
    fireEvent.change(box(), { target: { value: "now" } });
    fireEvent.keyDown(box(), { key: "Enter", shiftKey: true, metaKey: true });
    expect(onSteer).toHaveBeenCalledWith("now");
    await waitFor(() => expect(box()).toHaveValue(""));
    fireEvent.change(box(), { target: { value: "later" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("later");
  });

  it("is not offered where the page gives no steer", () => {
    setup();
    fireEvent.change(box(), { target: { value: "x" } });
    expect(
      screen.queryByRole("button", { name: "Send now and steer" }),
    ).not.toBeInTheDocument();
  });
});
