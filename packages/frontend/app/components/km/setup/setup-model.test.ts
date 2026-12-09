// "Your AI setup": which agent reads what in each place, and where one misses
// rules the others get. The shapes mirror a real Mac: a main CLAUDE.md only
// Claude reads, a project with only a CLAUDE.md, a project with both files
// where Claude misses AGENTS.md, and a project with notes and nothing else.
import { describe, expect, it } from "vitest";

import type {
  AgentId,
  Finding,
  KnowledgeItemView,
  SkillView,
  SourceKind,
} from "@/lib/api/knowledge-contract";

import {
  agentStatuses,
  gapFinding,
  homePath,
  installedSkills,
  rulesByHeading,
  setupRows,
  statusLine,
  statusParts,
  type SetupInput,
  usesOf,
} from "./setup-model";

const AGENTS: AgentId[] = ["claude", "codex", "cursor", "copilot"];
const HOME = "/Users/dev";

let next = 0;
function rules(
  n: number,
  kind: SourceKind,
  path: string,
  repoId: string | null,
  loadedBy: AgentId[],
  extra: Partial<KnowledgeItemView> = {},
): KnowledgeItemView[] {
  return Array.from({ length: n }, (_, line) => ({
    id: `r${next++}`,
    text: `Rule ${line}`,
    source: { kind, path, line: line + 1 },
    repoId,
    loadedBy,
    heading: null,
    writtenAt: null,
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
    ...extra,
  }));
}

function skill(
  agent: AgentId,
  repoId: string | null,
  uses30: number | null,
  extra: Partial<SkillView> = {},
): SkillView {
  return {
    agent,
    name: `s${next++}`,
    source: repoId ? "project" : "user",
    path: `${HOME}/s${next}/SKILL.md`,
    plugin: null,
    repoId,
    tokens: 10,
    uses30,
    description: null,
    ...extra,
  };
}

const ITEMS: KnowledgeItemView[] = [
  ...rules(44, "global-claude-md", `${HOME}/.claude/CLAUDE.md`, null, [
    "claude",
  ]),
  ...rules(5, "claude-memory", `${HOME}/.claude/memory/a.md`, null, ["claude"]),
  ...rules(34, "claude-md", `${HOME}/harbor/CLAUDE.md`, "harbor", [
    "claude",
    "cursor",
  ]),
  ...rules(2, "claude-md", `${HOME}/harbor/packages/web/CLAUDE.md`, "harbor", [
    "claude",
    "cursor",
  ]),
  ...rules(
    9,
    "claude-memory",
    `${HOME}/.claude/projects/harbor/m.md`,
    "harbor",
    ["claude"],
  ),
  ...rules(14, "agents-md", `${HOME}/myhealth/AGENTS.md`, "myhealth", [
    "codex",
    "cursor",
    "copilot",
  ]),
  ...rules(5, "claude-md", `${HOME}/myhealth/CLAUDE.md`, "myhealth", [
    "claude",
    "cursor",
  ]),
  ...rules(7, "agents-md", `${HOME}/worlds/AGENTS.md`, "worlds", AGENTS),
  ...rules(
    3,
    "claude-memory",
    `${HOME}/.claude/projects/stocks/m.md`,
    "stocks",
    ["claude"],
  ),
];

const SHARE_MYHEALTH: Finding = {
  id: "f-share",
  kind: "share",
  repoId: "myhealth",
  short: "19 rules only some of your agents know",
  question: "",
  why: "",
  evidence: [
    {
      text: "x",
      path: `${HOME}/myhealth/AGENTS.md`,
      line: 1,
      loadedBy: ["codex", "cursor", "copilot"],
    },
  ],
  proof: null,
  thinker: null,
  options: [],
  status: "open",
};
const MISSED_MYHEALTH: Finding = {
  ...SHARE_MYHEALTH,
  id: "f-missed",
  kind: "missed",
};

function input(extra: Partial<SetupInput> = {}): SetupInput {
  return {
    agents: AGENTS,
    items: ITEMS,
    skills: [],
    findings: [],
    repos: [],
    isOpen: (f) => f.status === "open",
    ...extra,
  };
}

const cell = (
  rows: ReturnType<typeof setupRows>,
  place: string,
  agent: AgentId,
) => {
  const found = rows
    .find((r) => r.id === place)
    ?.cells.find((c) => c.agent === agent);
  if (!found) throw new Error(`no cell ${place}/${agent}`);
  return found;
};

describe("setupRows", () => {
  it("puts Everywhere first, then projects by name", () => {
    const rows = setupRows(input());
    expect(rows.map((r) => r.name)).toEqual([
      "All projects",
      "harbor",
      "myhealth",
      "stocks",
      "worlds",
    ]);
  });

  it("counts what is written in each place for the row header", () => {
    const harbor = setupRows(input()).find((r) => r.id === "harbor");
    expect(harbor).toMatchObject({ rules: 36, notes: 9 });
    expect(harbor?.files.map((f) => [f.name, f.rules.length])).toEqual([
      ["CLAUDE.md", 34],
      ["packages/web/CLAUDE.md", 2],
    ]);
  });

  it("marks a project where an agent reads nothing as a gap, naming the file it lacks", () => {
    const codex = cell(setupRows(input()), "harbor", "codex");
    expect(codex.state).toBe("gap");
    expect(codex.rules).toBe(0);
    expect(codex.gap?.reason).toBe(
      "No AGENTS.md here, so Codex gets none of your 36 rules.",
    );
  });

  it("marks an agent that misses a file the others read, with what it misses", () => {
    const claude = cell(setupRows(input()), "myhealth", "claude");
    expect(claude.state).toBe("gap");
    expect(claude.rules).toBe(5);
    expect(claude.gap?.reason).toBe(
      "Claude Code doesn't read AGENTS.md, so it misses 14 of your 19 rules.",
    );
    expect(claude.files.map((f) => f.name)).toEqual(["CLAUDE.md"]);
  });

  it("is all clear where an agent reads every file", () => {
    const rows = setupRows(input());
    expect(cell(rows, "myhealth", "cursor")).toMatchObject({
      state: "all",
      rules: 19,
      gap: null,
    });
    for (const agent of AGENTS)
      expect(cell(rows, "worlds", agent).state).toBe("all");
  });

  it("is not a gap where nothing is written for agents", () => {
    const rows = setupRows(input());
    for (const agent of AGENTS) {
      expect(cell(rows, "stocks", agent)).toMatchObject({
        state: "empty",
        gap: null,
      });
    }
    expect(cell(rows, "stocks", "claude").notes).toBe(3);
  });

  it("flags every agent that does not read the files for all projects", () => {
    const rows = setupRows(input());
    expect(cell(rows, "everywhere", "claude")).toMatchObject({
      state: "all",
      rules: 44,
      notes: 5,
    });
    expect(cell(rows, "everywhere", "codex").gap?.reason).toBe(
      "Codex doesn't read ~/.claude/CLAUDE.md, so it gets none of your 44 rules for All projects.",
    );
    // Cursor and Copilot read no file for all projects: the same gap, so
    // the grid, the agent cards and the Agents page agree.
    expect(cell(rows, "everywhere", "cursor")).toMatchObject({
      state: "gap",
      gap: { missed: 44, of: 44 },
    });
    expect(cell(rows, "everywhere", "copilot")).toMatchObject({
      state: "gap",
      gap: { missed: 44, of: 44 },
    });
  });

  it("does not count a folder-only reader as missing the file", () => {
    const items = rules(
      4,
      "agents-md",
      `${HOME}/app/web/AGENTS.md`,
      "app",
      ["claude"],
      {
        onlyInFolder: ["codex"],
      },
    );
    const codex = cell(setupRows(input({ items })), "app", "codex");
    expect(codex.state).toBe("all");
    expect(codex.files).toHaveLength(1);
  });

  it("gives every agent Harbor's own rules, without making them a gap", () => {
    const items = [
      ...rules(3, "claude-md", `${HOME}/app/CLAUDE.md`, "app", ["claude"]),
      ...rules(2, "harbor", "harbor:x", "app", []),
    ];
    const rows = setupRows(input({ items }));
    expect(cell(rows, "app", "codex")).toMatchObject({
      rules: 2,
      harborRules: 2,
    });
    expect(cell(rows, "app", "codex").gap?.missed).toBe(3);
    expect(cell(rows, "app", "claude")).toMatchObject({
      state: "all",
      rules: 5,
    });
  });

  it("links a gap to its open Needs you card, the specific one first", () => {
    const rows = setupRows(
      input({ findings: [SHARE_MYHEALTH, MISSED_MYHEALTH] }),
    );
    expect(cell(rows, "myhealth", "claude").gap?.findingId).toBe("f-missed");
    // Codex reads AGENTS.md, which the cards are about, and misses only CLAUDE.md.
    expect(cell(rows, "myhealth", "codex").gap?.findingId).toBeNull();
  });

  it("ignores a decided card", () => {
    const done = { ...MISSED_MYHEALTH, status: "done" as const };
    expect(
      gapFinding([done], "myhealth", "claude", (f) => f.status === "open"),
    ).toBeNull();
  });

  it("carries chats per project when the server sends them, and null when not", () => {
    const rows = setupRows(
      input({ usage: { harbor: { codex: 12 } }, usageAll: { claude: 400 } }),
    );
    expect(cell(rows, "harbor", "codex").uses).toBe(12);
    expect(cell(rows, "harbor", "cursor").uses).toBeNull();
    expect(cell(rows, "everywhere", "claude").uses).toBe(400);
    expect(cell(setupRows(input()), "harbor", "codex").uses).toBeNull();
  });

  it("counts each agent's skills and the unused ones per place", () => {
    const skills = [
      skill("claude", "harbor", 0),
      skill("claude", "harbor", 3),
      skill("codex", "harbor", null),
    ];
    const rows = setupRows(input({ skills }));
    expect(cell(rows, "harbor", "claude")).toMatchObject({
      skills: 2,
      unusedSkills: 1,
    });
    expect(cell(rows, "harbor", "codex")).toMatchObject({
      skills: 1,
      unusedSkills: 0,
    });
    expect(rows.find((r) => r.id === "harbor")?.skills).toBe(3);
  });
});

describe("agentStatuses", () => {
  it("adds up each agent's rules and the projects it is covered in", () => {
    const statuses = agentStatuses(setupRows(input()), AGENTS);
    const by = new Map(statuses.map((s) => [s.agent, s]));
    // 44 main + 36 harbor + 5 myhealth + 7 worlds.
    expect(by.get("claude")).toMatchObject({
      rules: 92,
      projects: 3,
      covered: 2,
      missingIn: ["myhealth"],
    });
    expect(by.get("codex")?.missingIn).toEqual([
      "All projects",
      "harbor",
      "myhealth",
    ]);
    // Every project, but not the files for all projects.
    expect(by.get("cursor")).toMatchObject({
      covered: 3,
      allClear: false,
      missingIn: ["All projects"],
    });
    expect(statusLine(must(by.get("claude")))).toBe("Misses rules in myhealth");
    expect(statusLine(must(by.get("cursor")))).toBe(
      "Misses rules in All projects",
    );
    // In pieces, so the page can mark each found project it names.
    expect(statusParts(must(by.get("codex")))).toEqual({
      lead: "Misses rules in",
      places: ["All projects", "harbor", "myhealth"],
      more: 0,
    });
    expect(statusLine(must(by.get("codex")))).toBe(
      "Misses rules in All projects, harbor and myhealth",
    );
  });
});

describe("installedSkills", () => {
  it("groups skills by place with plugins last, and counts unused", () => {
    const skills = [
      skill("claude", null, 2),
      skill("claude", null, 0, { source: "plugin", plugin: "a@m" }),
      skill("claude", null, 0, { source: "plugin", plugin: "a@m" }),
      skill("claude", null, 0, { source: "plugin", plugin: "b@m" }),
      skill("codex", "harbor", null),
      skill("claude", "harbor", 0),
    ];
    const places = installedSkills(skills, AGENTS, new Map());
    expect(places.map((p) => [p.name, p.total, p.unused])).toEqual([
      ["All projects", 1, 0],
      ["harbor", 2, 1],
      ["From plugins", 3, 3],
    ]);
    expect(places[2].plugins).toBe(2);
    expect(places[1].byAgent).toEqual([
      { agent: "claude", skills: 1, unused: 1 },
      { agent: "codex", skills: 1, unused: 0 },
    ]);
  });
});

describe("rulesByHeading", () => {
  it("keeps file order and groups runs under one heading", () => {
    const file = setupRows(
      input({
        items: [
          ...rules(2, "claude-md", `${HOME}/a/CLAUDE.md`, "a", ["claude"], {
            heading: "Style",
          }),
          ...rules(1, "claude-md", `${HOME}/a/CLAUDE.md`, "a", ["claude"], {
            heading: "Git",
          }),
        ],
      }),
    )[1].files[0];
    expect(
      rulesByHeading(file).map((g) => [g.heading, g.rules.length]),
    ).toEqual([
      ["Style", 1],
      ["Git", 1],
      ["Style", 1],
    ]);
  });
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}

describe("usesOf and homePath", () => {
  const usage = { harbor: { codex: 3, claude: 206 } };

  it("counts a project the server did not list as unused, but a Cursor 0 as unknown", () => {
    expect(usesOf("codex", "harbor", { usage })).toBe(3);
    expect(usesOf("copilot", "harbor", { usage })).toBe(0);
    expect(usesOf("copilot", "stocks", { usage })).toBe(0);
    expect(usesOf("cursor", "harbor", { usage })).toBeNull();
    expect(usesOf("codex", "harbor", {})).toBeNull();
  });

  it("names a main file by its path from the home folder", () => {
    expect(homePath("/Users/dev/.codex/AGENTS.md")).toBe("~/.codex/AGENTS.md");
    expect(homePath("/home/dev/x/CLAUDE.md")).toBe("~/x/CLAUDE.md");
    expect(setupRows(input())[0].files[0].name).toMatch(/^~\/.+\/CLAUDE\.md$/);
  });
});
