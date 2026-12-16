import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { combineWords, splitCombined } from "./combine";
import type { AgentThread, ThreadDetail } from "./model";
import { type CombineFlowInput, useCombineFlow } from "./use-combine";

const FOLDER = "/Users/me/shop";

function thread(id: string, at: string, vendor = "claude"): AgentThread {
  return {
    id,
    vendor,
    originUrl: "https://github.com/acme/shop.git",
    repo: "shop",
    branch: `work/${id}`,
    cwd: FOLDER,
    at,
    prompts: [],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
  };
}

const OLD = thread("cart", "2026-12-16T08:00:00Z");
const NEW = thread("coupons", "2026-12-16T09:00:00Z", "codex");

function detail(id: string, said: string): ThreadDetail {
  return {
    id,
    vendor: "claude",
    source: "transcript",
    messages: [
      { role: "user", text: said, at: "2026-12-16T08:00:00Z" },
      { role: "agent", text: `Done: ${said}`, at: "2026-12-16T08:01:00Z" },
    ],
    events: [],
    truncated: false,
    edited: [`src/${id}.ts`],
  };
}

function setup(input: Partial<CombineFlowInput> = {}) {
  const props: CombineFlowInput = {
    newChat: null,
    running: false,
    titleOf: (one) => (one.id === "cart" ? "Fix the cart" : "Add coupons"),
    read: vi.fn(async (id: string) => detail(id, `work on ${id}`)),
    openNewChat: vi.fn(),
    send: vi.fn(async () => true),
    fail: vi.fn(),
    ...input,
  };
  const hook = renderHook((next: CombineFlowInput) => useCombineFlow(next), {
    initialProps: props,
  });
  return { ...hook, props };
}

const READY = { vendor: "claude", folder: FOLDER };

describe("Combine", () => {
  it("opens New chat at once, reads every chat, and sends once New chat is ready", async () => {
    const { result, rerender, props } = setup();
    act(() => result.current.combine([OLD, NEW], "claude"));
    // At once: New chat on the picked agent in the newest chat's folder.
    expect(props.openNewChat).toHaveBeenCalledWith("claude", FOLDER);
    expect(result.current.combining).toEqual({ count: 2, vendor: "claude" });
    await waitFor(() => expect(props.read).toHaveBeenCalledTimes(2));
    // Nothing goes before New chat is open on that agent and folder.
    expect(props.send).not.toHaveBeenCalled();

    rerender({ ...props, newChat: READY });
    await waitFor(() => expect(props.send).toHaveBeenCalledTimes(1));
    const [text, preface, sources] = vi.mocked(props.send).mock.calls[0] ?? [];
    expect(text).toBe(combineWords(2));
    // Oldest first: the order the work happened in.
    expect(sources?.map((one) => one.id)).toEqual(["cart", "coupons"]);
    expect(splitCombined(`${preface}\n\n${text}`)?.chats).toEqual([
      {
        id: "cart",
        title: "Fix the cart",
        vendor: "claude",
        branch: "work/cart",
      },
      {
        id: "coupons",
        title: "Add coupons",
        vendor: "codex",
        branch: "work/coupons",
      },
    ]);
    expect(preface).toContain("Files it changed: src/coupons.ts");
    await waitFor(() => expect(result.current.combining).toBeNull());
  });

  it("waits while New chat still answers, and for the agent it was asked on", async () => {
    const { result, rerender, props } = setup();
    act(() => result.current.combine([OLD, NEW], "claude"));
    await waitFor(() => expect(props.read).toHaveBeenCalledTimes(2));
    rerender({ ...props, newChat: READY, running: true });
    rerender({ ...props, newChat: { ...READY, vendor: "codex" } });
    await new Promise((done) => setTimeout(done, 20));
    expect(props.send).not.toHaveBeenCalled();
    rerender({ ...props, newChat: READY });
    await waitFor(() => expect(props.send).toHaveBeenCalledTimes(1));
  });

  it("still combines when one chat cannot be read, and names it", async () => {
    const read = vi.fn(async (id: string) => {
      if (id === "cart") throw new Error("No thread cart");
      return detail(id, "coupons");
    });
    const { result, rerender, props } = setup({ read, newChat: READY });
    act(() => result.current.combine([OLD, NEW], "claude"));
    rerender({ ...props, newChat: READY });
    await waitFor(() => expect(props.send).toHaveBeenCalledTimes(1));
    const preface = vi.mocked(props.send).mock.calls[0]?.[1] ?? "";
    expect(preface).toContain(
      "Harbor could not read this chat: No thread cart",
    );
    expect(props.fail).not.toHaveBeenCalled();
  });

  it("starts nothing when no chat can be read, and says why", async () => {
    const read = vi.fn(async () => {
      throw new Error("Harbor is not running");
    });
    const { result, props } = setup({ read, newChat: READY });
    act(() => result.current.combine([OLD, NEW], "claude"));
    await waitFor(() => expect(props.fail).toHaveBeenCalledTimes(1));
    expect(vi.mocked(props.fail).mock.calls[0]?.[1]).toContain(
      "Harbor is not running",
    );
    expect(props.send).not.toHaveBeenCalled();
    expect(result.current.combining).toBeNull();
  });

  it("says why chats that cannot be combined were not, and opens nothing", () => {
    const { result, props } = setup();
    act(() =>
      result.current.combine([OLD, { ...NEW, repo: "blog" }], "claude"),
    );
    expect(props.fail).toHaveBeenCalledWith(
      "These chats were not combined",
      "Combine works on chats of one project. These are in more than one.",
    );
    expect(props.openNewChat).not.toHaveBeenCalled();
  });

  it("lets go when New chat is left before the first message went", async () => {
    let finish: (value: ThreadDetail) => void = () => undefined;
    const read = vi.fn(
      (id: string) =>
        new Promise<ThreadDetail>((done) => {
          if (id === "cart") finish = done;
          else done(detail(id, "coupons"));
        }),
    );
    const { result, rerender, props } = setup({ read });
    act(() => result.current.combine([OLD, NEW], "claude"));
    rerender({ ...props, newChat: READY });
    // Another chat opened while the chats were read.
    rerender({ ...props, newChat: null });
    expect(result.current.combining).toBeNull();
    await act(async () => finish(detail("cart", "cart")));
    // A later New chat, opened for something else, never gets it.
    rerender({ ...props, newChat: READY });
    await new Promise((done) => setTimeout(done, 20));
    expect(props.send).not.toHaveBeenCalled();
  });

  it("is one combine for a second click while one runs", async () => {
    const { result, props } = setup();
    act(() => {
      result.current.combine([OLD, NEW], "claude");
      result.current.combine([OLD, NEW], "codex");
    });
    expect(props.openNewChat).toHaveBeenCalledTimes(1);
  });

  it("says so when the first message does not go", async () => {
    const send = vi.fn(async () => false);
    const { result, rerender, props } = setup({ send });
    act(() => result.current.combine([OLD, NEW], "claude"));
    rerender({ ...props, newChat: READY });
    await waitFor(() => expect(props.fail).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.combining).toBeNull());
  });
});
