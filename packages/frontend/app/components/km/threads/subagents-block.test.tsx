import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subagentAnnouncement } from "./chat-announcer";
import {
  chatLines,
  hasRunningSubagent,
  keepLearned,
  type ThreadDetail,
  type ThreadLearning,
  type ThreadMessage,
  type ThreadSubagent,
} from "./model";
import {
  ChatSubagents,
  subagentMeta,
  subagentsHeadline,
} from "./subagents-block";

const START = "2026-12-12T10:00:00.000Z";

function agent(over: Partial<ThreadSubagent> = {}): ThreadSubagent {
  return {
    id: "toolu_1",
    agentId: "a1",
    description: "Find the config loader",
    type: "Explore",
    name: null,
    background: false,
    status: "running",
    startedAt: START,
    endedAt: null,
    durationMs: null,
    steps: 2,
    lastStep: { name: "Read", detail: "/repo/src/app.ts" },
    recentSteps: [
      { name: "Grep", detail: "loadConfig" },
      { name: "Read", detail: "/repo/src/app.ts" },
    ],
    answer: null,
    messageIndex: 0,
    ...over,
  };
}

const done = (over: Partial<ThreadSubagent> = {}): ThreadSubagent =>
  agent({
    status: "done",
    endedAt: "2026-12-12T10:02:14.000Z",
    durationMs: 134_000,
    answer: "It is in **src/config.ts**.",
    ...over,
  });

describe("the subagents block's words", () => {
  it("says how many work, and how many finished and how long it took", () => {
    expect(
      subagentsHeadline([agent(), agent({ id: "2" }), agent({ id: "3" })]),
    ).toBe("3 agents working");
    expect(subagentsHeadline([agent(), done({ id: "2" })])).toBe(
      "1 agent working, 1 done",
    );
    expect(
      subagentsHeadline([
        done(),
        done({ id: "2", endedAt: "2026-12-12T10:01:00.000Z" }),
        done({ id: "3", status: "failed" }),
      ]),
    ).toBe("3 agents finished, 1 failed, 2m 14s");
  });

  it("says a running row's last step and a finished row's duration", () => {
    expect(subagentMeta(agent())).toBe("Reading app.ts");
    expect(subagentMeta(agent({ lastStep: null }))).toBe("Starting");
    expect(subagentMeta(done())).toBe("2m 14s");
    expect(subagentMeta(done({ status: "stopped" }))).toBe("Stopped");
  });

  it("knows when a chat has one still running, to read it again", () => {
    expect(hasRunningSubagent(undefined)).toBe(false);
    const base = {
      id: "s",
      vendor: "claude",
      source: "transcript" as const,
      messages: [],
      events: [],
      truncated: false,
    };
    expect(hasRunningSubagent({ ...base, subagents: [done()] })).toBe(false);
    expect(hasRunningSubagent({ ...base, subagents: [done(), agent()] })).toBe(
      true,
    );
  });
});

describe("chatLines with subagents", () => {
  const messages: ThreadMessage[] = [
    { role: "user", text: "first", at: "2026-12-12T09:59:00.000Z" },
    { role: "agent", text: "ok", at: "2026-12-12T09:59:10.000Z" },
    { role: "user", text: "research", at: "2026-12-12T09:59:50.000Z" },
    { role: "agent", text: "I sent 2 researchers.", at: START },
  ];

  it("draws one block per turn, under the ask that started it", () => {
    const lines = chatLines(messages, [], {
      subagents: [
        agent({ id: "a", messageIndex: 2 }),
        agent({ id: "b", messageIndex: 2 }),
        agent({ id: "c", messageIndex: 0 }),
      ],
    });
    expect(lines.map((line) => line.kind)).toEqual([
      "message",
      "agents",
      "message",
      "message",
      "agents",
      "message",
    ]);
    const second = lines[4];
    expect(
      second?.kind === "agents" && second.agents.map((each) => each.id),
    ).toEqual(["a", "b"]);
  });
});

describe("ChatSubagents", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-12-12T10:00:42.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows one 32px row per agent: kind, task, last step and a ticking clock", () => {
    render(
      <ChatSubagents
        agents={[agent(), agent({ id: "toolu_2", type: "general-purpose" })]}
      />,
    );
    expect(screen.getByText("2 agents working")).toBeTruthy();
    const rows = screen.getAllByRole("button");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).toContain("h-8");
      expect(row.getAttribute("aria-expanded")).toBe("false");
    }
    expect(within(rows[0]!).getByText("Explore")).toBeTruthy();
    expect(within(rows[1]!).getByText("Agent")).toBeTruthy();
    expect(within(rows[0]!).getByText("Reading app.ts")).toBeTruthy();
    expect(within(rows[0]!).getByText("0:42")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(within(rows[0]!).getByText("0:45")).toBeTruthy();
  });

  it("opens a row to its steps and its answer, from the keyboard too", () => {
    render(<ChatSubagents agents={[done()]} />);
    const row = screen.getByRole("button", {
      name: "Explore: Find the config loader, done",
    });
    expect(screen.queryByText("Answer")).toBeNull();
    row.focus();
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(row.getAttribute("aria-controls")!);
    expect(panel).toBeTruthy();
    expect(within(panel!).getByText("Answer")).toBeTruthy();
    expect(within(panel!).getByText("src/config.ts").tagName).toBe("STRONG");
    expect(within(panel!).getByText("loadConfig")).toBeTruthy();
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
  });

  it("says how many earlier steps are not listed", () => {
    render(<ChatSubagents agents={[done({ steps: 9 })]} />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("7 earlier steps")).toBeTruthy();
  });

  it("updates a row in place as it finishes, keeping the rows and their height", () => {
    const { rerender } = render(
      <ChatSubagents agents={[agent(), agent({ id: "toolu_2" })]} />,
    );
    const before = screen.getAllByRole("button");
    rerender(<ChatSubagents agents={[done(), agent({ id: "toolu_2" })]} />);
    const after = screen.getAllByRole("button");
    expect(after).toHaveLength(2);
    // The same elements, so nothing below them is drawn again or moves.
    expect(after[0]).toBe(before[0]);
    expect(after[0]!.className).toContain("h-8");
    expect(screen.getByText("1 agent working, 1 done")).toBeTruthy();
    expect(within(after[0]!).getByText("2m 14s")).toBeTruthy();
    expect(after[0]!.closest("li")?.getAttribute("data-status")).toBe("done");
  });

  it("keeps the task's own direction for right-to-left words", () => {
    render(<ChatSubagents agents={[agent({ description: "בדוק את הקוד" })]} />);
    expect(screen.getByText("בדוק את הקוד").getAttribute("dir")).toBe("auto");
  });
});

describe("subagentAnnouncement", () => {
  it("says which ones finished, only once they were seen running", () => {
    const before = new Map([
      ["a", { status: "running" as const }],
      ["b", { status: "running" as const }],
      ["c", { status: "done" as const }],
    ]);
    const now = new Map([
      ["a", { status: "done" as const, label: "Researcher" }],
      ["b", { status: "running" as const, label: "Explore" }],
      ["c", { status: "done" as const, label: "Agent" }],
      ["d", { status: "failed" as const, label: "Agent" }],
    ]);
    expect(subagentAnnouncement(before, now)).toBe("Researcher finished.");
    expect(subagentAnnouncement(now, now)).toBeNull();
  });
});

describe("keepLearned", () => {
  const base: ThreadDetail = {
    id: "s",
    vendor: "claude",
    source: "transcript",
    messages: [{ role: "user", text: "hi", at: START }],
    events: [],
    truncated: false,
  };
  const learning = { id: "l1", messageIndex: 0 } as unknown as ThreadLearning;

  it("keeps what Harbor learned when a re-read came before Harbor's answer", () => {
    const before = { ...base, learned: [learning] };
    const fresh = { ...base, learned: null, learnedLate: true as const };
    expect(keepLearned(before, fresh)).toMatchObject({
      learned: [learning],
      learnedLate: undefined,
    });
    // A re-read that has its own answer, or a first read, is taken as it is.
    expect(keepLearned(before, { ...base, learned: [] }).learned).toEqual([]);
    expect(keepLearned(undefined, fresh)).toBe(fresh);
    // Older messages cut off the front: the indexes no longer fit.
    const cut = {
      ...fresh,
      truncated: true,
      messages: [...base.messages, ...base.messages],
    };
    expect(keepLearned(before, cut)).toBe(cut);
  });
});
