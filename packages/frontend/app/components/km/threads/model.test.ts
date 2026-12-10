import { describe, expect, it } from "vitest";

import {
  type AgentThread,
  chatLines,
  filterThreads,
  promptTitle,
  snapshotLines,
  type ThreadEvent,
  type ThreadMessage,
  threadTitle,
} from "./model";

const user = (text: string, at: string): ThreadMessage => ({
  role: "user",
  text,
  at,
});
const agent = (text: string, at: string): ThreadMessage => ({
  role: "agent",
  text,
  at,
});
const event = (kind: ThreadEvent["kind"], at: string): ThreadEvent => ({
  kind,
  at,
});

function thread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "s1",
    vendor: "claude",
    originUrl: null,
    repo: "harbor-cloud",
    branch: "main",
    cwd: "/Users/me/harbor",
    at: "2026-12-10T10:10:00.000Z",
    prompts: [{ text: "fix the login", at: "2026-12-10T10:00:00.000Z" }],
    reply: "Fixed it.",
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
}

describe("chatLines", () => {
  it("puts each of Harbor's events before the first message after it", () => {
    const lines = chatLines(
      [
        user("one", "2026-12-10T10:00:00.000Z"),
        agent("ok", "2026-12-10T10:01:00.000Z"),
        user("two", "2026-12-10T10:05:00.000Z"),
      ],
      [event("update", "2026-12-10T10:03:00.000Z")],
    );
    expect(lines.map((line) => line.kind)).toEqual([
      "message",
      "message",
      "event",
      "message",
    ]);
  });

  it("folds events of one kind in a row into one line with a count", () => {
    const lines = chatLines(
      [user("go", "2026-12-10T10:00:00.000Z")],
      [
        event("update", "2026-12-10T10:01:00.000Z"),
        event("update", "2026-12-10T10:02:00.000Z"),
        event("update", "2026-12-10T10:03:00.000Z"),
      ],
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ kind: "event", count: 3 });
  });

  it("keeps the first prompt's rules but drops other events older than the first shown message", () => {
    const lines = chatLines(
      [user("later words", "2026-12-10T12:00:00.000Z")],
      [
        event("start", "2026-12-10T09:00:00.000Z"),
        event("update", "2026-12-10T09:30:00.000Z"),
      ],
    );
    expect(
      lines.map((line) =>
        line.kind === "event" ? line.event.kind : "message",
      ),
    ).toEqual(["start", "message"]);
  });

  it("sorts events that arrive out of order", () => {
    const lines = chatLines(
      [
        user("a", "2026-12-10T10:00:00.000Z"),
        user("b", "2026-12-10T10:10:00.000Z"),
      ],
      [
        event("afterCompact", "2026-12-10T10:20:00.000Z"),
        event("update", "2026-12-10T10:05:00.000Z"),
      ],
    );
    expect(
      lines.map((line) => (line.kind === "event" ? line.event.kind : "m")),
    ).toEqual(["m", "update", "m", "afterCompact"]);
  });
});

describe("snapshotLines", () => {
  it("draws the kept prompts, Harbor's counts and the last reply in order", () => {
    const lines = snapshotLines(
      thread({
        delivery: { start: 1, updates: 4, afterCompact: 2, nothingNew: 3 },
      }),
    );
    expect(
      lines.map((line) =>
        line.kind === "event"
          ? `${line.event.kind}:${line.count}`
          : line.message.role,
      ),
    ).toEqual(["start:1", "user", "update:4", "afterCompact:2", "agent"]);
  });

  it("leaves out what did not happen", () => {
    const lines = snapshotLines(
      thread({
        reply: null,
        delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
      }),
    );
    expect(lines.map((line) => line.kind)).toEqual(["message"]);
  });
});

describe("titles", () => {
  it("drops image markers and keeps a link's host", () => {
    expect(
      promptTitle("[Image #2] look at https://www.linear.app/a/b please"),
    ).toBe("look at linear.app please");
  });

  it("takes the first prompt with words in it", () => {
    expect(
      threadTitle(
        thread({
          prompts: [
            { text: "[Image #1]", at: "2026-12-10T10:00:00.000Z" },
            { text: "why is this red", at: "2026-12-10T10:01:00.000Z" },
          ],
        }),
      ),
    ).toBe("why is this red");
  });
});

describe("filterThreads", () => {
  it("filters by project and agent", () => {
    const threads = [
      thread({ id: "a", repo: "sway", vendor: "claude" }),
      thread({ id: "b", repo: "harbor-cloud", vendor: "codex" }),
    ];
    expect(
      filterThreads(threads, { query: "", repo: "sway", agent: null }).map(
        (t) => t.id,
      ),
    ).toEqual(["a"]);
    expect(
      filterThreads(threads, { query: "", repo: null, agent: "codex" }).map(
        (t) => t.id,
      ),
    ).toEqual(["b"]);
  });
});
