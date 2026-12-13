import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  CHAT_EFFORT_LIMIT,
  canPlan,
  readChatEfforts,
  readEfforts,
  effortsFor,
  writeChatEffort,
  runEffortFor,
  runModeFor,
  takesEffort,
  writeEffort,
} from "./composer-options";
import type { ThreadRunEvent } from "./model";
import { PlanCard } from "./plan-card";
import {
  BUILD_PLAN_EVENT,
  planFor,
  planOf,
  resetPlans,
  setPlan,
} from "./plans";
import { resetRuns, type RunTarget, useThreadRun } from "./use-thread-run";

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

const chat: RunTarget = {
  id: "a",
  vendor: "claude",
  cwd: "/w",
  newChat: false,
};

beforeEach(() => {
  resetRuns();
  resetPlans();
  bridge.listeners.length = 0;
  bridge.sent.length = 0;
  window.localStorage.clear();
});

describe("what each agent can be asked", () => {
  it("plans on the six agents Harbor runs, and falls back to Look only elsewhere", () => {
    for (const vendor of [
      "claude",
      "codex",
      "cursor",
      "copilot",
      "gemini",
      "opencode",
    ]) {
      expect(canPlan(vendor)).toBe(true);
    }
    expect(canPlan("mystery")).toBe(false);
    expect(runModeFor("plan", "mystery")).toBe("ask");
    expect(runModeFor("plan", "codex")).toBe("plan");
    expect(runModeFor("edits", "mystery")).toBe("edits");
  });

  it("sends effort only to Claude Code, Codex and Copilot", () => {
    expect(["claude", "codex", "copilot"].every(takesEffort)).toBe(true);
    expect(["cursor", "gemini", "opencode"].some(takesEffort)).toBe(false);
    expect(runEffortFor("high", "gemini")).toBeNull();
    expect(runEffortFor("high", "codex")).toBe("high");
  });

  it("offers each agent the levels its CLI takes", () => {
    const all = ["low", "medium", "high", "xhigh", "max"];
    // `claude --help`, and every model `codex debug models` lists.
    expect(effortsFor("claude")).toEqual(all);
    expect(effortsFor("codex")).toEqual(all);
    // Copilot's levels depend on the model: the three every model takes.
    expect(effortsFor("copilot")).toEqual(["low", "medium", "high"]);
    for (const none of ["cursor", "gemini", "opencode"]) {
      expect(effortsFor(none)).toEqual([]);
    }
    expect(runEffortFor("max", "claude")).toBe("max");
    expect(runEffortFor("max", "codex")).toBe("max");
    // A level from another agent never goes to one that would refuse it.
    expect(runEffortFor("max", "copilot")).toBeNull();
  });

  it("keeps the last effort per agent on this computer, for New chat", () => {
    writeEffort("claude", "high");
    writeEffort("codex", "low");
    writeEffort("codex", null);
    expect(readEfforts()).toEqual({ claude: "high" });
    window.localStorage.setItem("harbor.threads.effort", '{"claude":"--x"}');
    expect(readEfforts()).toEqual({});
  });

  it("keeps each chat's own effort: High in one chat leaves the others alone", () => {
    writeChatEffort("chat-a", "high");
    writeChatEffort("chat-b", "max");
    expect(readChatEfforts()).toEqual({ "chat-a": "high", "chat-b": "max" });
    // Back to Default forgets it: that chat runs on its agent's own setting.
    writeChatEffort("chat-a", null);
    expect(readChatEfforts()).toEqual({ "chat-b": "max" });
    window.localStorage.setItem(
      "harbor.threads.chatEffort",
      '{"chat-c":"--x","chat-d":"low"}',
    );
    expect(readChatEfforts()).toEqual({ "chat-d": "low" });
  });

  it("keeps the newest chats' picks once there are too many", () => {
    window.localStorage.removeItem("harbor.threads.chatEffort");
    for (let at = 0; at <= CHAT_EFFORT_LIMIT; at += 1) {
      writeChatEffort(`chat-${at}`, "low");
    }
    const kept = readChatEfforts();
    expect(Object.keys(kept)).toHaveLength(CHAT_EFFORT_LIMIT);
    expect(kept["chat-0"]).toBeUndefined();
    expect(kept[`chat-${CHAT_EFFORT_LIMIT}`]).toBe("low");
  });
});

describe("a plan-mode run", () => {
  it("sends the mode and effort, and leaves the agent's handed-over plan", async () => {
    const { result } = renderHook(() =>
      useThreadRun(chat, "plan", null, () => undefined, "high"),
    );
    await act(() => result.current.send("tidy the cart"));
    expect(bridge.sent[0]).toMatchObject({ mode: "plan", effort: "high" });
    emit({ runId: "r1", threadId: "a", kind: "text", text: "Reading." });
    emit({
      runId: "r1",
      threadId: "a",
      kind: "plan",
      text: "1. Split cart.ts",
    });
    expect(planFor("a")).toBeNull();
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(planFor("a")).toEqual({
      text: "1. Split cart.ts",
      fromTool: true,
      vendor: "claude",
    });
  });

  it("takes the last words as the plan for an agent that plans in plain text", async () => {
    const codex: RunTarget = { ...chat, vendor: "codex" };
    const { result } = renderHook(() =>
      useThreadRun(codex, "plan", null, () => undefined),
    );
    await act(() => result.current.send("tidy the cart"));
    expect(bridge.sent[0]).not.toHaveProperty("effort");
    emit({ runId: "r1", threadId: "a", kind: "text", text: "1. Read\n2. Fix" });
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(planFor("a")).toMatchObject({
      text: "1. Read\n2. Fix",
      fromTool: false,
    });
  });

  it("leaves no plan for a stopped run, nor for any other mode", async () => {
    const { result, rerender } = renderHook(
      ({ mode }: { mode: "plan" | "edits" }) =>
        useThreadRun(chat, mode, null, () => undefined),
      { initialProps: { mode: "plan" } },
    );
    await act(() => result.current.send("one"));
    emit({ runId: "r1", threadId: "a", kind: "text", text: "half" });
    emit({
      runId: "r1",
      threadId: "a",
      kind: "done",
      ok: false,
      error: "Stopped.",
    });
    expect(planFor("a")).toBeNull();
    rerender({ mode: "edits" });
    await act(() => result.current.send("two"));
    emit({ runId: "r2", threadId: "a", kind: "text", text: "Done." });
    emit({ runId: "r2", threadId: "a", kind: "done", ok: true });
    expect(planFor("a")).toBeNull();
  });

  it("clears the plan on the next message, and sends in another mode when asked", async () => {
    setPlan("a", { text: "1. x", fromTool: true, vendor: "claude" });
    const { result } = renderHook(() =>
      useThreadRun(chat, "plan", null, () => undefined),
    );
    await act(() =>
      result.current.send("Go ahead with the plan.", [], { mode: "edits" }),
    );
    expect(bridge.sent[0]).toMatchObject({ mode: "edits" });
    expect(planFor("a")).toBeNull();
  });

  it("reads a plan from the tool first, else the last words", () => {
    expect(planOf(" 1. a ", [{ kind: "text", text: "x" }])).toEqual({
      text: "1. a",
      fromTool: true,
    });
    expect(
      planOf(null, [
        { kind: "text", text: "first" },
        { kind: "tool" },
        { kind: "text", text: " last " },
      ]),
    ).toEqual({ text: "last", fromTool: false });
    expect(planOf(null, [{ kind: "tool" }])).toBeNull();
  });
});

describe("PlanCard", () => {
  it("shows a handed-over plan with Build this and Keep planning", () => {
    setPlan("a", {
      text: "1. Split cart.ts",
      fromTool: true,
      vendor: "claude",
    });
    render(<PlanCard threadId="a" />);
    expect(
      screen.getByRole("region", { name: "Proposed plan" }),
    ).toHaveTextContent("Split cart.ts");
    const built = vi.fn();
    const onBuild = (event: Event): void =>
      built((event as CustomEvent<unknown>).detail);
    window.addEventListener(BUILD_PLAN_EVENT, onBuild);
    fireEvent.click(screen.getByRole("button", { name: /Build this/ }));
    window.removeEventListener(BUILD_PLAN_EVENT, onBuild);
    expect(built).toHaveBeenCalledWith("a");
    fireEvent.click(screen.getByRole("button", { name: "Keep planning" }));
    expect(screen.queryByRole("region", { name: "Proposed plan" })).toBeNull();
  });

  it("points at a plan already in the chat instead of repeating it", () => {
    setPlan("a", { text: "1. Read", fromTool: false, vendor: "codex" });
    render(<PlanCard threadId="a" />);
    expect(screen.getByText("Codex proposed a plan above")).toBeInTheDocument();
    expect(screen.queryByText("1. Read")).toBeNull();
  });

  it("shows nothing without a plan", () => {
    const { container } = render(<PlanCard threadId="b" />);
    expect(container).toBeEmptyDOMElement();
  });
});
