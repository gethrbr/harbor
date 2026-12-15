// The WHERE pages: one project's row and one agent's column of the setup
// grid, opened up, and This Mac. The shapes mirror a real Mac: a main
// CLAUDE.md only Claude reads, a project only Claude and Cursor read (Codex
// blind), a project where Claude misses AGENTS.md, a project every agent
// reads, and a project with only notes.
import { describe, expect, it } from "vitest";

import type {
  AgentId,
  ContextPart,
  Finding,
  KnowledgeItemView,
  SkillView,
  SourceKind,
} from "@/lib/api/knowledge-contract";

import { setupRows, type SetupRow } from "./setup/setup-model";
import {
  agentClear,
  agentFindings,
  agentLine,
  agentView,
  findingsIn,
  fixPath,
  isAgentId,
  loudestGap,
  loudLine,
  machineAgents,
  projectGapLine,
  projectPath,
  projectSummaries,
  reachOf,
  skillLine,
  skillSpread,
  toolsOf,
  toolsPlace,
} from "./where";

const AGENTS: AgentId[] = ["claude", "codex", "cursor", "copilot"];
const HOME = "/Users/dev";

let next = 0;
function rules(
  n: number,
  kind: SourceKind,
  path: string,
  repoId: string | null,
  loadedBy: AgentId[],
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
  }));
}

function skill(
  agent: AgentId,
  source: SkillView["source"],
  repoId: string | null,
  uses30: number | null,
): SkillView {
  return {
    agent,
    name: `s${next++}`,
    source,
    path: `${HOME}/s${next}/SKILL.md`,
    plugin: source === "plugin" ? "p@m" : null,
    repoId,
    tokens: 10,
    uses30,
    description: null,
  };
}

const ITEMS: KnowledgeItemView[] = [
  ...rules(44, "global-claude-md", `${HOME}/.claude/CLAUDE.md`, null, [
    "claude",
  ]),
  ...rules(34, "claude-md", `${HOME}/harbor/CLAUDE.md`, "harbor", [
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
  ...rules(2, "harbor", "harbor:h1", "worlds", []),
  ...rules(
    3,
    "claude-memory",
    `${HOME}/.claude/projects/stocks/m.md`,
    "stocks",
    ["claude"],
  ),
];

const SKILLS: SkillView[] = [
  skill("claude", "user", null, 3),
  skill("claude", "user", null, 0),
  skill("claude", "plugin", null, 0),
  skill("claude", "built-in", null, null),
  skill("claude", "project", "harbor", 1),
  skill("codex", "user", null, 0),
];

function finding(
  id: string,
  kind: Finding["kind"],
  repoId: string | null,
  loadedBy?: AgentId[],
): Finding {
  return {
    id,
    kind,
    repoId,
    short: id,
    question: "",
    why: "",
    evidence: [{ text: "x", path: null, line: null, loadedBy }],
    proof: null,
    thinker: null,
    options: [],
    status: "open",
  };
}

const MISSED_HARBOR = finding("f-missed", "missed", "harbor", [
  "claude",
  "cursor",
]);
const SHARE_MYHEALTH = finding("f-share", "share", "myhealth", [
  "codex",
  "cursor",
  "copilot",
]);
const BROKEN_HARBOR = finding("f-broken", "broken", "harbor");
const OPEN = [MISSED_HARBOR, SHARE_MYHEALTH, BROKEN_HARBOR];

function rows(
  usage?: Record<string, Partial<Record<AgentId, number>>>,
): SetupRow[] {
  return setupRows({
    agents: AGENTS,
    items: ITEMS,
    skills: SKILLS,
    findings: OPEN,
    repos: [
      { id: "harbor", name: "harbor" },
      { id: "myhealth", name: "myhealth" },
      { id: "worlds", name: "worlds" },
      { id: "stocks", name: "stocks" },
      { id: "empty", name: "aaa-empty" },
    ],
    isOpen: () => true,
    usage,
    usageAll: { claude: 50, codex: 4 },
  });
}

function cell(placeId: string, agent: AgentId): SetupRow["cells"][number] {
  const row = rows().find((r) => r.id === placeId);
  const found = row?.cells.find((c) => c.agent === agent);
  if (!found) throw new Error(`no cell ${placeId}/${agent}`);
  return found;
}

describe("reach", () => {
  it("tells blind (none of the files) from missing some", () => {
    expect(reachOf(cell("harbor", "codex"))).toBe("none");
    expect(reachOf(cell("myhealth", "claude"))).toBe("some");
    expect(reachOf(cell("worlds", "copilot"))).toBe("all");
    expect(reachOf(cell("stocks", "claude"))).toBe("empty");
  });

  it("sends a gap to its To fix card, or else to Knowledge's Missing for list", () => {
    expect(fixPath(cell("harbor", "codex"))).toBe("/fix?finding=f-missed");
    expect(fixPath(cell("myhealth", "claude"))).toBe("/fix?finding=f-share");
    // Codex reads the evidence of the share card, so its gap has no card.
    expect(fixPath(cell("myhealth", "codex"))).toBe(
      "/knowledge?missing=codex&repo=myhealth",
    );
    expect(fixPath(cell("worlds", "codex"))).toBeNull();
  });
});

describe("projects", () => {
  it("lists every project with its readers, blind and partial agents, and open decisions", () => {
    const list = projectSummaries(rows(), OPEN);
    expect(list.map((p) => p.id)).toEqual([
      "empty",
      "harbor",
      "myhealth",
      "stocks",
      "worlds",
    ]);
    const harbor = list.find((p) => p.id === "harbor");
    expect(harbor).toMatchObject({
      readers: ["claude", "cursor"],
      blind: ["codex", "copilot"],
      partial: [],
      rules: 34,
      notes: 9,
      skills: 1,
      findings: 2,
      uses: null,
    });
    const myhealth = list.find((p) => p.id === "myhealth");
    expect(myhealth?.partial).toEqual(["claude", "codex", "copilot"]);
    expect(myhealth?.blind).toEqual([]);
    expect(list.find((p) => p.id === "worlds")?.blind).toEqual([]);
  });

  it("adds up chats per project only when Harbor knows them", () => {
    const list = projectSummaries(
      rows({ harbor: { claude: 30, cursor: 2 } }),
      OPEN,
    );
    expect(list.find((p) => p.id === "harbor")?.uses).toBe(32);
    // Once the server counts per project, one it does not list had none.
    expect(list.find((p) => p.id === "worlds")?.uses).toBe(0);
    expect(projectSummaries(rows(), OPEN)[0]?.uses).toBeNull();
  });

  it("says who misses rules in one line", () => {
    const list = projectSummaries(rows(), OPEN);
    expect(projectGapLine(list.find((p) => p.id === "harbor")!)).toBe(
      "Codex and Copilot get none of the rules",
    );
    expect(projectGapLine(list.find((p) => p.id === "myhealth")!)).toBe(
      "Claude Code, Codex and Copilot miss some",
    );
    expect(projectGapLine(list.find((p) => p.id === "worlds")!)).toBeNull();
  });

  it("keeps a project's open decisions, and Everywhere's are the ones with no project", () => {
    expect(findingsIn(OPEN, "harbor").map((f) => f.id)).toEqual([
      "f-missed",
      "f-broken",
    ]);
    expect(
      findingsIn([finding("g", "stale", null)], "everywhere"),
    ).toHaveLength(1);
  });

  it("encodes a project id in its path", () => {
    expect(projectPath("a/b")).toBe("/projects/a%2Fb");
  });
});

describe("agents", () => {
  it("puts blind spots first, then partial, then full, and sets empty projects aside", () => {
    const view = agentView(rows(), "codex");
    expect(view.projects.map((p) => [p.row.id, p.reach])).toEqual([
      ["harbor", "none"],
      ["myhealth", "some"],
      ["worlds", "all"],
    ]);
    expect(view.emptyProjects).toEqual(["aaa-empty", "stocks"]);
    expect(view.blindIn).toBe(1);
    expect(view.partialIn).toBe(1);
    expect(view.everywhere?.reach).toBe("none");
  });

  it("counts every rule it gets, Harbor's own included", () => {
    // Claude: 44 main + 34 harbor + 5 myhealth + 7 worlds + 2 Harbor rules in worlds.
    expect(agentView(rows(), "claude").rules).toBe(44 + 34 + 5 + 7 + 2);
    // One short line that leads with the answer (decided 2026-12-07): how many
    // rules it misses, and where; the agent's page has the rest.
    expect(agentLine(agentView(rows(), "claude"))).toBe(
      "Misses 14 rules in myhealth.",
    );
    expect(agentLine(agentView(rows(), "codex"))).toMatch(
      /^Misses \d+ rules in All projects and 2 projects\.$/,
    );
    // Cursor reads every project's rules but no file for all projects: the
    // line says so, like the Overview grid (first-time audit, 2026-12-07).
    const cursor = agentView(rows(), "cursor");
    expect(agentLine(cursor)).toBe("Misses 44 rules in All projects.");
    expect(agentClear(cursor)).toBe(false);
  });

  it("keeps only the open cards about rules this agent does not read", () => {
    expect(agentFindings(OPEN, "codex").map((f) => f.id)).toEqual(["f-missed"]);
    expect(agentFindings(OPEN, "claude").map((f) => f.id)).toEqual(["f-share"]);
    expect(agentFindings(OPEN, "cursor")).toEqual([]);
  });

  it("says where its skills come from and how many sat unused", () => {
    const spread = skillSpread(SKILLS, "claude");
    expect(spread).toEqual({
      total: 3,
      yours: 2,
      plugins: 1,
      builtIn: 1,
      byProject: { harbor: 1 },
      unused: 1,
    });
    // Only what the person installed is counted; plugins and built-in ride along.
    expect(skillLine(spread)).toBe(
      "3 skills you installed: 2 everywhere, 1 in projects. 1 not used in 30 days. Plugins bring 1 more; 1 is built in.",
    );
    expect(skillLine(skillSpread(SKILLS, "cursor"))).toBe(
      "No skills found for it on this computer.",
    );
  });

  it("shows tools where it is used most, else in its first project", () => {
    const used = agentView(
      rows({ worlds: { codex: 9 }, myhealth: { codex: 2 } }),
      "codex",
    );
    expect(toolsPlace(used)).toEqual({
      id: "worlds",
      name: "worlds",
      busiest: true,
    });
    expect(toolsPlace(agentView(rows(), "codex"))).toEqual({
      id: "harbor",
      name: "harbor",
      busiest: false,
    });
  });

  it("knows the six agent ids and nothing else", () => {
    expect(isAgentId("codex")).toBe(true);
    expect(isAgentId("gemini")).toBe(true);
    expect(isAgentId("opencode")).toBe(true);
    expect(isAgentId("windsurf")).toBe(false);
    expect(isAgentId(undefined)).toBe(false);
  });
});

describe("tools", () => {
  const part = (label: string): ContextPart => ({
    label,
    path: null,
    tokens: 10,
    measured: true,
  });

  it("names each tool server, and says when some could not be named", () => {
    expect(
      toolsOf([
        part("CLAUDE.md"),
        part("linear tools"),
        part("github tools"),
        part("Skills list"),
      ]),
    ).toEqual({ servers: ["github", "linear"], unnamed: false });
    expect(toolsOf([part("MCP tool lists")])).toEqual({
      servers: [],
      unnamed: true,
    });
  });
});

describe("this Mac", () => {
  it("lists found agents first with connection, rule, note and skill counts", () => {
    const list = machineAgents({
      found: ["claude", "codex", "cursor"],
      items: ITEMS,
      skills: SKILLS,
      sessions: { claude: 40 },
      // The newest session across projects is its last use.
      lastAt: {
        harbor: {
          claude: "2026-12-05T09:00:00Z",
          codex: "2026-12-01T10:00:00Z",
        },
        worlds: { claude: "2026-12-07T09:00:00Z" },
      },
      connection: { providers: ["claude_code", "cursor"] },
    });
    expect(list.map((a) => [a.agent, a.found])).toEqual([
      ["claude", true],
      ["codex", true],
      ["cursor", true],
      ["copilot", false],
      ["gemini", false],
      ["opencode", false],
      ["antigravity", false],
    ]);
    expect(list[0]).toEqual({
      agent: "claude",
      found: true,
      connected: true,
      lastUsedAt: "2026-12-07T09:00:00Z",
      // Rules files only: 44 + 34 + 5 + 7, not notes or Harbor rules.
      rules: 90,
      notes: 12,
      skills: 3,
      sessions: 40,
    });
    expect(list[1]).toMatchObject({
      connected: false,
      sessions: 0,
      notes: 0,
      lastUsedAt: "2026-12-01T10:00:00Z",
    });
    // Cursor is connected but has no session Harbor knows of.
    expect(list[2]).toMatchObject({ connected: true, lastUsedAt: null });
  });

  it("says nothing about the connection when Harbor could not tell", () => {
    const list = machineAgents({
      found: ["claude"],
      items: [],
      skills: [],
      sessions: null,
      connection: null,
    });
    expect(list[0]).toMatchObject({ connected: null, sessions: null });
  });
});

describe("the gap to fix first", () => {
  function places(
    all: SetupRow[],
    id: string,
  ): { row: SetupRow; cell: SetupRow["cells"][number] }[] {
    const row = all.find((x) => x.id === id);
    if (!row) throw new Error(id);
    return row.cells.map((c) => ({ row, cell: c }));
  }

  it("picks the agent used here over one never used", () => {
    const loud = loudestGap(places(rows({ harbor: { codex: 3 } }), "harbor"), {
      codex: 6,
    });
    expect(loud?.cell.agent).toBe("codex");
    expect(loud && loudLine(loud)).toBe(
      "You used Codex here 3 times in 30 days.",
    );
  });

  it("without per-project use, picks an agent used on this Mac at all", () => {
    const loud = loudestGap(places(rows(), "harbor"), { codex: 6 });
    expect(loud?.cell.agent).toBe("codex");
    expect(loud && loudLine(loud)).toBe(
      "You used Codex 6 times in 30 days on this computer.",
    );
  });

  it("prefers a blind spot, then the most rules missed, and is null with no gap", () => {
    expect(loudestGap(agentView(rows(), "codex").projects, null)?.row.id).toBe(
      "harbor",
    );
    expect(loudestGap(places(rows(), "worlds"), null)).toBeNull();
  });
});
