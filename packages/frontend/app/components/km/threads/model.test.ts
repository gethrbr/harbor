import { describe, expect, it } from "vitest";

import { canPlan, effortsFor } from "./composer-options";
import {
  agentIdOf,
  agentName,
  type AgentThread,
  chatLines,
  filterThreads,
  isWritableAgent,
  logoIdOf,
  promptTitle,
  newChatFolders,
  recentFolders,
  snapshotLines,
  type ThreadBlock,
  type ThreadEvent,
  type ThreadLearning,
  type ThreadMessage,
  threadTitle,
} from "./model";

const learning = (messageIndex: number | null): ThreadLearning => ({
  id: `c${messageIndex}`,
  shortId: null,
  text: "Use pnpm, never npm.",
  kind: "CONVENTION",
  status: "staged",
  createdAt: "2026-12-10T10:00:30.000Z",
  sessionId: "s1",
  said: null,
  recommendationId: null,
  rule: null,
  messageIndex,
});
const block = (messageIndex: number | null): ThreadBlock => ({
  at: "2026-12-10T10:06:00.000Z",
  outcome: "denied",
  mode: "block",
  via: "command",
  subject: "npm publish",
  ruleId: "g1",
  rule: "Never publish from a laptop.",
  code: null,
  messageIndex,
});

const user = (text: string, at: string | null): ThreadMessage => ({
  role: "user",
  text,
  at,
});
const agent = (text: string, at: string | null): ThreadMessage => ({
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

describe("Antigravity, an agent whose chats Harbor runs and whose rules it reads", () => {
  it("has a logo and a name, and the box writes to it, in plan mode too", () => {
    expect(logoIdOf("antigravity")).toBe("antigravity");
    expect(agentName("antigravity")).toBe("Antigravity");
    expect(isWritableAgent("antigravity")).toBe(true);
    expect(canPlan("antigravity")).toBe(true);
    // Its models carry the level in their id: no effort picker.
    expect(effortsFor("antigravity")).toEqual([]);
  });

  it("is an agent Harbor's knowledge reads, so its rules go to it by id", () => {
    expect(agentIdOf("antigravity")).toBe("antigravity");
  });

  it("leaves other agents as they were, and an unknown one with no logo", () => {
    expect(logoIdOf("gemini")).toBe("gemini");
    expect(agentName("gemini")).toBe("Gemini CLI");
    expect(logoIdOf("toString")).toBeNull();
    expect(agentName("someone-new")).toBe("someone-new");
  });
});

describe("chatLines", () => {
  const talk = [
    user("use pnpm", "2026-12-10T10:00:00.000Z"),
    agent("ok", "2026-12-10T10:01:00.000Z"),
    user("ship it", "2026-12-10T10:05:00.000Z"),
    agent("blocked", "2026-12-10T10:07:00.000Z"),
  ];
  const shape = (lines: ReturnType<typeof chatLines>): string[] =>
    lines.map((line) =>
      line.kind === "message" ? line.message.text : line.kind,
    );

  it("puts what Harbor learned and stopped under the person's message of that turn", () => {
    const lines = chatLines(talk, [], {
      learned: [learning(0)],
      blocked: [block(2)],
    });
    expect(shape(lines)).toEqual([
      "use pnpm",
      "learned",
      "ok",
      "ship it",
      "stopped",
      "blocked",
    ]);
  });

  it("puts a learning or stop with no message where its time falls", () => {
    const lines = chatLines(talk, [], {
      learned: [learning(null)],
      blocked: [block(99)],
    });
    expect(shape(lines)).toEqual([
      "use pnpm",
      "learned",
      "ok",
      "ship it",
      "stopped",
      "blocked",
    ]);
  });

  it("keeps a learning from words not shown here off the foot, so a new answer does not bring it back", () => {
    // Learned before this chat's first message (in an earlier part of it).
    const older = { ...learning(7), createdAt: "2026-12-10T09:00:00.000Z" };
    const lines = chatLines(talk, [], { learned: [older] });
    expect(shape(lines)).toEqual([
      "learned",
      "use pnpm",
      "ok",
      "ship it",
      "blocked",
    ]);
  });

  it("puts one with no message at the foot when it is newer than every line", () => {
    const newest = { ...learning(null), createdAt: "2026-12-10T11:00:00.000Z" };
    const lines = chatLines(talk, [], { learned: [newest] });
    expect(shape(lines).at(-1)).toBe("learned");
  });

  it("keeps Harbor's lines with their turn in a chat whose older messages have no time (Antigravity)", () => {
    const untimed = [
      user("old ask", null),
      agent("old answer", null),
      user("new ask", "2026-12-10T10:05:00.000Z"),
      agent("new answer", null),
    ];
    const lines = chatLines(
      untimed,
      [
        { kind: "start", at: "2026-12-10T09:00:00.000Z" },
        { kind: "update", at: "2026-12-10T09:30:00.000Z" },
      ],
      {
        learned: [{ ...learning(null), createdAt: "2026-12-10T09:40:00.000Z" }],
      },
    );
    // The first prompt's rules open the chat; the older update and learning stay
    // before the newer ask, never under the newest answer.
    expect(shape(lines)).toEqual([
      "event",
      "old ask",
      "old answer",
      "event",
      "learned",
      "new ask",
      "new answer",
    ]);
  });

  it("draws the chat as before when Harbor could not be asked", () => {
    expect(shape(chatLines(talk, [], { learned: null }))).toEqual(
      talk.map((message) => message.text),
    );
  });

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
          : line.kind === "message"
            ? line.message.role
            : line.kind,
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
  it("names the app's pickup words instead of showing the handoff id", () => {
    expect(promptTitle("handoff pick cmxjc70hh03b5p9j1wzv0a1b2")).toBe(
      "Picked up a handoff",
    );
    expect(promptTitle("handoff pick")).toBe("handoff pick");
  });

  it("drops image markers and keeps a link's host", () => {
    expect(
      promptTitle("[Image #2] look at https://www.linear.app/a/b please"),
    ).toBe("look at linear.app please");
  });

  it("takes the first substantive prompt, as a title", () => {
    expect(
      threadTitle(
        thread({
          prompts: [
            { text: "[Image #1]", at: "2026-12-10T10:00:00.000Z" },
            { text: "ok yalla lets continue", at: "2026-12-10T10:01:00.000Z" },
            { text: "why is this button red?", at: "2026-12-10T10:02:00.000Z" },
          ],
        }),
      ),
    ).toBe("Why is this button red");
  });

  it("is the CLI's title when it gave one, else '<agent> chat in <repo>'", () => {
    expect(threadTitle(thread({ title: "Fix the cart total" }))).toBe(
      "Fix the cart total",
    );
    expect(
      threadTitle(
        thread({
          repo: "shop",
          prompts: [{ text: "yes", at: "2026-12-10T10:00:00.000Z" }],
        }),
      ),
    ).toBe("Claude Code chat in shop");
  });

  it("leaves out a chat Harbor carried in, in the old formats and the fence", () => {
    const at = "2026-12-10T10:00:00.000Z";
    const titleOf = (...texts: string[]): string =>
      threadTitle(thread({ prompts: texts.map((text) => ({ text, at })) }));
    expect(
      titleOf(
        'This chat carries on from an earlier chat with you, "Cart". Here is that chat:\n\n<earlier-chat>\nMe: hi\n</earlier-chat>\n\nCarry on from there. My next message:\n\nadd the tax line',
      ),
    ).toBe("Add the tax line");
    expect(
      titleOf(
        "Harbor moved this chat back to you from Codex.\n\nMe: hi\n\nThat is all Harbor carried. My next message:\n\nship the release notes",
      ),
    ).toBe("Ship the release notes");
    // Kept cut short before its end: all carried, so the next prompt names it.
    expect(
      titleOf(
        "Harbor moved this chat to you from Codex.\n\nMe: hi",
        "now write the tests",
      ),
    ).toBe("Write the tests");
    expect(
      titleOf(
        "<carried_chat>\nHarbor moved this chat to you from Codex.\n</carried_chat>\nfix the cart",
      ),
    ).toBe("Fix the cart");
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

  it("finds a chat by its title and by an ask no longer in the kept prompts", () => {
    const threads = [
      thread({ id: "a", title: "Ship the billing page", prompts: [] }),
      thread({ id: "b", asks: ["rename the webhook queue"], prompts: [] }),
      thread({ id: "c" }),
    ];
    const ids = (query: string): string[] =>
      filterThreads(threads, { query, repo: null, agent: null }).map(
        (t) => t.id,
      );
    expect(ids("billing")).toEqual(["a"]);
    expect(ids("webhook")).toEqual(["b"]);
  });
});

describe("recentFolders", () => {
  it("skips a worktree Harbor made for one chat", () => {
    expect(
      recentFolders([
        thread({ id: "w", cwd: "/Users/me/.harbor-worktrees/harbor-a1b2c3" }),
        thread({ id: "s2" }),
      ]),
    ).toEqual(["/Users/me/harbor"]);
  });
});

describe("newChatFolders", () => {
  it("lists a project no chat ran in yet, after the chats' folders", () => {
    expect(
      newChatFolders(
        ["/Users/me/harbor"],
        ["/Users/me/zeta", "/Users/me/harbor", "/Users/me/alpha"],
      ),
    ).toEqual(["/Users/me/harbor", "/Users/me/alpha", "/Users/me/zeta"]);
  });

  it("puts a folder just picked first when it is in neither list", () => {
    expect(
      newChatFolders(["/Users/me/harbor"], [], "/Users/me/Harbor Chats"),
    ).toEqual(["/Users/me/Harbor Chats", "/Users/me/harbor"]);
    expect(
      newChatFolders(["/Users/me/harbor"], [], "/Users/me/harbor"),
    ).toEqual(["/Users/me/harbor"]);
  });
});
