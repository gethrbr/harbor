import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type AgentThread,
  chatLines,
  type ThreadBackgroundTask,
  type ThreadMessage,
  type ThreadSubagent,
} from "./model";
import { RunningStrip, runningParts, type RunningNow } from "./running-strip";
import { ThreadView } from "./thread-view";
import type { LiveRun } from "./use-thread-run";

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));

const START = "2026-12-13T10:00:00.000Z";

function agent(over: Partial<ThreadSubagent> = {}): ThreadSubagent {
  return {
    id: "toolu_1",
    agentId: "a1",
    description: "Build Harbor Code capture rig",
    type: "general-purpose",
    name: null,
    background: true,
    status: "running",
    startedAt: START,
    endedAt: null,
    durationMs: null,
    steps: 1,
    lastStep: null,
    recentSteps: [],
    answer: null,
    messageIndex: 0,
    ...over,
  };
}

function task(over: Partial<ThreadBackgroundTask> = {}): ThreadBackgroundTask {
  return {
    id: "bg1",
    tool: "Monitor",
    what: "gh pr checks 289",
    since: START,
    ...over,
  };
}

const NOTHING: RunningNow = { agents: [], background: [] };

const labels = (now: RunningNow): string[] =>
  runningParts(now).map((part) => part.label);

describe("the running strip's words", () => {
  it("names the subagents still working, and only those", () => {
    expect(
      labels({
        ...NOTHING,
        agents: [
          agent(),
          agent({ id: "2", description: "Read the CI logs" }),
          agent({ id: "3", description: "Old one", status: "done" }),
        ],
      }),
    ).toEqual([
      "2 agents working: Build Harbor Code capture rig, Read the CI logs",
    ]);
    expect(labels({ ...NOTHING, agents: [agent()] })).toEqual([
      "1 agent working: Build Harbor Code capture rig",
    ]);
  });

  it("says the background work, one by what it does, several by how many", () => {
    expect(labels({ ...NOTHING, background: [task()] })).toEqual([
      "Watching in the background: gh pr checks 289",
    ]);
    expect(
      labels({
        ...NOTHING,
        background: [
          task(),
          task({ id: "bg2", tool: "Bash", what: "npm run build" }),
        ],
      }),
    ).toEqual(["2 tasks in the background: gh pr checks 289, npm run build"]);
  });

  it("is nothing when nothing runs", () => {
    expect(
      runningParts({ ...NOTHING, agents: [agent({ status: "done" })] }),
    ).toEqual([]);
  });
});

describe("the running strip", () => {
  it("shows nothing while nothing runs", () => {
    render(<RunningStrip now={NOTHING} onJump={vi.fn()} />);
    expect(screen.queryByRole("group", { name: "Running now" })).toBeNull();
  });

  it("is one button per part, joined by a dot, each taking you to its work", () => {
    const onJump = vi.fn();
    render(
      <RunningStrip
        now={{
          agents: [agent()],
          background: [task()],
        }}
        onJump={onJump}
      />,
    );
    const strip = screen.getByRole("group", { name: "Running now" });
    expect(strip).toHaveTextContent(
      "1 agent working: Build Harbor Code capture rig·Watching in the background: gh pr checks 289",
    );
    fireEvent.click(screen.getByRole("button", { name: /1 agent working/ }));
    fireEvent.click(screen.getByRole("button", { name: /Watching/ }));
    expect(onJump.mock.calls.map(([target]) => target)).toEqual([
      "agents",
      "background",
    ]);
  });
});

const THREAD: AgentThread = {
  id: "s1",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: START,
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const MESSAGES: ThreadMessage[] = [
  { role: "user", text: "build the rig", at: START },
  { role: "agent", text: "Started an agent on it.", at: START },
];

function view(props: {
  agents?: ThreadSubagent[];
  background?: ThreadBackgroundTask[];
  live?: LiveRun | null;
}): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThreadView
        thread={THREAD}
        title="Rig"
        lines={chatLines(MESSAGES, [], { subagents: props.agents ?? [] })}
        note={null}
        live={props.live ?? null}
        background={props.background ?? []}
        composer={{ disabledReason: null, hint: null, send: vi.fn() }}
      />
    </QueryClientProvider>,
  );
}

describe("the running strip in a chat", () => {
  const scrolled: Element[] = [];
  afterEach(() => {
    scrolled.length = 0;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const watchScroll = (): void => {
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
      this: Element,
    ) {
      scrolled.push(this);
    });
  };

  it("is not there when nothing in the chat runs", () => {
    view({ agents: [agent({ status: "done", durationMs: 1000 })] });
    expect(screen.queryByRole("group", { name: "Running now" })).toBeNull();
  });

  it("takes you to the subagents block and lights it", () => {
    watchScroll();
    view({ agents: [agent()] });
    fireEvent.click(screen.getByRole("button", { name: /1 agent working/ }));
    const block = screen.getByRole("region", { name: "Subagents" });
    expect(scrolled).toEqual([block]);
    expect(block).toHaveAttribute("data-spotlight");
  });

  it("takes you to the background line, and the light goes after a moment", () => {
    vi.useFakeTimers();
    watchScroll();
    view({ background: [task()] });
    fireEvent.click(
      screen.getByRole("button", { name: /Watching in the background/ }),
    );
    const line = document.querySelector("[data-background-work]");
    expect(scrolled).toEqual([line]);
    expect(line).toHaveAttribute("data-spotlight");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(line).not.toHaveAttribute("data-spotlight");
  });

  it("says nothing while only the answer runs: its Thinking line has the clock", () => {
    view({
      live: {
        prompt: "one more step",
        sentAt: new Date(Date.now() - 72_000).toISOString(),
        parts: [],
        running: true,
        error: null,
      },
    });
    expect(screen.queryByRole("group", { name: "Running now" })).toBeNull();
    expect(screen.queryByText(/is answering/)).toBeNull();
  });
});
