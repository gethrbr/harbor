import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadRunEvent } from "./model";
import { STALL_AFTER_TOOL_MS, STALL_MS, stalledFor, stallLine } from "./stall";
import { StallLine } from "./stall-line";
import {
  type LiveRun,
  resetRuns,
  type RunTarget,
  useThreadRun,
} from "./use-thread-run";

describe("whether a run may be stuck", () => {
  const at = (more: Partial<Parameters<typeof stalledFor>[0]>) =>
    stalledFor({
      running: true,
      heardAt: 0,
      now: STALL_MS,
      waitingOnYou: false,
      lastPart: "text",
      ...more,
    });

  it("says so after 90 seconds with no output, and how long", () => {
    expect(at({ now: STALL_MS - 1 })).toBeNull();
    expect(at({})).toBe(STALL_MS);
    expect(at({ lastPart: null })).toBe(STALL_MS);
    expect(stallLine(STALL_MS)).toBe(
      "No output for 2 minutes. It may be stuck.",
    );
    expect(stallLine(60_000)).toBe("No output for 1 minute. It may be stuck.");
  });

  it("never while a card waits for you, or once it ended", () => {
    expect(at({ waitingOnYou: true, now: 3_600_000 })).toBeNull();
    expect(at({ running: false, now: 3_600_000 })).toBeNull();
  });

  it("waits as long while the chat compacts, since the summary prints nothing", () => {
    expect(at({ compacting: true })).toBeNull();
    expect(at({ compacting: true, now: STALL_AFTER_TOOL_MS })).toBe(
      STALL_AFTER_TOOL_MS,
    );
  });

  it("waits much longer after a tool started, since the tool may still run", () => {
    expect(at({ lastPart: "tool" })).toBeNull();
    expect(at({ lastPart: "tool", now: STALL_AFTER_TOOL_MS })).toBe(
      STALL_AFTER_TOOL_MS,
    );
  });
});

type Listener = (event: ThreadRunEvent) => void;
const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as unknown[],
  stopped: [] as string[],
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: unknown) => {
      bridge.sent.push(request);
      return Promise.resolve({ ok: true, runId: `r${bridge.sent.length}` });
    },
    stopThread: (id: string) => {
      bridge.stopped.push(id);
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
    for (const listener of bridge.listeners as Listener[]) listener(event);
  });
}

const chat: RunTarget = { id: "a", vendor: "codex", cwd: "/w", newChat: false };

describe("a stuck run in the chat", () => {
  beforeEach(() => {
    resetRuns();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
    bridge.stopped.length = 0;
  });

  it("counts any output, even unseen, as heard, and shows nothing for it", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "gpt-5", () => undefined),
    );
    await act(() => result.current.send("fix it"));
    const sentAt = result.current.run?.heardAt ?? 0;
    expect(sentAt).toBeGreaterThan(0);
    vi.spyOn(Date, "now").mockReturnValue(sentAt + 60_000);
    try {
      emit({ runId: "r1", threadId: "a", kind: "alive" });
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(result.current.run?.heardAt).toBe(sentAt + 60_000);
      expect(result.current.run?.parts).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("Stop and retry stops the answer and sends the same message again, before anything waiting", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "gpt-5", () => undefined),
    );
    await act(() =>
      result.current.send("add a test", [], { preface: "CARRIED" }),
    );
    await act(() => result.current.send("then the docs"));
    act(() => result.current.retry());
    expect(bridge.stopped).toEqual(["a"]);
    emit({
      runId: "r1",
      threadId: "a",
      kind: "done",
      ok: false,
      error: "Stopped.",
    });
    await act(() => Promise.resolve());
    expect(bridge.sent).toHaveLength(2);
    expect(bridge.sent[1]).toMatchObject({
      id: "a",
      text: "CARRIED\n\nadd a test",
      mode: "edits",
      model: "gpt-5",
    });
    expect(result.current.run).toMatchObject({
      prompt: "add a test",
      running: true,
    });
    // What waited still waits, for the retried answer to end.
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "then the docs",
    ]);
  });

  it("the line shows Stop and Stop and retry, and goes once output comes again", () => {
    const now = Date.now();
    const run: LiveRun = {
      prompt: "fix it",
      sentAt: new Date(now - 200_000).toISOString(),
      parts: [{ kind: "text", text: "Looking." }],
      running: true,
      error: null,
      heardAt: now - 120_000,
    };
    const { rerender } = render(
      <StallLine run={run} threadId="a" waitingOnYou={false} />,
    );
    expect(
      screen.getByText("No output for 2 minutes. It may be stuck."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(bridge.stopped).toEqual(["a"]);
    expect(
      screen.getByRole("button", { name: "Stop and retry" }),
    ).toBeDisabled();
    rerender(
      <StallLine
        run={{ ...run, heardAt: Date.now() }}
        threadId="a"
        waitingOnYou={false}
      />,
    );
    expect(screen.queryByText(/It may be stuck/)).toBeNull();
    rerender(<StallLine run={run} threadId="a" waitingOnYou />);
    expect(screen.queryByText(/It may be stuck/)).toBeNull();
  });
});
