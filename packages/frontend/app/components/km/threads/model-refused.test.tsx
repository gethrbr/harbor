/**
 * An agent that refuses the model a run went with (its account's plan lacks
 * it): the run starts on one the account has when none is picked, and after
 * a refusal the chat offers one click to send the same message again on the
 * account's next model.
 */
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { refusedRetry, startModel } from "./account-models";
import type { AgentCatalogEntry, ThreadRunEvent } from "./model";
import { LiveAnswer } from "./thread-view";
import {
  resetRuns,
  type RunTarget,
  sendAgainOn,
  useThreadRun,
} from "./use-thread-run";

/** Codex's words when the account's plan lacks the model (seen live, 2026-12-15). */
const REFUSED =
  "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";

const codex: AgentCatalogEntry = {
  vendor: "codex",
  name: "Codex",
  installed: true,
  version: "0.172.0",
  models: [
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", onAccount: false },
  ],
  defaultModel: "gpt-6-luna",
  settingNotOnAccount: "gpt-6.2-sol",
};

describe("startModel", () => {
  it("starts on the account's model when the agent's own setting is not on it", () => {
    expect(startModel(codex, null)).toBe("gpt-6-luna");
  });

  it("keeps a picked model, and the agent's own default when it is usable or unknown", () => {
    expect(startModel(codex, "gpt-5.6-luna")).toBe("gpt-5.6-luna");
    expect(
      startModel({ ...codex, settingNotOnAccount: undefined }, null),
    ).toBeNull();
    expect(startModel(undefined, null)).toBeNull();
  });
});

describe("refusedRetry", () => {
  it("names the model refused and the account's first other one", () => {
    expect(refusedRetry(REFUSED, "gpt-6.2-sol", codex)).toEqual({
      model: "gpt-6.2-sol",
      to: { id: "gpt-6-luna", label: "GPT-6 Luna" },
    });
    // The account's first model refused too: the next one it lists.
    expect(refusedRetry(REFUSED, "gpt-6-luna", codex)?.to?.id).toBe(
      "gpt-5.6-luna",
    );
  });

  it("reads the model from the error when the run went on the agent's default", () => {
    expect(
      refusedRetry(REFUSED, null, { ...codex, settingNotOnAccount: undefined })
        ?.model,
    ).toBe("gpt-6.2-sol");
  });

  it("offers nothing for other errors, and no model when the account lists none", () => {
    expect(refusedRetry("Codex is not signed in.", null, codex)).toBeNull();
    expect(refusedRetry(null, null, codex)).toBeNull();
    expect(
      refusedRetry(REFUSED, "gpt-6.2-sol", { ...codex, models: [] })?.to,
    ).toBeNull();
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

const chat: RunTarget = { id: "a", vendor: "codex", cwd: "/w", newChat: false };
const NEW_ID = "6c3e1f0a-2b4d-4e8f-9a1b-2c3d4e5f6a7b";

describe("sendAgainOn", () => {
  beforeEach(() => {
    resetRuns();
    bridge.listeners.length = 0;
    bridge.sent.length = 0;
  });

  it("sends the same message to the same chat on the new model", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", "gpt-6.2-sol", () => undefined, "high"),
    );
    await act(() => result.current.send("ship the fix"));
    emit({
      runId: "r1",
      threadId: "a",
      kind: "done",
      ok: false,
      error: REFUSED,
    });
    expect(result.current.run).toMatchObject({
      error: REFUSED,
      model: "gpt-6.2-sol",
    });
    await act(async () => {
      expect(sendAgainOn("a", "gpt-6-luna")).toBe(true);
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({
      id: "a",
      vendor: "codex",
      text: "ship the fix",
      mode: "edits",
      model: "gpt-6-luna",
      effort: "high",
      newChat: false,
    });
    expect(result.current.run).toMatchObject({
      running: true,
      error: null,
      model: "gpt-6-luna",
    });
  });

  it("sends a relay's first message again with the chat it carried, to the new chat", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", null, () => undefined),
    );
    const to: RunTarget = {
      id: NEW_ID,
      vendor: "codex",
      cwd: "/w",
      newChat: true,
    };
    await act(() =>
      result.current.send("Claude Code ran out. Carry on.", [], {
        preface: "The chat so far: fix the login.",
        to: { target: to, model: "gpt-6.2-sol", effort: null },
      }),
    );
    emit({
      runId: "r1",
      threadId: NEW_ID,
      kind: "done",
      ok: false,
      error: REFUSED,
    });
    await act(async () => {
      expect(sendAgainOn(NEW_ID, "gpt-6-luna")).toBe(true);
      await Promise.resolve();
    });
    expect(bridge.sent[1]).toMatchObject({
      id: NEW_ID,
      newChat: true,
      model: "gpt-6-luna",
      text: "The chat so far: fix the login.\n\nClaude Code ran out. Carry on.",
    });
  });

  it("does nothing while an answer runs or after one that ended well", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("go"));
    expect(sendAgainOn("a", "gpt-6-luna")).toBe(false);
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(sendAgainOn("a", "gpt-6-luna")).toBe(false);
    expect(sendAgainOn("nowhere", "gpt-6-luna")).toBe(false);
    expect(bridge.sent).toHaveLength(1);
  });
});

describe("the line under a refused model's error", () => {
  const failed = {
    prompt: "ship the fix",
    sentAt: "2026-12-15T11:00:00.000Z",
    parts: [],
    running: false,
    error: REFUSED,
    model: "gpt-6.2-sol",
  };

  it("says it plainly and tries again on the account's model in one click", () => {
    const onRetry = vi.fn();
    render(
      <LiveAnswer
        run={failed}
        agent="Codex"
        modelRetry={{
          agent: "Codex",
          model: "gpt-6.2-sol",
          to: { id: "gpt-6-luna", label: "GPT-6 Luna" },
          onRetry,
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(REFUSED);
    expect(
      screen.getByText("Codex can't use gpt-6.2-sol on this account."),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Try again with GPT-6 Luna" }),
    );
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("points to the box when the account lists no other model", () => {
    render(
      <LiveAnswer
        run={failed}
        agent="Codex"
        modelRetry={{
          agent: "Codex",
          model: "gpt-6.2-sol",
          to: null,
          onRetry: () => undefined,
        }}
      />,
    );
    expect(screen.getByText(/Pick another model in the box\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
  });

  it("shows nothing more for any other error", () => {
    render(
      <LiveAnswer
        run={{ ...failed, error: "Codex is not signed in." }}
        agent="Codex"
      />,
    );
    expect(screen.queryByText(/on this account/)).toBeNull();
  });
});
