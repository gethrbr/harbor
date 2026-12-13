import { afterEach, describe, expect, it } from "vitest";

import type { SessionRule } from "@/lib/api/session-rules";

import {
  groupWords,
  hasTraveled,
  markTraveled,
  railGroups,
  railMarks,
  stateWord,
  travelKey,
  warningWords,
} from "./memory-rail-model";
import type { ChatLine, ThreadLearning } from "./model";

function rule(over: Partial<SessionRule> = {}): SessionRule {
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

function learned(over: Partial<ThreadLearning> = {}): ChatLine {
  return {
    kind: "learned",
    learning: {
      id: "l1",
      shortId: null,
      text: "Use pnpm",
      kind: "CONVENTION",
      status: "staged",
      createdAt: "2026-12-11T09:05:00.000Z",
      sessionId: "s1",
      said: null,
      recommendationId: null,
      rule: null,
      messageIndex: null,
      ...over,
    },
  };
}

const BASE = {
  sessions: ["s1"],
  agent: "codex" as const,
  agentOf: new Map([["claude-chat", "claude" as const]]),
};

describe("railMarks", () => {
  it("lists what was sent and what was learned here, in the order they arrived", () => {
    const marks = railMarks({
      ...BASE,
      rules: [
        rule({ conventionId: "c2", firstSentAt: "2026-12-11T09:10:00.000Z" }),
        rule({ alwaysOn: true }),
      ],
      lines: [learned()],
    });
    expect(marks.map((mark) => mark.key)).toEqual([
      "rule:c1",
      "learned:l1",
      "rule:c2",
    ]);
    expect(marks[0]!.why).toBe("Sent with every prompt");
    expect(marks[1]!.state).toBe("learned");
    expect(stateWord(marks[1]!)).toBe("Learned here");
    expect(marks[2]!.state).toBe("sent");
    expect(stateWord(marks[2]!)).toBeNull();
  });

  it("folds a learning into the rule it became, and drops one taken back", () => {
    const marks = railMarks({
      ...BASE,
      rules: [rule()],
      lines: [
        learned({ rule: { type: "convention", id: "c1" } }),
        learned({ id: "gone", status: "dismissed" }),
      ],
    });
    expect(marks).toHaveLength(1);
    expect(marks[0]!.state).toBe("learned");
    expect(marks[0]!.learnedHere).toBe(true);
  });

  it("says a rule came from another agent's chat", () => {
    const [mark] = railMarks({
      ...BASE,
      rules: [
        rule({
          learnedIn: {
            sessionId: "claude-chat",
            at: "2026-12-09T12:00:00.000Z",
          },
        }),
      ],
      lines: [],
    });
    expect(mark!.carried).toMatchObject({ from: "claude", crossAgent: true });
  });

  it("turns a rule amber when the guard stopped a call or a turn was sent back for it", () => {
    const marks = railMarks({
      ...BASE,
      rules: [
        rule({ guardKeys: ["g1"] }),
        rule({ conventionId: "c2", guardKeys: ["g2"] }),
      ],
      lines: [
        {
          kind: "stopped",
          block: {
            at: "2026-12-11T09:20:00.000Z",
            outcome: "denied",
            mode: "block",
            via: "command",
            subject: "git push --force",
            ruleId: "g1",
            rule: "Never force push",
            code: null,
            messageIndex: null,
          },
        },
        {
          kind: "sent-back",
          sentBack: {
            at: "2026-12-11T09:30:00.000Z",
            mode: "hold",
            via: "file",
            subject: "Edit db/migrations/001.sql",
            ruleId: "c2",
            rule: "Never edit an applied migration",
            messageIndex: null,
          },
        },
      ],
    });
    expect(marks.map((mark) => mark.state)).toEqual(["warning", "warning"]);
    expect(stateWord(marks[0]!)).toBe("Stopped");
    expect(warningWords(marks[0]!.warning!)).toBe("Stopped git push --force");
    expect(stateWord(marks[1]!)).toBe("Sent back");
  });

  it("keeps a stop whose rule was not in the sent list as its own amber mark", () => {
    const [mark] = railMarks({
      ...BASE,
      rules: [],
      lines: [
        {
          kind: "stopped",
          block: {
            at: "2026-12-11T09:20:00.000Z",
            outcome: "asked",
            mode: "hold",
            via: "command",
            subject: "rm -rf build",
            ruleId: "g9",
            rule: "Ask before deleting",
            code: null,
            messageIndex: null,
          },
        },
      ],
    });
    expect(mark).toMatchObject({
      key: "stop:g9",
      text: "Ask before deleting",
      state: "warning",
    });
    expect(stateWord(mark!)).toBe("Held");
  });

  it("marks a broken rule amber from the server's own record", () => {
    const [mark] = railMarks({
      ...BASE,
      rules: [rule({ status: "broke" })],
      lines: [],
    });
    expect(stateWord(mark!)).toBe("Broke");
  });
});

describe("the travel plays once", () => {
  afterEach(() => window.localStorage.clear());

  it("is kept per rule and agent", () => {
    const key = travelKey("c1", "codex");
    expect(hasTraveled(key)).toBe(false);
    markTraveled(key);
    expect(hasTraveled(key)).toBe(true);
    expect(hasTraveled(travelKey("c1", "cursor"))).toBe(false);
  });
});

describe("railGroups", () => {
  it("leads with what happened here, then counts the rest by where they came from", () => {
    const marks = railMarks({
      ...BASE,
      rules: [
        rule({ conventionId: "p1" }),
        rule({ conventionId: "p2" }),
        rule({
          conventionId: "k1",
          learnedIn: {
            sessionId: "claude-chat",
            at: "2026-12-09T12:00:00.000Z",
          },
        }),
        rule({ conventionId: "b1", status: "broke" }),
      ],
      lines: [learned()],
    });
    const groups = railGroups(marks);
    const name = (id: string): string => (id === "claude" ? "Claude Code" : id);
    expect(groups.map((group) => groupWords(group, name))).toEqual([
      "1 rule broke here",
      "1 learned in this chat",
      "1 learned in Claude Code chats",
      "2 project rules",
    ]);
  });
});
