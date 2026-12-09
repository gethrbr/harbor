// Who gets what: one row per rules file or skill, each agent "gets it" or "misses".
import { describe, expect, it } from "vitest";

import type {
  AgentId,
  KnowledgeItemView,
  SkillView,
} from "@/lib/api/knowledge-contract";

import {
  differs,
  HARBOR_ROW,
  ruleFileRows,
  ruleReach,
  skillRowName,
  skillRows,
} from "./who-gets-what";

const AGENTS: AgentId[] = ["claude", "codex", "cursor", "copilot"];

function rule(
  id: string,
  path: string,
  repoId: string | null,
  loadedBy: AgentId[],
  kind: KnowledgeItemView["source"]["kind"] = "claude-md",
  text = `Rule ${id}`,
): KnowledgeItemView {
  return {
    id,
    text,
    source: { kind, path, line: 1 },
    repoId,
    loadedBy,
    heading: null,
    writtenAt: null,
    topic: "",
    usedCount: null,
    brokenCount: 0,
  };
}

function skill(
  name: string,
  agent: AgentId,
  plugin: string | null = null,
  repoId: string | null = null,
): SkillView {
  return {
    agent,
    name,
    source: plugin ? "plugin" : "user",
    path: `/s/${name}`,
    plugin,
    repoId,
    tokens: 10,
    uses30: 0,
    description: null,
  };
}

const items = [
  rule(
    "a",
    "/Users/me/.claude/CLAUDE.md",
    null,
    ["claude"],
    "global-claude-md",
  ),
  rule(
    "b",
    "/Users/me/.claude/CLAUDE.md",
    null,
    ["claude"],
    "global-claude-md",
  ),
  rule("c", "/Users/me/shop/CLAUDE.md", "shop", ["claude", "cursor"]),
  rule("d", "/Users/me/shop/AGENTS.md", "shop", AGENTS, "agents-md"),
  rule("e", "/Users/me/shop/AGENTS.md", "shop", AGENTS, "agents-md"),
];

describe("ruleFileRows", () => {
  it("makes one row per rules file, with its rules and every agent that reads it", () => {
    const rows = ruleFileRows(items, AGENTS, null);
    expect(rows.map((r) => [r.key, r.count, r.readers])).toEqual([
      ["/Users/me/.claude/CLAUDE.md", 2, ["claude"]],
      ["/Users/me/shop/AGENTS.md", 2, AGENTS],
      ["/Users/me/shop/CLAUDE.md", 1, ["claude", "cursor"]],
    ]);
  });

  it("narrows to the picked project", () => {
    const rows = ruleFileRows(items, AGENTS, "shop");
    expect(rows.map((r) => r.key)).toEqual([
      "/Users/me/shop/AGENTS.md",
      "/Users/me/shop/CLAUDE.md",
    ]);
  });

  it("shows Harbor's own rules as one row every agent gets", () => {
    const rows = ruleFileRows(
      [rule("h", "harbor://rules/h", "shop", [], "harbor")],
      AGENTS,
      null,
    );
    expect(rows).toEqual([
      { key: HARBOR_ROW, place: "shop", count: 1, readers: AGENTS },
    ]);
  });

  it("leaves out notes and skills", () => {
    const rows = ruleFileRows(
      [
        rule(
          "n",
          "/Users/me/.claude/projects/x/memory/n.md",
          "shop",
          ["claude"],
          "claude-memory",
        ),
      ],
      AGENTS,
      null,
    );
    expect(rows).toEqual([]);
  });
});

describe("ruleReach", () => {
  it("counts rules and what each agent gets, the same words in one project once", () => {
    const twice = [
      ...items,
      rule(
        "f",
        "/Users/me/shop/AGENTS.md",
        "shop",
        AGENTS,
        "agents-md",
        "Rule c",
      ),
    ];
    const reach = ruleReach(twice, AGENTS, null);
    expect(reach.total).toBe(5);
    expect(Object.fromEntries(reach.byAgent)).toEqual({
      claude: 5,
      codex: 3,
      cursor: 3,
      copilot: 3,
    });
  });
});

describe("skillRows", () => {
  it("makes one row per skill with the agents that have it, and one row per plugin", () => {
    const rows = skillRows(
      [
        skill("cook", "claude"),
        skill("cook", "codex"),
        skill("a", "claude", "posthog@official"),
        skill("b", "claude", "posthog@official"),
      ],
      AGENTS,
      null,
    );
    expect(rows.map((r) => [skillRowName(r.key), r.count, r.readers])).toEqual([
      ["posthog plugin", 2, ["claude"]],
      ["cook", 1, ["claude", "codex"]],
    ]);
  });

  it("narrows to the picked project", () => {
    const rows = skillRows(
      [skill("cook", "claude"), skill("deploy", "claude", null, "shop")],
      AGENTS,
      "shop",
    );
    expect(rows.map((r) => skillRowName(r.key))).toEqual(["deploy"]);
  });
});

describe("differs", () => {
  it("is true only when some agent misses the row", () => {
    const [global, shared] = ruleFileRows(items, AGENTS, null);
    expect(global && differs(global, AGENTS)).toBe(true);
    expect(shared && differs(shared, AGENTS)).toBe(false);
  });
});
