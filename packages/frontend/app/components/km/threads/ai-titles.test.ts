// AI chat titles on the page: which chats are asked about, how a title takes the local
// rule's place, and the hook against a fake app bridge (no agent is ever called).
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  NEWEST_TITLED,
  sameChats,
  type TitleCandidate,
  titleCandidates,
  titleScope,
  useAiTitles,
  withAiTitles,
} from "./ai-titles";
import type { AgentThread } from "./model";
import { threadTitle } from "./model";

function thread(id: string, extra: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor",
    branch: "main",
    cwd: "/w/harbor",
    at: "2026-12-12T10:00:00.000Z",
    prompts: [
      {
        at: "2026-12-12T10:00:00.000Z",
        text: "look like shit format them well",
      },
    ],
    reply: "Done.",
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
    title: "Look like shit format them well",
    asks: ["look like shit format them well"],
    ...extra,
  };
}

type Listener = (event: { id: string; title: string }) => void;

function fakeBridge(kept: Record<string, string>) {
  const listeners: Listener[] = [];
  const bridge = {
    chatTitles: vi.fn(async () => ({ titles: kept })),
    onChatTitle: vi.fn((listener: Listener) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    }),
  };
  Object.assign(window, { harbor: bridge });
  return {
    bridge,
    land: (id: string, title: string) =>
      listeners.forEach((listener) => listener({ id, title })),
  };
}

afterEach(() => {
  Reflect.deleteProperty(window, "harbor");
});

describe("titleCandidates", () => {
  it("asks only for answered, idle, unnamed chats with asks", () => {
    const threads = [
      thread("done"),
      thread("no-reply", { reply: null }),
      thread("running"),
      thread("renamed"),
      thread("no-asks", { asks: [] }),
      thread("old-cli", { asks: undefined }),
    ];
    const all = new Set(threads.map((each) => each.id));
    const chats = titleCandidates(
      threads,
      new Set(["running"]),
      { renamed: "My name" },
      all,
    );
    expect(chats).toEqual([
      {
        id: "done",
        vendor: "claude",
        asks: ["look like shit format them well"],
      },
    ]);
    expect(
      titleCandidates(threads, new Set(), {}, new Set(["no-asks"])),
    ).toEqual([]);
  });
});

describe("titleScope", () => {
  const many = Array.from({ length: 40 }, (_, index) =>
    thread(`t${index}`, {
      at: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString(),
    }),
  );

  it("takes the newest 30, the rows seen and the open chat", () => {
    const scope = titleScope(many, new Set(["t2"]), "t0");
    expect(scope.size).toBe(NEWEST_TITLED + 2);
    expect(scope.has("t39")).toBe(true);
    expect(scope.has("t10")).toBe(true);
    expect(scope.has("t9")).toBe(false);
    expect(scope.has("t2")).toBe(true);
    expect(scope.has("t0")).toBe(true);
  });
});

describe("withAiTitles", () => {
  it("puts the AI title where the list reads it, and leaves the rest", () => {
    const [titled, plain] = withAiTitles([thread("a"), thread("b")], {
      a: "Format the lead list",
    });
    expect(threadTitle(titled!)).toBe("Format the lead list");
    expect(threadTitle(plain!)).toBe("Look like shit format them well");
  });
});

describe("sameChats", () => {
  it("compares by ids in order", () => {
    const a: TitleCandidate = { id: "a", vendor: "claude", asks: ["x"] };
    const b: TitleCandidate = { id: "b", vendor: "claude", asks: ["y"] };
    expect(sameChats([a, b], [{ ...a }, { ...b }])).toBe(true);
    expect(sameChats([a, b], [b, a])).toBe(false);
    expect(sameChats([a], [a, b])).toBe(false);
  });
});

describe("useAiTitles", () => {
  const chats: TitleCandidate[] = [
    { id: "a", vendor: "claude", asks: ["x"] },
    { id: "b", vendor: "codex", asks: ["y"] },
  ];

  it("shows kept titles at once and each new one as it lands", async () => {
    const { bridge, land } = fakeBridge({ a: "Kept title" });
    const { result } = renderHook(() => useAiTitles(chats, true));
    await waitFor(() => expect(result.current).toEqual({ a: "Kept title" }));
    expect(bridge.chatTitles).toHaveBeenCalledWith({ chats });
    act(() => land("b", "New title"));
    expect(result.current).toEqual({ a: "Kept title", b: "New title" });
  });

  it("asks nothing and shows nothing when the setting is off", async () => {
    const { bridge } = fakeBridge({ a: "Kept title" });
    const { result } = renderHook(() => useAiTitles(chats, false));
    await act(async () => undefined);
    expect(bridge.chatTitles).not.toHaveBeenCalled();
    expect(bridge.onChatTitle).not.toHaveBeenCalled();
    expect(result.current).toEqual({});
  });

  it("asks again only for a new list of chats", async () => {
    const { bridge } = fakeBridge({});
    const { rerender } = renderHook(
      ({ list }: { list: TitleCandidate[] }) => useAiTitles(list, true),
      { initialProps: { list: chats } },
    );
    await act(async () => undefined);
    rerender({ list: chats });
    await act(async () => undefined);
    expect(bridge.chatTitles).toHaveBeenCalledTimes(1);
  });

  it("does nothing in an app from before AI titles", async () => {
    Object.assign(window, { harbor: {} });
    const { result } = renderHook(() => useAiTitles(chats, true));
    await act(async () => undefined);
    expect(result.current).toEqual({});
  });
});
