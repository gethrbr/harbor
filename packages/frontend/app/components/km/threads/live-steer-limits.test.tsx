// "Send now" into a running Claude Code answer, and the Claude plan limits its
// runs report, as the page shows them. The desktop app is a small fake.
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReplyBox } from "./composer";
import { notePlan, resetPlans, useLivePlan } from "./live-plan";
import { MemoryCard } from "./memory-card";
import {
  type AgentPlanUsage,
  type AgentThread,
  type ThreadRunEvent,
  type ThreadUsage,
  withLivePlan,
} from "./model";
import { activityLabel, segmentsOf } from "./stream-model";
import { LiveAnswer } from "./thread-view";
import {
  type LiveRun,
  resetRuns,
  type RunTarget,
  steersLive,
  useThreadRun,
} from "./use-thread-run";

const bridge = vi.hoisted(() => ({
  listeners: [] as ((event: unknown) => void)[],
  sent: [] as Record<string, unknown>[],
  stops: [] as string[],
  steered: [] as Record<string, unknown>[],
  /** What the app answers to "Send now"; null leaves `steerThread` out (an older app). */
  steerReply: { ok: true } as Record<string, unknown> | null,
  plan: null as unknown,
  planAsks: [] as string[],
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
    ...(bridge.steerReply === null
      ? {}
      : {
          steerThread: (request: Record<string, unknown>) => {
            bridge.steered.push(request);
            return Promise.resolve(bridge.steerReply);
          },
        }),
    agentPlan: (vendor: string) => {
      bridge.planAsks.push(vendor);
      return Promise.resolve(bridge.plan);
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

const claudeChat: RunTarget = {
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
  bridge.stops.length = 0;
  bridge.steered.length = 0;
  bridge.steerReply = { ok: true };
  bridge.plan = null;
  bridge.planAsks.length = 0;
});

afterEach(cleanup);

describe('"Send now" into a running answer', () => {
  it("sends the words to the running Claude Code with no stop, and shows them at once as yours", async () => {
    const { result } = renderHook(() =>
      useThreadRun(claudeChat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("build the page"));
    emit({ runId: "r1", threadId: "a", kind: "text", text: "Working." });
    let taken = false;
    await act(async () => {
      taken = await result.current.steer("use the grid");
    });
    expect(taken).toBe(true);
    expect(bridge.steered).toEqual([{ threadId: "a", text: "use the grid" }]);
    expect(bridge.stops).toEqual([]);
    expect(bridge.sent).toHaveLength(1);
    expect(result.current.run?.running).toBe(true);
    expect(result.current.run?.parts).toEqual([
      { kind: "text", text: "Working." },
      { kind: "said", text: "use the grid", at: expect.any(String) },
    ]);
    // Nothing waits in line: the words are in the answer already.
    expect(result.current.queue).toBeNull();
    // The answer goes on under them, and ends as one answer.
    emit({ runId: "r1", threadId: "a", kind: "text", text: "Grid it is." });
    emit({ runId: "r1", threadId: "a", kind: "done", ok: true });
    expect(result.current.run?.parts.map((part) => part.kind)).toEqual([
      "text",
      "said",
      "text",
    ]);
    expect(bridge.sent).toHaveLength(1);
  });

  it("keeps the plan a run reports, for every chat's panel", async () => {
    const { result } = renderHook(() =>
      useThreadRun(claudeChat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("build the page"));
    const seen = renderHook(() => useLivePlan("claude"));
    emit({
      runId: "r1",
      threadId: "a",
      kind: "agent-plan",
      plan: { ...plan, at: "2026-12-11T16:00:00.000Z" },
    });
    expect(seen.result.current?.limits).toEqual(plan.limits);
    // Never words in the answer.
    expect(result.current.run?.parts).toEqual([]);
  });

  it("falls back to a stop and a new turn when the app says the run cannot take it", async () => {
    bridge.steerReply = {
      ok: false,
      error: "The answer already ended, so this goes as the next turn.",
      live: false,
    };
    const { result } = renderHook(() =>
      useThreadRun(claudeChat, "edits", null, () => undefined),
    );
    await act(() => result.current.send("build the page"));
    await act(() => result.current.steer("use the grid"));
    expect(bridge.steered).toHaveLength(1);
    expect(bridge.stops).toEqual(["a"]);
  });

  it("stops and resends for Codex, an older app, or words with images", async () => {
    const codex: RunTarget = { ...claudeChat, id: "c", vendor: "codex" };
    const one = renderHook(() =>
      useThreadRun(codex, "edits", null, () => undefined),
    );
    await act(() => one.result.current.send("build the page"));
    await act(() => one.result.current.steer("use the grid"));
    expect(bridge.steered).toEqual([]);
    expect(bridge.stops).toEqual(["c"]);

    const images = [
      { id: "i1", url: "blob:1", file: new File(["x"], "a.png") },
    ] as unknown as Parameters<typeof one.result.current.steer>[1];
    const two = renderHook(() =>
      useThreadRun(claudeChat, "edits", null, () => undefined),
    );
    await act(() => two.result.current.send("build the page"));
    await act(() => two.result.current.steer("look at this", images));
    expect(bridge.steered).toEqual([]);
    expect(bridge.stops).toEqual(["c", "a"]);

    expect(steersLive("claude")).toBe(true);
    expect(steersLive("codex")).toBe(false);
    bridge.steerReply = null;
    expect(steersLive("claude")).toBe(false);
  });
});

function liveRun(parts: LiveRun["parts"]): LiveRun {
  return {
    prompt: "build the page",
    sentAt: "2026-12-11T11:00:00.000Z",
    parts,
    running: true,
    error: null,
  };
}

describe("the answer with words sent while it worked", () => {
  it("shows them as your message where they went in, marked sent while working", () => {
    render(
      <LiveAnswer
        run={liveRun([
          { kind: "text", text: "Working on the header." },
          { kind: "said", text: "use the grid", at: "2026-12-11T11:00:05Z" },
        ])}
        agent="Claude Code"
      />,
    );
    expect(screen.getByText("use the grid")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Sent while working. Claude Code reads it after its current step.",
      ),
    ).toBeInTheDocument();
  });

  it("keeps the working line on what the agent does, not on your words", () => {
    const parts: LiveRun["parts"] = [
      { kind: "tool", name: "Bash", detail: "npm test" },
      { kind: "said", text: "skip lint", at: "2026-12-11T11:00:05Z" },
    ];
    expect(activityLabel(parts)).toBe("Running npm test");
    expect(segmentsOf(parts).map((segment) => segment.kind)).toEqual([
      "tools",
      "said",
    ]);
  });
});

describe("the box while Claude Code answers", () => {
  function setup(steersLiveHere: boolean): void {
    render(
      <ReplyBox
        placeholder="Message Claude Code…"
        label="Send to Claude Code"
        hint={null}
        busy
        agent="Claude Code"
        onSubmit={vi.fn().mockResolvedValue(true)}
        onSteer={vi.fn().mockResolvedValue(true)}
        steersLive={steersLiveHere}
        onStop={vi.fn()}
        queue={null}
      />,
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Message Claude Code…" }),
      { target: { value: "use the grid" } },
    );
  }

  it('says "Send now" where the words go into the running answer', () => {
    setup(true);
    const button = screen.getByRole("button", { name: "Send now" });
    expect(button).toHaveAttribute(
      "title",
      expect.stringContaining("without stopping"),
    );
    expect(
      screen.queryByRole("button", { name: "Send now and steer" }),
    ).not.toBeInTheDocument();
  });

  it('keeps "Send now and steer" where it stops the answer', () => {
    setup(false);
    expect(
      screen.getByRole("button", { name: "Send now and steer" }),
    ).toHaveAttribute("title", expect.stringContaining("Stop Claude Code"));
  });
});

const NOW = new Date("2026-12-11T15:00:00");
const plan: AgentPlanUsage = {
  vendor: "claude",
  billing: "subscription",
  limits: [
    {
      label: "5-hour limit",
      usedPercent: 42,
      windowMinutes: 300,
      resetsAt: "2026-12-11T18:10:00",
    },
    {
      label: "Weekly limit",
      usedPercent: 83,
      windowMinutes: 10_080,
      resetsAt: "2026-12-15T09:00:00",
    },
  ],
  at: "2026-12-11T14:59:00.000Z",
};

const thread: AgentThread = {
  id: "t1",
  vendor: "claude",
  originUrl: null,
  repo: "harbor",
  branch: null,
  cwd: "/Users/me/harbor",
  at: "2026-12-11T14:00:00",
  prompts: [],
  reply: null,
  delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
};

/** A Claude Code chat as the CLI reads it: no sign-in and no limits in its transcript. */
const usage: ThreadUsage = {
  input: 100_000,
  output: 48_000,
  cacheRead: 1_000_000,
  cacheWrite: 100_000,
  models: ["claude-opus-5-5"],
  estimatedCostUsd: 3.4,
  pricesAsOf: "2026-12-11",
  turns: [],
  context: { used: 84_000, window: 200_000, model: "claude-opus-5-5" },
  billing: null,
  limits: null,
};

function showCard(): HTMLElement {
  render(
    <MemoryRouter>
      <MemoryCard
        thread={thread}
        learned={[]}
        blocked={[]}
        memory={null}
        elsewhere={[]}
        now={NOW}
        bare
        usage={usage}
      />
    </MemoryRouter>,
  );
  return screen.getByRole("region", { name: "Thread" });
}

describe("Claude plan limits in the Thread panel", () => {
  it("shows the 5-hour and weekly limits the newest run reported, warning past 80%, and no dollar figure", async () => {
    bridge.plan = plan;
    const card = showCard();
    const five = await within(card).findByText(/^42% used, resets/);
    expect(bridge.planAsks).toEqual(["claude"]);
    expect(within(card).getByText("5-hour limit")).toBeInTheDocument();
    expect(within(card).getByText("Weekly limit")).toBeInTheDocument();
    expect(five).not.toHaveClass("text-status-warning");
    expect(within(card).getByText(/^83% used, resets/)).toHaveClass(
      "text-status-warning",
    );
    expect(five).toHaveAttribute(
      "title",
      expect.stringContaining("as Claude Code last said on this computer"),
    );
    expect(within(card).queryByText(/\$3\.40/)).not.toBeInTheDocument();
  });

  it("moves when a run reports a new reading", async () => {
    const card = showCard();
    // Before any reading: the chat's own unknown billing, named as the API price.
    expect(within(card).getByText("API price")).toBeInTheDocument();
    act(() => notePlan(plan));
    await within(card).findByText(/^42% used/);
    act(() =>
      notePlan({
        ...plan,
        limits: [{ ...plan.limits[0]!, usedPercent: 91 }],
        at: "2026-12-11T15:00:00.000Z",
      }),
    );
    await waitFor(() =>
      expect(within(card).getByText(/^91% used/)).toHaveClass(
        "text-status-warning",
      ),
    );
    // An older reading never replaces a newer one.
    act(() => notePlan({ ...plan, at: "2026-12-11T10:00:00.000Z" }));
    expect(within(card).getByText(/^91% used/)).toBeInTheDocument();
  });

  it("keeps a chat's own limits (Codex records them) and leaves an API key's cost", () => {
    const own = {
      ...usage,
      billing: "subscription" as const,
      limits: [plan.limits[1]!],
    };
    expect(withLivePlan(own, plan).limits).toEqual([plan.limits[1]]);
    const key = withLivePlan(usage, { ...plan, billing: "api", limits: [] });
    expect(key.billing).toBe("api");
    expect(key.limits).toBeNull();
    expect(withLivePlan(usage, null)).toBe(usage);
  });

  it("asks the app once per agent for the kept reading", async () => {
    bridge.plan = plan;
    const first = renderHook(() => useLivePlan("claude"));
    await waitFor(() => expect(first.result.current).toEqual(plan));
    renderHook(() => useLivePlan("claude"));
    expect(bridge.planAsks).toEqual(["claude"]);
  });
});
