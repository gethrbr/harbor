import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  BUSY_ELSEWHERE,
  BUSY_ELSEWHERE_PAUSE,
  busyElsewhere,
} from "./busy-elsewhere";
import type { ThreadRunEvent } from "./model";
import {
  continueInCopy,
  resetRuns,
  type RunTarget,
  tryUnsentAgain,
  useThreadRun,
} from "./use-thread-run";

/** Claude Code 2.1.337's words for a send to a chat running as a background session. */
const CLAUDE_BUSY_TEXT =
  "Error: That session is running in the background (5cbaf4e7). Run `claude attach 5cbaf4e7` to open it, or `claude stop 5cbaf4e7` first to resume it here. Add --fork-session to branch off a copy instead.";

describe("busyElsewhere", () => {
  it("knows Claude Code's background-session refusal", () => {
    expect(busyElsewhere(CLAUDE_BUSY_TEXT)).toBe(true);
    expect(
      busyElsewhere("that session is already running in the background"),
    ).toBe(true);
  });

  it("leaves every other failure alone", () => {
    expect(busyElsewhere(null)).toBe(false);
    expect(busyElsewhere(undefined)).toBe(false);
    expect(busyElsewhere("")).toBe(false);
    expect(busyElsewhere("Claude Code stopped: error_max_turns.")).toBe(false);
    expect(busyElsewhere("Stopped.")).toBe(false);
    expect(busyElsewhere("No conversation found with session ID: x")).toBe(
      false,
    );
  });

  it("says it in plain words, with no terminal commands or em dashes", () => {
    for (const words of [BUSY_ELSEWHERE, BUSY_ELSEWHERE_PAUSE]) {
      expect(words).not.toMatch(/claude (attach|stop)|--|`|—/);
    }
  });
});

type Listener = (event: ThreadRunEvent) => void;
const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as Record<string, unknown>[],
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: Record<string, unknown>) => {
      bridge.sent.push(request);
      return Promise.resolve({ ok: true, runId: `r${bridge.sent.length}` });
    },
    stopThread: () => Promise.resolve({ ok: true }),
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

const chat: RunTarget = {
  id: "a",
  vendor: "claude",
  cwd: "/w",
  newChat: false,
};
const COPY_ID = "8f0b6a52-3c1d-4e2f-9a7b-1c2d3e4f5a6b";

/** Claude Code's refusal for the run in chat "a". */
function refuse(runId = "r1"): void {
  emit({
    runId,
    threadId: "a",
    kind: "done",
    ok: false,
    error: CLAUDE_BUSY_TEXT,
  });
}

describe("a send to a chat running in another window", () => {
  beforeEach(() => {
    resetRuns();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
  });

  it("keeps the words as unsent, in plain words, never the CLI's", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "opus", () => undefined, "high"),
    );
    await act(() => result.current.send("ship the fix"));
    refuse();
    expect(result.current.run).toMatchObject({
      prompt: "ship the fix",
      running: false,
      unsent: true,
      error: BUSY_ELSEWHERE,
    });
  });

  it("does not mark any other failure unsent", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("go"));
    emit({ runId: "r1", threadId: "a", kind: "done", ok: false, error: "x" });
    expect(result.current.run?.unsent).toBeUndefined();
    expect(result.current.run?.error).toBe("x");
  });

  it("pauses the waiting line with a plain reason", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    refuse();
    expect(result.current.queue?.paused).toBe(BUSY_ELSEWHERE_PAUSE);
  });

  it("Try again sends the same words to the same chat", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "opus", () => undefined, "high"),
    );
    await act(() => result.current.send("ship the fix"));
    refuse();
    await act(async () => {
      expect(tryUnsentAgain("a")).toBe(true);
      await Promise.resolve();
    });
    expect(bridge.sent).toHaveLength(2);
    expect(bridge.sent[1]).toMatchObject({
      id: "a",
      text: "ship the fix",
      mode: "edits",
      model: "opus",
      effort: "high",
      newChat: false,
    });
    expect(bridge.sent[1]).not.toHaveProperty("forkOf");
    expect(result.current.run).toMatchObject({ running: true, error: null });
    expect(result.current.run?.unsent).toBeUndefined();
  });

  it("Continue in a copy forks the chat and sends the same words there", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "opus", () => undefined, "high"),
    );
    await act(() => result.current.send("ship the fix"));
    refuse();
    await act(async () => {
      expect(continueInCopy("a", COPY_ID)).toBe(true);
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({
      id: COPY_ID,
      vendor: "claude",
      cwd: "/w",
      text: "ship the fix",
      mode: "edits",
      model: "opus",
      effort: "high",
      newChat: true,
      forkOf: "a",
      leftOff: false,
    });
    // The old chat lets go of the card; the copy carries the answer.
    expect(result.current.run).toBeNull();
    const copy = renderHook(() =>
      useThreadRun(
        { ...chat, id: COPY_ID, newChat: true },
        "edits",
        "opus",
        () => undefined,
      ),
    );
    expect(copy.result.current.run).toMatchObject({
      prompt: "ship the fix",
      running: true,
    });
  });

  it("does nothing for a chat whose message went", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("go"));
    expect(tryUnsentAgain("a")).toBe(false);
    expect(continueInCopy("a", COPY_ID)).toBe(false);
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(tryUnsentAgain("a")).toBe(false);
    expect(continueInCopy("a", COPY_ID)).toBe(false);
    expect(bridge.sent).toHaveLength(1);
  });
});
