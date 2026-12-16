import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetAccounts,
  setAccountsForTest,
  setChatAccount,
} from "./agent-accounts";
import type { ThreadRunEvent } from "./model";
import {
  addEvent,
  forgetDraft,
  linkSaves,
  type LivePart,
  resetRuns,
  type RunTarget,
  SOON_MAX_MS,
  useNewChatIds,
  useRunningThreads,
  useThreadRun,
} from "./use-thread-run";

const base = { runId: "r1", threadId: "t1" } as const;

describe("addEvent", () => {
  it("runs text chunks together into one part", () => {
    let parts: LivePart[] = [];
    parts = addEvent(parts, { ...base, kind: "text", text: "Hel" });
    parts = addEvent(parts, { ...base, kind: "text", text: "lo" });
    expect(parts).toEqual([{ kind: "text", text: "Hello" }]);
  });

  it("starts a new part for a tool, and new text after it", () => {
    let parts: LivePart[] = [];
    parts = addEvent(parts, { ...base, kind: "text", text: "Looking." });
    parts = addEvent(parts, {
      ...base,
      kind: "tool",
      name: "Bash",
      detail: "npm test",
    });
    parts = addEvent(parts, { ...base, kind: "text", text: "All pass." });
    expect(parts.map((part) => part.kind)).toEqual(["text", "tool", "text"]);
  });

  it("adds nothing for done", () => {
    const parts: LivePart[] = [{ kind: "text", text: "x" }];
    expect(addEvent(parts, { ...base, kind: "done", ok: true })).toEqual(parts);
  });

  it("grows words as they are written, then puts the whole message in their place once", () => {
    let parts: LivePart[] = [{ kind: "text", text: "Before." }];
    const seen: string[] = [];
    for (const text of ["Fix", "ing", " it."]) {
      parts = addEvent(parts, {
        ...base,
        kind: "text-delta",
        key: "m1:0",
        text,
      });
      const last = parts.at(-1);
      seen.push(last?.kind === "text" ? last.text : "");
    }
    expect(seen).toEqual(["Fix", "Fixing", "Fixing it."]);
    // Growing words stay a part of their own, after the finished ones.
    expect(parts).toEqual([
      { kind: "text", text: "Before." },
      { kind: "text", text: "Fixing it.", growing: "m1:0" },
    ]);
    parts = addEvent(parts, {
      ...base,
      kind: "text",
      text: "Fixing it.",
      replaces: ["m1:0"],
    });
    // Same place, same words: nothing moves and nothing shows twice.
    expect(parts).toEqual([
      { kind: "text", text: "Before." },
      { kind: "text", text: "Fixing it." },
    ]);
  });

  it("keeps a tool in its place between growing words", () => {
    let parts: LivePart[] = [];
    parts = addEvent(parts, {
      ...base,
      kind: "text-delta",
      key: "m1:0",
      text: "Look",
    });
    parts = addEvent(parts, {
      ...base,
      kind: "text",
      text: "Looking.",
      replaces: ["m1:0"],
    });
    parts = addEvent(parts, {
      ...base,
      kind: "tool",
      name: "Bash",
      detail: "ls",
    });
    parts = addEvent(parts, {
      ...base,
      kind: "text-delta",
      key: "m2:0",
      text: "Done",
    });
    parts = addEvent(parts, {
      ...base,
      kind: "text-delta",
      key: "m2:1",
      text: " here.",
    });
    parts = addEvent(parts, {
      ...base,
      kind: "text",
      text: "Done here.",
      replaces: ["m2:0", "m2:1"],
    });
    expect(parts).toEqual([
      { kind: "text", text: "Looking." },
      { kind: "tool", name: "Bash", detail: "ls" },
      { kind: "text", text: "Done here." },
    ]);
  });

  it("takes growing words away when the agent drops them", () => {
    let parts: LivePart[] = [];
    parts = addEvent(parts, {
      ...base,
      kind: "text-delta",
      key: "m1:0",
      text: "Oo",
    });
    parts = addEvent(parts, {
      ...base,
      kind: "text",
      text: "",
      replaces: ["m1:0"],
    });
    expect(parts).toEqual([]);
    // Finished words whose growing words never came read as before.
    parts = addEvent(parts, {
      ...base,
      kind: "text",
      text: "Hi.",
      replaces: ["gone"],
    });
    expect(parts).toEqual([{ kind: "text", text: "Hi." }]);
  });
});

type Listener = (event: ThreadRunEvent) => void;
const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as unknown[],
}));

vi.mock("./model", async (original) => ({
  ...(await original<typeof import("./model")>()),
  threadsBridge: () => ({
    sendToThread: (request: unknown) => {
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

const chatA: RunTarget = {
  id: "a",
  vendor: "claude",
  cwd: "/w",
  newChat: false,
};
const chatB: RunTarget = {
  id: "b",
  vendor: "codex",
  cwd: "/w",
  newChat: false,
};

describe("useThreadRun", () => {
  beforeEach(() => {
    resetRuns();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
  });

  it("sends with the mode and model, and streams the answer in", async () => {
    const onDone = vi.fn();
    const { result } = renderHook(() =>
      useThreadRun(chatA, "edits", "opus", onDone),
    );
    await act(() => result.current.send("fix it"));
    expect(bridge.sent[0]).toMatchObject({
      id: "a",
      text: "fix it",
      mode: "edits",
      model: "opus",
      newChat: false,
    });
    emit({ runId: "r1", threadId: "a", kind: "text", text: "Done." });
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "Done." },
    ]);
    emit({ runId: "other", threadId: "a", kind: "text", text: "not mine" });
    expect(result.current.run?.parts).toHaveLength(1);
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(result.current.run?.running).toBe(false);
    expect(onDone).toHaveBeenCalledWith("a", "a");
  });

  it("says the chat is compacting until the agent prints again", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chatA, "ask", null, () => undefined),
    );
    await act(() => result.current.send("go on"));
    emit({ runId: "r1", threadId: "a", kind: "compacting" });
    expect(result.current.run?.compacting).toBe(true);
    expect(result.current.run?.running).toBe(true);
    emit({ runId: "r1", threadId: "a", kind: "alive" });
    expect(result.current.run?.compacting).toBe(true);
    emit({ runId: "r1", threadId: "a", kind: "text", text: "Carrying on." });
    expect(result.current.run?.compacting).toBe(false);
  });

  it("draws growing words at most once a frame, and at once for anything else", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames[id - 1] = () => undefined;
    });
    try {
      let renders = 0;
      const { result } = renderHook(() => {
        renders += 1;
        return useThreadRun(chatA, "ask", null, () => undefined);
      });
      await act(() => result.current.send("write a lot"));
      const before = renders;
      for (let n = 0; n < 50; n += 1) {
        emit({
          runId: "r1",
          threadId: "a",
          kind: "text-delta",
          key: "m1:0",
          text: "word ",
        });
      }
      // Fifty chunks, no redraw yet: one frame asked for.
      expect(renders).toBe(before);
      expect(frames).toHaveLength(1);
      act(() => frames[0]?.(0));
      expect(renders).toBe(before + 1);
      expect(result.current.run?.parts).toEqual([
        { kind: "text", text: "word ".repeat(50), growing: "m1:0" },
      ]);
      // The whole message draws at once, and the frame still waiting draws nothing more.
      emit({
        runId: "r1",
        threadId: "a",
        kind: "text-delta",
        key: "m1:0",
        text: "end.",
      });
      emit({
        runId: "r1",
        threadId: "a",
        kind: "text",
        text: `${"word ".repeat(50)}end.`,
        replaces: ["m1:0"],
      });
      expect(renders).toBe(before + 2);
      expect(result.current.run?.parts).toEqual([
        { kind: "text", text: `${"word ".repeat(50)}end.` },
      ]);
      act(() => frames[1]?.(0));
      expect(renders).toBe(before + 2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("still draws growing words with no frame, as in a window in the background", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    try {
      const { result } = renderHook(() =>
        useThreadRun(chatA, "ask", null, () => undefined),
      );
      await act(() => result.current.send("go"));
      emit({
        runId: "r1",
        threadId: "a",
        kind: "text-delta",
        key: "m1:0",
        text: "Hi",
      });
      expect(result.current.run?.parts).toEqual([]);
      act(() => vi.advanceTimersByTime(SOON_MAX_MS));
      expect(result.current.run?.parts).toEqual([
        { kind: "text", text: "Hi", growing: "m1:0" },
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("counts a new Codex chat as running under Codex's id too, as the list shows it", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    const running = renderHook(() => useRunningThreads());
    await act(() => result.current.send("start"));
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "cx-1",
    });
    expect(running.result.current.has("cx-1")).toBe(true);
    emit({ runId: "r1", threadId: "draft", kind: "done", ok: true });
    expect(running.result.current.has("cx-1")).toBe(false);
  });

  it("names a new Antigravity chat's own id from its first line, not only at its end", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "antigravity",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    const named = renderHook(() => useNewChatIds());
    await act(() => result.current.send("audit the site"));
    expect(named.result.current.size).toBe(0);
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "agy-1",
    });
    expect(named.result.current.get("draft")).toBe("agy-1");
    emit({ runId: "r1", threadId: "draft", kind: "done", ok: true });
    // Kept after the end, until the page opened the chat and forgot the draft.
    expect(named.result.current.get("draft")).toBe("agy-1");
    act(() => forgetDraft("draft", "agy-1"));
    expect(named.result.current.size).toBe(0);
  });

  it("starts a new chat again when its first answer never started it, not resume an id the agent never had", async () => {
    const draft: RunTarget = {
      id: "draft",
      vendor: "antigravity",
      cwd: "/w",
      newChat: true,
    };
    const first = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    await act(() => first.result.current.send("audit the site"));
    // Antigravity never started it: no id of its own, and the answer failed.
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "done",
      ok: false,
      error: "Antigravity stopped: the run failed.",
    });
    // The list shows the chat under its draft id; a send from there is to a chat.
    const row = renderHook(() =>
      useThreadRun({ ...draft, newChat: false }, "ask", null, () => undefined),
    );
    await act(() => row.result.current.send("try again"));
    // Before, this went as `--conversation draft`: "trajectory not found".
    expect(bridge.sent[1]).toMatchObject({ id: "draft", newChat: true });
    emit({
      runId: "r2",
      threadId: "draft",
      kind: "session",
      sessionId: "agy-1",
    });
    emit({ runId: "r2", threadId: "draft", kind: "done", ok: true });
    // Started now: the chat the agent named is resumed, as any chat.
    const named = renderHook(() =>
      useThreadRun(
        { ...draft, id: "agy-1", newChat: false },
        "ask",
        null,
        () => undefined,
      ),
    );
    await act(() => named.result.current.send("and the next"));
    expect(bridge.sent[2]).toMatchObject({ id: "agy-1", newChat: false });
  });

  it("names nothing for a chat that takes the page's id as its own", async () => {
    const draft: RunTarget = {
      id: "same",
      vendor: "claude",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, () => undefined),
    );
    const named = renderHook(() => useNewChatIds());
    await act(() => result.current.send("hi"));
    emit({ runId: "r1", threadId: "same", kind: "session", sessionId: "same" });
    expect(named.result.current.size).toBe(0);
  });

  it("keeps a run going while another chat is open", async () => {
    const { result, rerender } = renderHook(
      ({ target }) => useThreadRun(target, "ask", null, () => undefined),
      { initialProps: { target: chatA } },
    );
    const running = renderHook(() => useRunningThreads());
    await act(() => result.current.send("long job"));
    rerender({ target: chatB });
    expect(result.current.run).toBeNull();
    emit({ runId: "r1", threadId: "a", kind: "text", text: "still here" });
    running.rerender();
    expect(running.result.current.has("a")).toBe(true);
    rerender({ target: chatA });
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "still here" },
    ]);
  });

  it("keeps a chat on the account the relay moved it to for every later message", async () => {
    setAccountsForTest([
      { vendor: "claude", id: "default", name: "Default", isDefault: true },
      { vendor: "claude", id: "work", name: "Work", isDefault: false },
    ]);
    try {
      const { result } = renderHook(() =>
        useThreadRun(chatA, "edits", null, () => undefined),
      );
      await act(() => result.current.send("first"));
      expect(bridge.sent[0]).not.toHaveProperty("account");
      emit({ runId: "r1", threadId: "a", kind: "done", ok: false });
      // The relay's move: the account changes, and the chat goes on there.
      setChatAccount("a", "claude", "work");
      await act(() => result.current.send("Continue where you stopped."));
      expect(bridge.sent[1]).toMatchObject({ id: "a", account: "work" });
      emit({ runId: "r2", threadId: "a", kind: "done", ok: true });
      // The person's next message, later: still on Work.
      await act(() => result.current.send("and the tests"));
      expect(bridge.sent[2]).toMatchObject({ id: "a", account: "work" });
    } finally {
      resetAccounts();
    }
  });

  it("hands a new chat's own id to onDone", async () => {
    const onDone = vi.fn();
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const { result } = renderHook(() =>
      useThreadRun(draft, "ask", null, onDone),
    );
    await act(() => result.current.send("start"));
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "codex-123",
    });
    emit({ runId: "r1", threadId: "draft", kind: "done", ok: true });
    expect(onDone).toHaveBeenCalledWith("codex-123", "draft");
    // The answer stays on the New chat page until the page opens the chat,
    // so the page never flashes empty in between.
    expect(result.current.run?.running).toBe(false);
    act(() => forgetDraft("draft", "codex-123"));
    expect(result.current.run).toBeNull();
  });

  it("takes a failed new chat's error to the agent's own chat, where the page opens", async () => {
    const onDone = vi.fn();
    const draft: RunTarget = {
      id: "draft",
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    const { result, rerender } = renderHook(
      ({ target }) => useThreadRun(target, "ask", null, onDone),
      { initialProps: { target: draft } },
    );
    await act(() => result.current.send("start"));
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "session",
      sessionId: "codex-123",
    });
    emit({
      runId: "r1",
      threadId: "draft",
      kind: "done",
      ok: false,
      error: "The model is not supported.",
    });
    expect(onDone).toHaveBeenCalledWith("codex-123", "draft");
    rerender({
      target: { id: "codex-123", vendor: "codex", cwd: "/w", newChat: false },
    });
    expect(result.current.run).toMatchObject({
      prompt: "start",
      running: false,
      error: "The model is not supported.",
    });
  });
});

describe("a save to Harbor in a live answer", () => {
  const saved = { call: "t1", text: "Seed the DB first.", type: "GOTCHA" };

  beforeEach(() => {
    resetRuns();
    linkSaves(null);
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
  });

  it("keeps what was saved on its tool, and puts Harbor's answer on the save it answers", () => {
    let parts: LivePart[] = [];
    parts = addEvent(parts, {
      ...base,
      kind: "tool",
      name: "mcp__harbor__harbor_record_learning",
      detail: "mcp__harbor__harbor_record_learning",
      saved,
    });
    parts = addEvent(parts, {
      ...base,
      kind: "harbor-saved",
      call: "other",
      ref: "lrn_beef",
      live: true,
    });
    expect(parts[0]).toMatchObject({ saved });
    expect(parts[0]).not.toHaveProperty("saved.answer");
    parts = addEvent(parts, {
      ...base,
      kind: "harbor-saved",
      call: "t1",
      ref: "lrn_002d",
      live: false,
    });
    expect(parts).toEqual([
      {
        kind: "tool",
        name: "mcp__harbor__harbor_record_learning",
        detail: "mcp__harbor__harbor_record_learning",
        saved: { ...saved, answer: { ref: "lrn_002d", live: false } },
      },
    ]);
  });

  it("ties a save to the chat as Harbor answers it, and reads the chat again once that landed", async () => {
    let land: () => void = () => undefined;
    const link = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    linkSaves(link);
    const onDone = vi.fn();
    const { result } = renderHook(() =>
      useThreadRun(chatA, "edits", null, onDone),
    );
    await act(() => result.current.send("save some learning"));
    emit({
      runId: "r1",
      threadId: "a",
      kind: "tool",
      name: "mcp__harbor__harbor_record_learning",
      detail: "mcp__harbor__harbor_record_learning",
      saved,
    });
    // Nothing saved: nothing to tie.
    emit({
      runId: "r1",
      threadId: "a",
      kind: "harbor-saved",
      call: "t0",
      ref: null,
      live: false,
    });
    emit({
      runId: "r1",
      threadId: "a",
      kind: "harbor-saved",
      call: "t1",
      ref: "lrn_002d",
      live: false,
    });
    expect(link).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledWith("a", "lrn_002d");
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => {
      land();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("a", "a"));
  });

  it("reads the chat again even when the tie failed", async () => {
    linkSaves(() => Promise.reject(new Error("offline")));
    const onDone = vi.fn();
    const { result } = renderHook(() =>
      useThreadRun(chatA, "edits", null, onDone),
    );
    await act(() => result.current.send("save"));
    emit({
      runId: "r1",
      threadId: "a",
      kind: "tool",
      name: "harbor_record_learning",
      detail: "x",
      saved,
    });
    emit({
      runId: "r1",
      threadId: "a",
      kind: "harbor-saved",
      call: "t1",
      ref: "lrn_002d",
      live: true,
    });
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("a", "a"));
  });
});
