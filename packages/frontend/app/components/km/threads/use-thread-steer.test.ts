// "Send now and steer", a fork's carried chat, and a new chat in a worktree,
// as the run hook sends them. The desktop app is a fake that records sends.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadRunEvent } from "./model";
import {
  resetRuns,
  type RunTarget,
  STEER_NOTE,
  useThreadRun,
} from "./use-thread-run";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as Record<string, unknown>[],
  stops: [] as string[],
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: Record<string, unknown>) => {
      bridge.sent.push(request);
      return Promise.resolve({ ok: true, runId: `r${bridge.sent.length}` });
    },
    stopThread: (id: string) => {
      bridge.stops.push(id);
      return Promise.resolve({ ok: true });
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

/** Lets the queued send's promise chain run. */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const chat: RunTarget = {
  id: "a",
  vendor: "claude",
  cwd: "/w",
  newChat: false,
};

describe("steer", () => {
  beforeEach(() => {
    resetRuns();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
    bridge.stops.length = 0;
  });

  it("stops the answer and sends the words next, with the note, and says it restarted", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("build the page"));
    await act(() => result.current.steer("use the grid instead"));
    // The answer is stopped first; nothing is sent until it has.
    expect(bridge.stops).toEqual(["a"]);
    expect(bridge.sent).toHaveLength(1);
    emit({
      runId: "r1",
      threadId: "a",
      kind: "done",
      ok: false,
      error: "Stopped.",
    });
    await settle();
    expect(bridge.sent).toHaveLength(2);
    expect(bridge.sent[1]).toMatchObject({
      id: "a",
      mode: "edits",
      text: `${STEER_NOTE}\n\nuse the grid instead`,
    });
    expect(result.current.run).toMatchObject({
      prompt: "use the grid instead",
      steer: "restarted",
      running: true,
    });
    // The queue it went through is empty again.
    expect(result.current.queue).toBeNull();
  });

  it("says so and adds no note when the answer had ended before the stop", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("one"));
    await act(() => result.current.steer("two"));
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    await settle();
    expect(bridge.sent[1]).toMatchObject({ text: "two" });
    expect(result.current.run).toMatchObject({ steer: "after-finish" });
  });

  it("is a plain send when nothing runs", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.steer("hello"));
    expect(bridge.stops).toEqual([]);
    expect(bridge.sent[0]).toMatchObject({ text: "hello" });
    expect(result.current.run?.steer).toBeUndefined();
  });

  it("goes before messages already waiting", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("one"));
    await act(() => result.current.send("queued"));
    await act(() => result.current.steer("now"));
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "now",
      "queued",
    ]);
    emit({
      runId: "r1",
      threadId: "a",
      kind: "done",
      ok: false,
      error: "Stopped.",
    });
    await settle();
    expect(bridge.sent[1]).toMatchObject({ text: `${STEER_NOTE}\n\nnow` });
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "queued",
    ]);
  });
});

describe("send options", () => {
  beforeEach(() => {
    resetRuns();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
  });

  it("sends a fork's carried chat before the words, and shows only the words", async () => {
    const draft: RunTarget = {
      id: "n",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    await act(() =>
      result.current.send("carry on", [], { preface: "EARLIER CHAT" }),
    );
    expect(bridge.sent[0]).toMatchObject({ text: "EARLIER CHAT\n\ncarry on" });
    expect(result.current.run).toMatchObject({
      prompt: "carry on",
      sentText: "EARLIER CHAT\n\ncarry on",
    });
  });

  it("runs a new chat in its worktree, and later messages queue for the same folder", async () => {
    const draft: RunTarget = {
      id: "n",
      vendor: "claude",
      cwd: "/repo",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    await act(() =>
      result.current.send("first", [], { cwd: "/.harbor-worktrees/repo-1" }),
    );
    expect(bridge.sent[0]).toMatchObject({ cwd: "/.harbor-worktrees/repo-1" });
    await act(() => result.current.send("second"));
    emit({ runId: "r1", threadId: "n", kind: "session", sessionId: "n" });
    emit({
      runId: "r1",
      threadId: "n",
      kind: "done",
      ok: false,
      error: "Stopped.",
    });
    act(() => result.current.queue?.resume());
    await settle();
    // The queue moved to the chat's own id; its folder is the worktree.
    expect(bridge.sent.at(-1)).toMatchObject({
      text: "second",
      cwd: "/.harbor-worktrees/repo-1",
    });
  });
});
