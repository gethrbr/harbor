// A page that lost the answer the app still runs (a reload, Cmd+R, a renderer
// crash) shows it again, and a message sent into it waits in line instead of
// failing with "still answering".
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { usePendingApprovals } from "./approvals-store";
import { ReplyBox } from "./composer";
import type { ThreadRunEvent, ThreadRunning } from "./model";
import { LiveAnswer } from "./thread-view";
import {
  HANDOVER_MS,
  resetRuns,
  type RunTarget,
  stillAnswering,
  useRunningThreads,
  useThreadRun,
} from "./use-thread-run";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as Record<string, unknown>[],
  running: null as unknown,
  asked: [] as string[],
  /** What each send answers, in order; the rest start a run. */
  replies: [] as unknown[],
  /** The chats the app says it runs an answer in (`threadsRunning`). */
  list: [] as unknown[],
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: Record<string, unknown>) => {
      bridge.sent.push(request);
      const reply = bridge.replies.shift() ?? {
        ok: true,
        runId: `sent-${bridge.sent.length}`,
      };
      return Promise.resolve(reply);
    },
    stopThread: () => Promise.resolve({ ok: true }),
    threadsRunning: () => Promise.resolve(bridge.list),
    threadRunning: (threadId: string) => {
      bridge.asked.push(threadId);
      return Promise.resolve(bridge.running);
    },
    onThreadEvent: (listener: (event: unknown) => void) => {
      bridge.listeners.push(listener);
      return () => undefined;
    },
  }),
}));

function emit(event: ThreadRunEvent): void {
  act(() => {
    for (const listener of bridge.listeners) listener(event);
  });
}

const chat: RunTarget = {
  id: "a",
  vendor: "claude",
  cwd: "/w",
  newChat: false,
};

const STARTED = new Date(Date.now() - 90_000).toISOString();

const live = (more: Partial<ThreadRunning> = {}): ThreadRunning => ({
  runId: "r9",
  vendor: "claude",
  startedAt: STARTED,
  text: "fix the cart",
  mode: "edits",
  model: "opus",
  effort: null,
  events: [
    { runId: "r9", threadId: "a", kind: "text", text: "Looking at the cart." },
    {
      runId: "r9",
      threadId: "a",
      kind: "tool",
      name: "Read",
      detail: "src/cart.ts",
    },
  ],
  ...more,
});

/** The box and the live answer, as the chat column draws them. */
function Chat({ onDone }: { onDone: () => void }): React.ReactElement {
  const { run, send, stop, queue } = useThreadRun(
    chat,
    "edits",
    "opus",
    onDone,
  );
  return (
    <>
      {run && <LiveAnswer run={run} agent="Claude Code" threadId="a" />}
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send to Claude Code"
        hint={null}
        busy={run?.running ?? false}
        agent="Claude Code"
        queue={queue}
        onSubmit={(text) => send(text)}
        onStop={stop}
      />
    </>
  );
}

/** The page's words as one line: streamed words are drawn a word at a time. */
const shown = (): string =>
  (document.body.textContent ?? "").replace(/\s+/g, " ");

beforeEach(() => {
  resetRuns();
  bridge.listeners.length = 0;
  bridge.sent.length = 0;
  bridge.asked.length = 0;
  bridge.replies.length = 0;
  bridge.running = null;
  bridge.list = [];
});

describe("a chat whose answer the app still runs", () => {
  it("shows it on open as if the page had sent it: Stop, the reply so far, and its time", async () => {
    bridge.running = live();
    const onDone = vi.fn();
    render(<Chat onDone={onDone} />);
    expect(await screen.findByRole("button", { name: "Stop" })).toBeEnabled();
    expect(screen.getByText("fix the cart")).toBeInTheDocument();
    expect(shown()).toContain("Looking at the cart.");
    expect(bridge.asked).toEqual(["a"]);

    // It goes on streaming, and its end reads the chat again.
    emit({ runId: "r9", threadId: "a", kind: "text", text: " Fixed it." });
    expect(shown()).toContain("Fixed it.");
    emit({ runId: "r9", threadId: "a", kind: "done", ok: true });
    expect(onDone).toHaveBeenCalledWith("a", "a");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("counts the answer's time from when it was sent, not from the reload", async () => {
    bridge.running = live();
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await waitFor(() => expect(result.current.run?.running).toBe(true));
    expect(result.current.run?.sentAt).toBe(STARTED);
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "Looking at the cart." },
      { kind: "tool", name: "Read", detail: "src/cart.ts" },
    ]);
  });

  it("brings back an approval card that was waiting, once", async () => {
    const ask = {
      approvalId: "ap1",
      tool: "Bash",
      action: "run" as const,
      detail: "npm test",
      note: null,
      body: null,
      diff: null,
      file: null,
    };
    const card: ThreadRunEvent = {
      runId: "r9",
      threadId: "a",
      kind: "approval",
      approval: ask as never,
    };
    bridge.running = live({ events: [card] });
    const cards = renderHook(() => usePendingApprovals("a"));
    // The card also came live to this page before it asked.
    emit(card);
    renderHook(() => useThreadRun(chat, "ask", null, () => undefined));
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    cards.rerender();
    expect(cards.result.current).toHaveLength(1);
  });

  it("asks nothing for a chat with no answer running, and shows Send", async () => {
    render(<Chat onDone={() => undefined} />);
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("asks nothing for a new chat", () => {
    renderHook(() =>
      useThreadRun({ ...chat, newChat: true }, "ask", null, () => undefined),
    );
    expect(bridge.asked).toEqual([]);
  });
});

describe("a send that meets 'still answering'", () => {
  it("knows the app's words for it, for every agent", () => {
    expect(stillAnswering("Claude Code is still answering in this chat.")).toBe(
      true,
    );
    expect(stillAnswering("Codex is still answering in this chat.")).toBe(true);
    expect(stillAnswering("Claude Code could not start: ENOENT")).toBe(false);
  });

  it("waits first in line with no error, shows the running answer, and goes when it ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = renderHook(() =>
        useThreadRun(chat, "edits", "opus", () => undefined),
      );
      await act(async () => {
        await Promise.resolve();
      });
      // The page did not know the run when it opened; it started since (a race).
      bridge.running = live();
      bridge.replies.push({
        ok: false,
        error: "Claude Code is still answering in this chat.",
      });
      let taken = false;
      await act(async () => {
        taken = await result.current.send("and the tests");
      });
      expect(taken).toBe(true);
      expect(result.current.run?.error).toBeNull();
      expect(result.current.run?.running).toBe(true);
      expect(result.current.run?.prompt).toBe("fix the cart");
      expect(result.current.queue?.items.map((item) => item.text)).toEqual([
        "and the tests",
      ]);

      emit({ runId: "r9", threadId: "a", kind: "done", ok: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HANDOVER_MS + 10);
      });
      expect(bridge.sent.at(-1)).toMatchObject({
        id: "a",
        text: "and the tests",
        mode: "edits",
        model: "opus",
      });
      expect(result.current.queue).toBeNull();
      expect(result.current.run?.prompt).toBe("and the tests");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends at once when the answer ended before the page could rejoin it", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    bridge.replies.push({
      ok: false,
      error: "Claude Code is still answering in this chat.",
    });
    await act(async () => {
      await result.current.send("next");
    });
    await waitFor(() => expect(bridge.sent).toHaveLength(2));
    expect(bridge.sent[1]).toMatchObject({ text: "next" });
    expect(result.current.run?.error).toBeNull();
    expect(result.current.queue).toBeNull();
  });

  it("sends once while the page is still asking for the running answer, and waits in line for it", async () => {
    let answer: (running: ThreadRunning) => void = () => undefined;
    // The page opened the chat and asks for its running answer; the app is slow to say.
    bridge.running = new Promise<ThreadRunning>((resolve) => {
      answer = resolve;
    });
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "opus", () => undefined),
    );
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    for (let each = 0; each < 20; each += 1) {
      bridge.replies.push({
        ok: false,
        error: "Claude Code is still answering in this chat.",
      });
    }
    await act(async () => {
      await result.current.send("and the tests");
    });
    await act(async () => {
      answer(live());
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.run?.running).toBe(true));
    expect(bridge.sent).toHaveLength(1);
    expect(result.current.run?.prompt).toBe("fix the cart");
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "and the tests",
    ]);
    expect(result.current.queue?.paused).toBeNull();
  });
});

describe("a new chat's first answer, open under the agent's own id", () => {
  it("ends on the New chat page too when the chat under Codex's id hears the end first", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const draftDone = vi.fn();
    const sent = renderHook(() =>
      useThreadRun(draft, "edits", null, draftDone),
    );
    await act(async () => {
      await sent.result.current.send("start");
    });
    emit({
      runId: "sent-1",
      threadId: "draft",
      kind: "session",
      sessionId: "cx-1",
    });
    // The list shows the chat under Codex's id: opened there, the app hands the
    // run over under that id, and says each event under both.
    bridge.running = live({
      runId: "sent-1",
      vendor: "codex",
      text: "start",
      events: [
        { runId: "sent-1", threadId: "cx-1", kind: "text", text: "On it." },
      ],
    });
    const opened = renderHook(() =>
      useThreadRun(
        { id: "cx-1", vendor: "codex", cwd: "/w", newChat: false },
        "edits",
        null,
        () => undefined,
      ),
    );
    await waitFor(() => expect(opened.result.current.run?.running).toBe(true));
    // The page there hears the end first (the sender's waits for the turn's checkpoint).
    emit({ runId: "sent-1", threadId: "cx-1", kind: "done", ok: true });
    emit({ runId: "sent-1", threadId: "draft", kind: "done", ok: true });
    expect(opened.result.current.run?.running).toBe(false);
    expect(sent.result.current.run?.running).toBe(false);
    await waitFor(() =>
      expect(draftDone).toHaveBeenCalledWith("cx-1", "draft"),
    );
  });

  it("keeps what you sent under Codex's id when the New chat page's line moves there too", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const draft: RunTarget = {
        id: "draft",
        vendor: "codex",
        cwd: "/w",
        newChat: true,
      };
      const sent = renderHook(() =>
        useThreadRun(draft, "edits", null, () => undefined),
      );
      await act(async () => {
        await sent.result.current.send("start");
      });
      emit({
        runId: "sent-1",
        threadId: "draft",
        kind: "session",
        sessionId: "cx-1",
      });
      // One more on the New chat page while it answers.
      await act(async () => {
        await sent.result.current.send("from the new chat page");
      });
      bridge.running = live({
        runId: "sent-1",
        vendor: "codex",
        text: "start",
        events: [],
      });
      const opened = renderHook(() =>
        useThreadRun(
          { id: "cx-1", vendor: "codex", cwd: "/w", newChat: false },
          "edits",
          null,
          () => undefined,
        ),
      );
      await waitFor(() =>
        expect(opened.result.current.run?.running).toBe(true),
      );
      // And one in the chat itself, open from the list.
      await act(async () => {
        await opened.result.current.send("from the chat");
      });
      emit({ runId: "sent-1", threadId: "cx-1", kind: "done", ok: true });
      emit({ runId: "sent-1", threadId: "draft", kind: "done", ok: true });
      expect(
        opened.result.current.queue?.items.map((item) => item.text),
      ).toEqual(["from the new chat page", "from the chat"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HANDOVER_MS + 10);
      });
      expect(bridge.sent.at(-1)).toMatchObject({
        id: "cx-1",
        text: "from the new chat page",
      });
      expect(bridge.sent).toHaveLength(2);
      // The rest waits for that answer, not paused.
      expect(
        opened.result.current.queue?.items.map((item) => item.text),
      ).toEqual(["from the chat"]);
      expect(opened.result.current.queue?.paused).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an answer the app took after the page last asked", () => {
  // The send waited for the answer before it to exit (a background command kept
  // that agent alive), so the chat asked while nothing ran yet and then showed
  // no answer while its agent worked.
  it("shows when you come back to the window, with the reply so far", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    expect(result.current.run).toBeNull();
    bridge.running = live();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.run?.running).toBe(true));
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "Looking at the cart." },
      { kind: "tool", name: "Read", detail: "src/cart.ts" },
    ]);
    // Its end reaches the page too.
    emit({ runId: "r9", threadId: "a", kind: "done", ok: true });
    expect(result.current.run?.running).toBe(false);
  });

  it("shows when the window is visible again", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    bridge.running = live();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(result.current.run?.running).toBe(true));
    expect(result.current.run?.prompt).toBe("fix the cart");
  });

  it("shows when the chat is read again", async () => {
    const { result, rerender } = renderHook(
      ({ readAt }: { readAt: number }) =>
        useThreadRun(chat, "ask", null, () => undefined, null, readAt),
      { initialProps: { readAt: 1 } },
    );
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    bridge.running = live();
    rerender({ readAt: 2 });
    await waitFor(() => expect(result.current.run?.running).toBe(true));
  });

  it("asks nothing more while the page shows the answer", async () => {
    bridge.running = live();
    const { result, rerender } = renderHook(
      ({ readAt }: { readAt: number }) =>
        useThreadRun(chat, "ask", null, () => undefined, null, readAt),
      { initialProps: { readAt: 1 } },
    );
    await waitFor(() => expect(result.current.run?.running).toBe(true));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    rerender({ readAt: 2 });
    expect(bridge.asked).toEqual(["a"]);
  });
});

describe("a turn the agent takes by itself after its answer ended", () => {
  it("shows as running when its first words come, with no message of yours", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await waitFor(() => expect(bridge.asked).toEqual(["a"]));
    await act(async () => {
      await result.current.send("watch CI");
    });
    emit({ runId: "sent-1", threadId: "a", kind: "done", ok: true });
    expect(result.current.run?.running).toBe(false);

    // A background command finished and the agent went on: a run the page did not start.
    bridge.running = live({
      runId: "own-1",
      text: "",
      own: true,
      events: [
        { runId: "own-1", threadId: "a", kind: "text", text: "CI is green." },
      ],
    });
    emit({ runId: "own-1", threadId: "a", kind: "text", text: "CI is green." });
    await waitFor(() => expect(result.current.run?.running).toBe(true));
    expect(result.current.run?.own).toBe(true);
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "CI is green." },
    ]);
    emit({ runId: "own-1", threadId: "a", kind: "done", ok: true });
    expect(result.current.run?.running).toBe(false);
  });

  it("says so in place of your message", async () => {
    render(
      <LiveAnswer
        run={{
          prompt: "",
          sentAt: new Date().toISOString(),
          parts: [{ kind: "text", text: "CI is green." }],
          running: true,
          error: null,
          own: true,
        }}
        agent="Claude Code"
      />,
    );
    expect(shown()).toContain(
      "Claude Code went on by itself: something it started in the background finished.",
    );
  });
});

describe("the list after the page lost its runs (a reload, the window opened again)", () => {
  it("marks every chat the app runs an answer in as running", async () => {
    bridge.list = [{ threadId: "a", vendor: "claude", cwd: "/w" }];
    bridge.running = live();
    const { result } = renderHook(() => useRunningThreads());
    await waitFor(() => expect(result.current.has("a")).toBe(true));
  });

  it("asks again when you come back to the window", async () => {
    const { result } = renderHook(() => useRunningThreads());
    await waitFor(() => expect(bridge.asked).toEqual([]));
    bridge.list = [{ threadId: "a", vendor: "claude", cwd: "/w" }];
    bridge.running = live();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.has("a")).toBe(true));
  });
});
