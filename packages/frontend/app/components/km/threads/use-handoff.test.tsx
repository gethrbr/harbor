import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HandoffRow } from "@/lib/api/handoffs";

import { readHandoffLinks, resetHandoffLinks } from "./handoffs";
import { type HandoffFlowInput, useHandoffFlow } from "./use-handoff";

const ID = "cm4x9k2p70000abcd1234efgh";

function saved(over: Partial<HandoffRow> = {}): HandoffRow {
  return {
    id: ID,
    goal: "Fix the checkout retry",
    note: "Goal: Fix the checkout retry",
    repo: "github.com/acme/shop",
    branch: "main",
    headSha: null,
    vendor: "claude",
    sessionId: "claude-1",
    createdAt: new Date().toISOString(),
    offerUntil: new Date(Date.now() + 3_600_000).toISOString(),
    pickedAt: null,
    pickedVendor: null,
    cancelledAt: null,
    gitState: null,
    from: { id: "u1", name: "Roei" },
    to: null,
    pickedByMe: false,
    ...over,
  };
}

function setup(input: Partial<HandoffFlowInput>) {
  const client = new QueryClient();
  const props: HandoffFlowInput = {
    chat: { id: "claude-1", cwd: "/Users/me/shop" },
    newChat: null,
    running: false,
    send: vi.fn(async () => true),
    openNewChat: vi.fn(),
    fail: vi.fn(),
    read: vi.fn(async () => []),
    wait: async () => undefined,
    ...input,
  };
  const hook = renderHook((next: HandoffFlowInput) => useHandoffFlow(next), {
    initialProps: props,
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  return { ...hook, props };
}

afterEach(() => resetHandoffLinks());

describe("Hand off", () => {
  it("asks the agent for its note, then starts the picked agent on it in the same folder", async () => {
    const read = vi.fn(async () => [saved()]);
    const { result, rerender, props } = setup({ read });

    act(() => result.current.handOff("codex"));
    expect(props.send).toHaveBeenCalledWith("handoff");
    expect(result.current.handingOff).toMatchObject({
      fromId: "claude-1",
      vendor: "codex",
      folder: "/Users/me/shop",
    });

    // The note-writing answer ends: the saved handoff is read back.
    // Another chat's answer ending first is not the one Hand off asked for.
    act(() => result.current.onRunDone("other-1", "other-1"));
    expect(result.current.handingOff).not.toBeNull();
    act(() => result.current.onRunDone("claude-1", "claude-1"));
    await waitFor(() =>
      expect(props.openNewChat).toHaveBeenCalledWith("codex", "/Users/me/shop"),
    );
    expect(result.current.handingOff).toBeNull();
    // On its way in: New chat says so instead of showing its empty form.
    expect(result.current.picking).toEqual({ vendor: "codex" });

    // New chat is open on Codex in that folder: its first message picks it up.
    const send = vi.fn(async () => true);
    rerender({
      ...props,
      chat: null,
      newChat: { id: "draft-1", vendor: "codex", folder: "/Users/me/shop" },
      send,
    });
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(`handoff pick ${ID}`),
    );
    await waitFor(() => expect(result.current.picking).toBeNull());

    // The new chat's first answer ends: the link to it is kept.
    act(() => result.current.onRunDone("codex-7", "draft-1"));
    expect(readHandoffLinks()).toEqual([
      expect.objectContaining({
        handoffId: ID,
        toId: "codex-7",
        toVendor: "codex",
      }),
    ]);
  });

  it("says so when the reply saved no note, and starts nothing", async () => {
    const read = vi.fn(async () => [saved({ sessionId: "someone-else" })]);
    const { result, props } = setup({ read });
    act(() => result.current.handOff("codex"));
    act(() => result.current.onRunDone("claude-1", "claude-1"));
    await waitFor(() =>
      expect(props.fail).toHaveBeenCalledWith(
        "No handoff was saved",
        expect.stringContaining("no complete handoff note"),
      ),
    );
    expect(read).toHaveBeenCalledTimes(4);
    expect(props.openNewChat).not.toHaveBeenCalled();
  });

  it("does nothing while the agent is answering", () => {
    const { result, props } = setup({ running: true });
    act(() => result.current.handOff("codex"));
    expect(props.send).not.toHaveBeenCalled();
    expect(result.current.handingOff).toBeNull();
  });
});

describe("Pick up on New chat", () => {
  it("sends the pickup by id and links the chat it started", () => {
    const { result, props } = setup({
      chat: null,
      newChat: { id: "draft-2", vendor: "claude", folder: "/Users/me/shop" },
    });
    act(() => result.current.pickUp(saved()));
    expect(props.send).toHaveBeenCalledWith(`handoff pick ${ID}`);
    // Another chat's answer ending first links nothing.
    act(() => result.current.onRunDone("codex-3", "codex-3"));
    expect(readHandoffLinks()).toEqual([]);
    act(() => result.current.onRunDone("claude-9", "draft-2"));
    expect(readHandoffLinks()[0]).toMatchObject({
      handoffId: ID,
      toId: "claude-9",
    });
  });
});
