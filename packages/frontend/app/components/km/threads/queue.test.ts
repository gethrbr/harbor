import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type DraftImage, takeImages } from "./attachments";
import type { ThreadRunEvent } from "./model";
import {
  forgetDraft,
  HANDOVER_MS,
  rejoinRun,
  resetRuns,
  type RunTarget,
  useThreadRun,
} from "./use-thread-run";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as Record<string, unknown>[],
  stopped: [] as string[],
  attached: [] as unknown[],
  /** Replies to sends held back until released, as a busy app answers late. */
  held: null as (() => void)[] | null,
  /** What the app says runs in each chat, for a page that rejoins it. */
  running: {} as Record<string, unknown>,
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: Record<string, unknown>) => {
      bridge.sent.push(request);
      const reply = { ok: true, runId: `r${bridge.sent.length}` };
      const held = bridge.held;
      if (held)
        return new Promise((resolve) => held.push(() => resolve(reply)));
      return Promise.resolve(reply);
    },
    stopThread: (id: string) => {
      bridge.stopped.push(id);
      return Promise.resolve({ ok: true });
    },
    attachToThread: (images: unknown[]) => {
      bridge.attached.push(images);
      return Promise.resolve({
        ok: true,
        paths: images.map((_, index) => `/tmp/harbor/x/${index}.png`),
      });
    },
    threadRunning: (id: string) => Promise.resolve(bridge.running[id] ?? null),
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

/** The run id of the n-th send (1-based), as the mock answers it. */
const done = (threadId: string, n: number, ok = true, error?: string): void =>
  emit({
    runId: `r${n}`,
    threadId,
    kind: "done",
    ok,
    ...(error ? { error } : {}),
  });

const chat: RunTarget = {
  id: "a",
  vendor: "claude",
  cwd: "/w",
  newChat: false,
};
const other: RunTarget = {
  id: "b",
  vendor: "codex",
  cwd: "/w",
  newChat: false,
};

function png(name: string): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: "image/png",
  });
}

describe("the queue while the agent answers", () => {
  beforeEach(() => {
    resetRuns();
    vi.useFakeTimers();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
    bridge.held = null;
    bridge.stopped.length = 0;
    bridge.attached.length = 0;
    bridge.running = {};
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the answer that just ended under the queued message that goes next", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "opus", () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    emit({ runId: "r1", threadId: "a", kind: "text", text: "Did the first." });
    done("a", 1);
    await act(async () => {
      vi.advanceTimersByTime(HANDOVER_MS);
      await Promise.resolve();
    });
    expect(result.current.run?.prompt).toBe("second");
    // Shown until the chat as read holds it, or it vanished for the read's seconds.
    expect(result.current.run?.previous).toMatchObject({
      prompt: "first",
      running: false,
      parts: [{ kind: "text", text: "Did the first." }],
    });
    expect(result.current.run?.previous?.previous).toBeUndefined();
  });

  it("holds a waiting message while you edit it, then sends your words", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "opus", () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("secnd"));
    const id = result.current.queue?.items[0]?.id ?? "";
    act(() => result.current.queue?.hold?.(id));
    done("a", 1);
    await act(async () => {
      vi.advanceTimersByTime(HANDOVER_MS * 2);
      await Promise.resolve();
    });
    // Its turn came while it was open: it waits for you.
    expect(bridge.sent).toHaveLength(1);
    act(() => {
      result.current.queue?.edit(id, "second");
      result.current.queue?.hold?.(null);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({ id: "a", text: "second" });
  });

  it("queues what is sent meanwhile, and sends it on the same mode and model when the answer ends well", async () => {
    const { result, rerender } = renderHook(
      ({ mode }) => useThreadRun(chat, mode, "opus", () => undefined),
      { initialProps: { mode: "edits" as const } },
    );
    await act(() => result.current.send("first"));
    expect(await act(() => result.current.send("second"))).toBe(true);
    expect(bridge.sent).toHaveLength(1);
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "second",
    ]);
    rerender({ mode: "edits" });
    done("a", 1);
    // The finished answer stays a moment, then the next one goes.
    expect(bridge.sent).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(HANDOVER_MS);
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({
      id: "a",
      text: "second",
      mode: "edits",
      model: "opus",
    });
    expect(result.current.queue).toBeNull();
    expect(result.current.run?.prompt).toBe("second");
  });

  it("sends the next one as soon as the chat is read again", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    done("a", 1);
    await act(async () => {
      result.current.clear();
      await Promise.resolve();
    });
    expect(bridge.sent.map((sent) => sent.text)).toEqual(["first", "second"]);
  });

  it("pauses on an error, says why, and resumes on request", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    done("a", 1, false, "Credit balance is too low");
    await act(async () => {
      vi.advanceTimersByTime(HANDOVER_MS * 2);
      await Promise.resolve();
    });
    expect(bridge.sent).toHaveLength(1);
    expect(result.current.queue?.paused).toBe(
      "Claude Code stopped with an error.",
    );
    await act(async () => {
      result.current.queue?.resume();
      await Promise.resolve();
    });
    expect(bridge.sent.map((sent) => sent.text)).toEqual(["first", "second"]);
  });

  it("pauses when you stop the agent", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    act(() => result.current.stop());
    done("a", 1, false, "Stopped.");
    expect(result.current.queue?.paused).toBe("You stopped Claude Code.");
  });

  it("Send now stops the agent and sends that one the moment it has stopped", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    await act(() => result.current.send("third"));
    const third = result.current.queue?.items[1]?.id ?? "";
    act(() => result.current.queue?.sendNow(third));
    expect(bridge.stopped).toEqual(["a"]);
    done("a", 1, false, "Stopped.");
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridge.sent.map((sent) => sent.text)).toEqual(["first", "third"]);
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "second",
    ]);
    expect(result.current.queue?.paused).toBeNull();
  });

  it("Send now keeps its answer live when an event of the stopped run comes after it", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    const second = result.current.queue?.items[0]?.id ?? "";
    // The app answers the new send late (it waits for the stopped agent to exit).
    bridge.held = [];
    act(() => result.current.queue?.sendNow(second));
    done("a", 1, false, "Stopped.");
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.run).toMatchObject({
      prompt: "second",
      running: true,
    });
    // Late words and a second done of the stopped run: neither is the new answer's.
    emit({ runId: "r1", threadId: "a", kind: "text", text: "late" });
    done("a", 1, false, "Stopped.");
    expect(result.current.run).toMatchObject({
      prompt: "second",
      running: true,
    });
    expect(result.current.run?.parts).toEqual([]);
    await act(async () => {
      for (const release of bridge.held ?? []) release();
      bridge.held = null;
      await Promise.resolve();
    });
    done("a", 2);
    expect(result.current.run?.running).toBe(false);
  });

  it("Send now in a new Claude Code chat keeps its answer live when the New chat page forgets its draft", async () => {
    // Claude Code takes the page's id for a new chat, so the draft id is the chat's own.
    const draft: RunTarget = {
      id: "cc-1",
      vendor: "claude",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    emit({ runId: "r1", threadId: "cc-1", kind: "session", sessionId: "cc-1" });
    await act(() => result.current.send("second"));
    const second = result.current.queue?.items[0]?.id ?? "";
    act(() => result.current.queue?.sendNow(second));
    done("cc-1", 1, false, "Stopped.");
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({ id: "cc-1", text: "second" });
    // The New chat page opens the chat once it is listed, and forgets the draft.
    act(() => forgetDraft("cc-1", "cc-1"));
    expect(result.current.run).toMatchObject({
      prompt: "second",
      running: true,
    });
    emit({ runId: "r2", threadId: "cc-1", kind: "text", text: "on it" });
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "on it" },
    ]);
  });

  it("Send now on a message taken out of the line before the agent stopped pauses the rest, as a stop does", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("second"));
    await act(() => result.current.send("third"));
    const second = result.current.queue?.items[0]?.id ?? "";
    act(() => result.current.queue?.sendNow(second));
    // Changed your mind while the agent stops: the message goes.
    act(() => result.current.queue?.remove(second));
    done("a", 1, false, "Stopped.");
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridge.sent.map((sent) => sent.text)).toEqual(["first"]);
    // What is left waits for you with Resume, never stuck with no way on.
    expect(result.current.queue?.items.map((item) => item.text)).toEqual([
      "third",
    ]);
    expect(result.current.queue?.paused).toBe("You stopped Claude Code.");
  });

  it("Stop pressed before the app has the run still stops it once the run starts", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    // The app answers the send late (it keeps the folder's state first), and a
    // stop before then finds no run there to stop.
    bridge.held = [];
    await act(async () => {
      void result.current.send("first");
      await Promise.resolve();
    });
    expect(result.current.run?.running).toBe(true);
    act(() => result.current.stop());
    expect(bridge.stopped).toEqual(["a"]);
    await act(async () => {
      for (const release of bridge.held ?? []) release();
      bridge.held = null;
      await Promise.resolve();
    });
    // The run exists now: the page asks again, and this time the app has it.
    expect(bridge.stopped).toEqual(["a", "a"]);
  });

  it("removes, edits and reorders what waits", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    for (const text of ["one", "two", "three"]) {
      await act(() => result.current.send(text));
    }
    const ids = (): string[] =>
      result.current.queue?.items.map((item) => item.text) ?? [];
    const idOf = (text: string): string =>
      result.current.queue?.items.find((item) => item.text === text)?.id ?? "";
    act(() => result.current.queue?.move(idOf("three"), 0));
    expect(ids()).toEqual(["three", "one", "two"]);
    act(() => result.current.queue?.move(idOf("three"), 99));
    expect(ids()).toEqual(["one", "two", "three"]);
    act(() => result.current.queue?.edit(idOf("two"), "  two, but better "));
    expect(ids()).toEqual(["one", "two, but better", "three"]);
    act(() => result.current.queue?.remove(idOf("one")));
    expect(ids()).toEqual(["two, but better", "three"]);
    // Emptied words remove a message with no images.
    act(() => result.current.queue?.edit(idOf("three"), "   "));
    expect(ids()).toEqual(["two, but better"]);
    act(() => result.current.queue?.remove(idOf("two, but better")));
    expect(result.current.queue).toBeNull();
  });

  it("keeps each chat's queue while another chat is open, and still sends it", async () => {
    const { result, rerender } = renderHook(
      ({ target }) => useThreadRun(target, "ask", null, () => undefined),
      { initialProps: { target: chat } },
    );
    await act(() => result.current.send("first"));
    await act(() => result.current.send("later"));
    rerender({ target: other });
    expect(result.current.queue).toBeNull();
    done("a", 1);
    await act(async () => {
      vi.advanceTimersByTime(HANDOVER_MS);
      await Promise.resolve();
    });
    expect(bridge.sent.map((sent) => sent.id)).toEqual(["a", "a"]);
    rerender({ target: chat });
    expect(result.current.run?.prompt).toBe("later");
  });

  it("a new chat's queue carries on in the chat it became", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    await act(() => result.current.send("start"));
    await act(() => result.current.send("and then"));
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "cx-1",
    });
    done("draft", 1);
    await act(async () => {
      vi.advanceTimersByTime(HANDOVER_MS);
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({
      id: "cx-1",
      text: "and then",
      newChat: false,
    });
  });

  it("a second message on the New chat page after the first answer goes to the chat it made", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    await act(() => result.current.send("start"));
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "cx-1",
    });
    done("draft", 1);
    await act(() => result.current.send("and then"));
    expect(bridge.sent[1]).toMatchObject({
      id: "cx-1",
      text: "and then",
      newChat: false,
    });
  });

  it("a new chat opened under the agent's id while it answers ends once", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const draftDone = vi.fn();
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, draftDone),
    );
    await act(() => result.current.send("start"));
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "cx-1",
    });
    // The list shows the chat under Codex's id; opening it rejoins the run there.
    bridge.running["cx-1"] = {
      runId: "r1",
      vendor: "codex",
      text: "start",
      startedAt: new Date().toISOString(),
      mode: "ask",
      model: null,
      effort: null,
      events: [],
    };
    const openDone = vi.fn();
    await act(() =>
      rejoinRun(
        { id: "cx-1", vendor: "codex", cwd: "/w", newChat: false },
        openDone,
      ),
    );
    // The app says the end under both ids.
    done("draft", 1);
    emit({ runId: "r1", threadId: "cx-1", kind: "done", ok: true });
    expect(draftDone.mock.calls.length + openDone.mock.calls.length).toBe(1);
  });

  it("sends images through the desktop app, then their paths with the words", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    const { images } = takeImages(0, [png("a.png"), png("b.png")]);
    vi.useRealTimers();
    await act(() => result.current.send("what is this", images));
    expect(bridge.attached[0]).toEqual([
      { type: "image/png", data: expect.any(Uint8Array) },
      { type: "image/png", data: expect.any(Uint8Array) },
    ]);
    expect(bridge.sent[0]).toMatchObject({
      text: "what is this",
      images: ["/tmp/harbor/x/0.png", "/tmp/harbor/x/1.png"],
    });
  });

  it("a queued message keeps its images until it goes", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "ask", null, () => undefined),
    );
    await act(() => result.current.send("first"));
    const { images } = takeImages(0, [png("shot.png")]);
    await act(() => result.current.send("", images as DraftImage[]));
    expect(result.current.queue?.items[0]?.images).toHaveLength(1);
  });
});

describe("takeImages", () => {
  it("takes images only, 10 MB each, five in all, and says what it left out", () => {
    const text = new File(["x"], "notes.txt", { type: "text/plain" });
    expect(takeImages(0, [text])).toMatchObject({
      images: [],
      error: "The box takes PNG, JPEG, GIF and WebP images.",
    });
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.png", {
      type: "image/png",
    });
    expect(takeImages(0, [big]).error).toBe("big.png is over 10 MB.");
    const six = Array.from({ length: 6 }, (_, index) => png(`${index}.png`));
    const taken = takeImages(0, six);
    expect(taken.images).toHaveLength(5);
    expect(taken.error).toBe("A message carries 5 images at most.");
    expect(takeImages(4, six).images).toHaveLength(1);
  });
});
