import { describe, expect, it } from "vitest";

import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";
import type { SessionRule } from "@/lib/api/session-rules";

import {
  carriedFrom,
  carriedWords,
  chatProjectOf,
  chatsToRead,
  conventionIdOf,
  memoryRows,
  recordWords,
  rowsFor,
  sessionAgents,
  whySent,
} from "./memory-reach";

function item(over: Partial<KnowledgeItemView> = {}): KnowledgeItemView {
  return {
    id: "i1",
    text: "Never edit an applied migration",
    source: { kind: "harbor", path: "harbor:c1", line: null },
    repoId: "p1",
    loadedBy: [],
    heading: null,
    writtenAt: null,
    topic: "",
    usedCount: 0,
    brokenCount: 0,
    ...over,
  };
}

function sent(over: Partial<SessionRule> = {}): SessionRule {
  return {
    atomId: "ka_conv_c1",
    conventionId: "c1",
    text: "Never edit an applied migration",
    alwaysOn: false,
    timesSent: 1,
    firstSentAt: "2026-12-11T09:00:00.000Z",
    status: "unchecked",
    signals: [],
    checkedBy: null,
    guardKeys: [],
    agentSaid: null,
    ...over,
  };
}

const AGENTS = ["claude", "codex", "cursor"] as const;

describe("chatProjectOf", () => {
  const repos = [
    { id: "p1", name: "harbor" },
    { id: "p2", name: "harbor-cloud" },
  ];
  it("tries the folder's name before the repo's", () => {
    expect(
      chatProjectOf({ cwd: "/Users/me/harbor", repo: "harbor-cloud" }, repos)
        ?.id,
    ).toBe("p1");
    expect(
      chatProjectOf({ cwd: "/tmp/x", repo: "harbor-cloud" }, repos)?.id,
    ).toBe("p2");
    expect(chatProjectOf({ cwd: null, repo: null }, repos)).toBeNull();
  });
});

describe("sessionAgents", () => {
  it("reads the listed chats and each switch's sessions, the list first", () => {
    const agents = sessionAgents(
      [
        { id: "a", vendor: "claude" },
        { id: "b", vendor: "something-else" },
      ],
      [
        {
          id: "a",
          segments: [
            { sessionId: "a", vendor: "codex", at: "" },
            { sessionId: "c", vendor: "codex", at: "x" },
          ],
        },
      ],
    );
    expect(agents.get("a")).toBe("claude");
    expect(agents.has("b")).toBe(false);
    expect(agents.get("c")).toBe("codex");
  });
});

describe("whySent", () => {
  it("says always on, the words matched, or picked for the project", () => {
    expect(whySent({ alwaysOn: true, matched: ["x"] })).toBe(
      "Sent with every prompt",
    );
    expect(whySent({ alwaysOn: false, matched: ["migration"] })).toBe(
      'Your prompt said "migration"',
    );
    expect(whySent({ alwaysOn: false, matched: ["a", "b", "c"] })).toBe(
      'Your prompt said "a", "b" and "c"',
    );
    expect(whySent({ alwaysOn: false })).toBe("Picked for this project");
  });
});

describe("carriedFrom", () => {
  const agentOf = new Map([
    ["claude-chat", "claude" as const],
    ["codex-chat", "codex" as const],
  ]);
  const origin = { sessionId: "claude-chat", at: "2026-12-09T12:00:00.000Z" };

  it("is a carry across agents when another agent's chat taught it", () => {
    const carried = carriedFrom(
      origin,
      { sessions: ["codex-chat"], agent: "codex" },
      agentOf,
    );
    expect(carried).toEqual({
      sessionId: "claude-chat",
      at: origin.at,
      from: "claude",
      crossAgent: true,
    });
    expect(
      carriedWords(carried!, (id) => (id === "claude" ? "Claude Code" : id)),
    ).toBe("Learned in Claude Code on Dec 9");
  });

  it("is nothing for a rule learned in this chat, or with no origin", () => {
    expect(
      carriedFrom(
        origin,
        { sessions: ["claude-chat"], agent: "claude" },
        agentOf,
      ),
    ).toBeNull();
    expect(
      carriedFrom(null, { sessions: [], agent: null }, agentOf),
    ).toBeNull();
  });

  it("never names an agent this Mac does not know", () => {
    const carried = carriedFrom(
      { sessionId: "elsewhere", at: origin.at },
      { sessions: ["codex-chat"], agent: "codex" },
      agentOf,
    );
    expect(carried?.from).toBeNull();
    expect(carried?.crossAgent).toBe(false);
    expect(carriedWords(carried!, (id) => id)).toBe(
      "Learned in another chat on Dec 9",
    );
  });

  it("is the same agent's carry, not a cross-agent one, between two chats of one agent", () => {
    expect(
      carriedFrom(
        origin,
        { sessions: ["other-claude"], agent: "claude" },
        agentOf,
      )?.crossAgent,
    ).toBe(false);
  });
});

describe("memoryRows", () => {
  const agentOf = new Map([
    ["s-claude", "claude" as const],
    ["s-codex", "codex" as const],
  ]);

  it("keeps this project's rules and every project's, Harbor's and the files'", () => {
    const rows = memoryRows(
      [
        item({ id: "here" }),
        item({
          id: "all",
          text: "Use pnpm",
          repoId: null,
          source: { kind: "harbor", path: "harbor:c2", line: null },
        }),
        item({
          id: "other",
          text: "Other project",
          repoId: "p9",
          source: { kind: "harbor", path: "harbor:c3", line: null },
        }),
        item({
          id: "file",
          text: "Run the tests",
          source: { kind: "claude-md", path: "/r/CLAUDE.md", line: 3 },
          loadedBy: ["claude"],
        }),
        item({
          id: "skill",
          text: "a skill",
          source: { kind: "skill", path: "/s/SKILL.md", line: null },
        }),
      ],
      "p1",
      [...AGENTS],
      [],
      agentOf,
      {},
    );
    expect(rows.map((row) => row.item.id).sort()).toEqual([
      "all",
      "file",
      "here",
    ]);
    const file = rows.find((row) => row.item.id === "file")!;
    // A file is loaded by the agents that read it.
    expect(file.readers).toEqual(["claude"]);
    expect(file.received).toEqual(["claude"]);
    expect(file.conventionId).toBeNull();
    const harbor = rows.find((row) => row.item.id === "here")!;
    expect(harbor.readers).toEqual([...AGENTS]);
    expect(harbor.here).toBe(true);
    expect(rows.find((row) => row.item.id === "all")!.here).toBe(false);
  });

  it("marks who got it in a chat here, who taught it, and puts what stopped commands first", () => {
    const rows = memoryRows(
      [
        item({ id: "used", usedCount: 30 }),
        item({
          id: "stopper",
          text: "Never force push",
          usedCount: 2,
          source: { kind: "harbor", path: "harbor:c2", line: null },
        }),
      ],
      "p1",
      [...AGENTS],
      [
        sent({ conventionId: "c1", sessions: ["s-codex"] }),
        sent({
          conventionId: "c2",
          sessions: ["s-claude", "s-codex"],
          signals: [
            { kind: "guard", at: "x", mode: "BLOCK", program: "git" },
            { kind: "guard", at: "y", mode: "OBSERVE", program: "git" },
          ],
        }),
      ],
      agentOf,
      { c1: { sessionId: "s-claude", at: "2026-12-09T10:00:00.000Z" } },
    );
    expect(rows.map((row) => row.item.id)).toEqual(["stopper", "used"]);
    expect(rows[0]!.stops).toBe(1);
    expect(rows[0]!.received).toEqual(["claude", "codex"]);
    expect(rows[1]!.received).toEqual(["codex"]);
    expect(rows[1]!.origin).toEqual({
      sessionId: "s-claude",
      at: "2026-12-09T10:00:00.000Z",
      from: "claude",
    });
    expect(rowsFor(rows, "cursor")).toHaveLength(2);
    expect(rowsFor(rows, null)).toHaveLength(2);
  });

  it("narrows to one agent's rules", () => {
    const rows = memoryRows(
      [
        item({
          id: "file",
          source: { kind: "agents-md", path: "/r/AGENTS.md", line: 1 },
          loadedBy: ["codex"],
        }),
      ],
      "p1",
      [...AGENTS],
      [],
      agentOf,
      {},
    );
    expect(rowsFor(rows, "claude")).toEqual([]);
    expect(rowsFor(rows, "codex")).toHaveLength(1);
  });
});

describe("recordWords", () => {
  it("says only what happened", () => {
    expect(recordWords({ used: 14, broke: 1, stops: 2 })).toBe(
      "Sent 14 times · Broke once · Stopped 2 commands",
    );
    expect(recordWords({ used: 2, broke: 0, stops: 1 })).toBe(
      "Sent twice · Stopped 1 command",
    );
    expect(recordWords({ used: 0, broke: 0, stops: 0 })).toBe("Not sent yet");
  });
});

describe("chatsToRead", () => {
  it("takes the newest chat of each agent first, then the newest of the rest", () => {
    expect(
      chatsToRead(
        [
          { id: "c1", vendor: "claude", at: "2026-12-11T10:00:00Z" },
          { id: "c2", vendor: "claude", at: "2026-12-11T09:00:00Z" },
          { id: "c3", vendor: "claude", at: "2026-12-11T08:00:00Z" },
          { id: "x1", vendor: "codex", at: "2026-12-01T08:00:00Z" },
        ],
        3,
      ),
    ).toEqual(["c1", "x1", "c2"]);
  });
});

describe("conventionIdOf", () => {
  it("reads a Harbor rule's id from its path, and nothing from a file", () => {
    expect(conventionIdOf(item())).toBe("c1");
    expect(
      conventionIdOf(
        item({ source: { kind: "claude-md", path: "/CLAUDE.md", line: 1 } }),
      ),
    ).toBeNull();
  });
});
