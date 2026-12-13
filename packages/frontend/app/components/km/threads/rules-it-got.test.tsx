import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { SessionRule } from "@/lib/api/session-rules";

import { MemoryCard } from "./memory-card";
import type { AgentThread, ThreadBlock } from "./model";
import { markRules, RulesItGotList } from "./rules-it-got";

function rule(over: Partial<SessionRule> = {}): SessionRule {
  return {
    atomId: "ka_conv_c1",
    conventionId: "c1",
    text: "Never force push to master",
    alwaysOn: false,
    timesSent: 2,
    firstSentAt: "2026-12-11T09:00:00.000Z",
    status: "unchecked",
    signals: [],
    checkedBy: null,
    guardKeys: [],
    agentSaid: null,
    ...over,
  };
}

function stop(over: Partial<ThreadBlock> = {}): ThreadBlock {
  return {
    at: "2026-12-11T09:05:00.000Z",
    outcome: "denied",
    mode: "block",
    via: "command",
    subject: "git push --force",
    ruleId: "git-force-push",
    rule: "Never force push",
    code: null,
    messageIndex: null,
    ...over,
  };
}

describe("markRules", () => {
  it("never says no problem seen without a check that could fail", () => {
    const [marked] = markRules([rule({ agentSaid: "applied" })], [], []);
    expect(marked).toMatchObject({
      mark: "unchecked",
      word: "Not checked",
      basis: "the agent says it applied it",
    });
  });

  it("says no problem seen when the guard watched and never fired", () => {
    const [marked] = markRules(
      [rule({ status: "ok", checkedBy: "guard", guardKeys: ["g1"] })],
      [],
      [],
    );
    expect(marked?.mark).toBe("ok");
    expect(marked?.word).toBe("No problem seen");
  });

  it("turns a guarded rule to broke on a stop on this machine, by its guard key", () => {
    const [marked] = markRules(
      [rule({ status: "ok", guardKeys: ["g1", "git-force-push"] })],
      [stop()],
      [],
    );
    expect(marked).toMatchObject({
      mark: "broke",
      basis: "the guard stopped `git push --force`",
    });
    const [other] = markRules([rule({ guardKeys: ["other"] })], [stop()], []);
    expect(other?.mark).toBe("unchecked");
  });

  it("reads server fires, file flags and corrections", () => {
    const marked = markRules(
      [
        rule({
          atomId: "a",
          status: "broke",
          signals: [
            {
              kind: "guard",
              at: "x",
              mode: "OBSERVE",
              program: "rm",
            },
          ],
        }),
        rule({ atomId: "b", guardKeys: ["no-migration-edit"] }),
        rule({
          atomId: "c",
          status: "broke",
          signals: [
            { kind: "correction", at: "x", text: "too long", named: false },
          ],
        }),
        rule({
          atomId: "d",
          status: "broke",
          signals: [
            { kind: "correction", at: "x", text: "wrong colour", named: true },
          ],
        }),
      ],
      [],
      [
        {
          path: "prisma/migrations/1/migration.sql",
          ruleIds: ["no-migration-edit"],
        },
      ],
    );
    const byId = new Map(marked.map((entry) => [entry.rule.atomId, entry]));
    expect(byId.get("a")?.basis).toBe(
      "the guard saw a `rm` call against it and only noted it",
    );
    expect(byId.get("b")).toMatchObject({
      mark: "broke",
      basis: "this chat changed prisma/migrations/1/migration.sql",
    });
    expect(byId.get("c")).toMatchObject({
      mark: "maybe",
      word: "Maybe broke",
    });
    expect(byId.get("d")?.basis).toBe('you corrected it: "wrong colour"');
  });

  it("puts breaks first, then no problem seen, then not checked", () => {
    const marked = markRules(
      [
        rule({ atomId: "u" }),
        rule({ atomId: "o", status: "ok" }),
        rule({
          atomId: "b",
          status: "broke",
          signals: [{ kind: "guard", at: "x", mode: "BLOCK", program: "git" }],
        }),
      ],
      [],
      [],
    );
    expect(marked.map((entry) => entry.rule.atomId)).toEqual(["b", "o", "u"]);
  });
});

describe("RulesItGotList", () => {
  it("shows each rule on two lines with its word, five before Show all", () => {
    const rules = Array.from({ length: 7 }, (_, index) =>
      rule({ atomId: `r${index}`, text: `Rule ${index}` }),
    );
    rules[0] = rule({
      atomId: "r0",
      text: "Rule 0",
      status: "ok",
    });
    render(<RulesItGotList marked={markRules(rules, [], [])} />);

    const section = screen.getByRole("region", { name: "Rules it got" });
    expect(within(section).getByText("7")).toBeTruthy();
    expect(within(section).getAllByRole("listitem")).toHaveLength(6);
    expect(within(section).getByText("No problem seen")).toBeTruthy();
    expect(within(section).getAllByText("Not checked")).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: "Show all 7" }));
    expect(within(section).getAllByText("Not checked")).toHaveLength(6);
  });
});

describe("MemoryCard", () => {
  it("draws the rules section where the card's body puts it", () => {
    const thread: AgentThread = {
      id: "t1",
      vendor: "claude",
      originUrl: null,
      repo: null,
      branch: null,
      cwd: null,
      at: "2026-12-11T14:00:00",
      prompts: [],
      reply: null,
      delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    };
    render(
      <MemoryCard
        thread={thread}
        learned={[]}
        blocked={[]}
        memory={null}
        elsewhere={[]}
        rulesGot={<RulesItGotList marked={markRules([rule()], [], [])} />}
      />,
    );
    expect(screen.getByRole("region", { name: "Rules it got" })).toBeTruthy();
  });
});
