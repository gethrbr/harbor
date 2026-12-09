// The Skills screen's write-side answers: which skills Harbor can change, the
// places one can go, and what is wrong with a new skill's name.
import { describe, expect, it } from "vitest";

import type { Finding, SkillView } from "@/lib/api/knowledge-contract";

import {
  asSkillName,
  cleanupCards,
  copiesWord,
  countSkills,
  countUnused,
  skillCopies,
  countUniqueSkills,
  pluginRows,
  folderLock,
  noDescription,
  skillCounts,
  skillKey,
  skillsSplitLine,
  skillNameProblem,
  skillPlaces,
  whereLine,
  writeLock,
} from "./skills";

const HOME = "/Users/dev/.claude";

const skill = (extra: Partial<SkillView> = {}): SkillView => ({
  agent: "claude",
  name: "release-notes",
  source: "user",
  path: `${HOME}/skills/release-notes/SKILL.md`,
  plugin: null,
  repoId: null,
  tokens: 60,
  uses30: 3,
  description: "Write release notes",
  ...extra,
});

describe("writeLock", () => {
  it("takes the server's answer when it gives one, even null", () => {
    expect(writeLock(skill({ readOnly: null }))).toBeNull();
    expect(writeLock(skill({ readOnly: "Not this one." }))).toBe(
      "Not this one.",
    );
  });

  it("works the same answer out for an older server", () => {
    expect(writeLock(skill())).toBeNull();
    expect(
      writeLock(skill({ source: "built-in", path: "built-in:init" })),
    ).toMatch(/built into the agent/);
    expect(writeLock(skill({ source: "plugin", plugin: "suite@m" }))).toMatch(
      /plugin/,
    );
    expect(
      writeLock(
        skill({ agent: "codex", path: "/Users/dev/.codex/skills/x/SKILL.md" }),
      ),
    ).toMatch(/Claude Code skills only/);
    // A loose file, not its own folder under .claude/skills.
    expect(writeLock(skill({ path: `${HOME}/skills/notes.md` }))).toMatch(
      /its own folder/,
    );
  });
});

describe("folderLock and noDescription", () => {
  it("locks a linked skill's folder but not its file, from the server or worked out", () => {
    const linked = skill({
      realPath: "/Users/dev/.agents/skills/release-notes/SKILL.md",
    });
    expect(writeLock(linked)).toBeNull();
    expect(folderLock(linked)).toMatch(
      /link to \/Users\/dev\/\.agents\/skills\/release-notes, which other agents/,
    );
    expect(folderLock({ ...linked, folderLocked: "Server says." })).toBe(
      "Server says.",
    );
    expect(folderLock(skill())).toBeNull();
    expect(folderLock(skill({ source: "plugin", plugin: "suite@m" }))).toMatch(
      /plugin/,
    );
  });

  it("says no file only for a built-in skill", () => {
    expect(
      noDescription(
        skill({ source: "built-in", path: "built-in:init" }),
        "Claude Code",
      ),
    ).toBe("Ships with Claude Code; it has no file of its own.");
    expect(noDescription(skill({ source: "plugin" }), "Claude Code")).toBe(
      "No description in its SKILL.md.",
    );
  });
});

describe("places and names", () => {
  it("lists Everywhere first, then each project by name", () => {
    expect(
      skillPlaces([
        { id: "b", name: "shop-web" },
        { id: "a", name: "docs" },
      ]),
    ).toEqual([
      { repoId: null, label: "All projects" },
      { repoId: "a", label: "docs" },
      { repoId: "b", label: "shop-web" },
    ]);
  });

  it("says where a skill applies in words", () => {
    const names = new Map([["shop-web", "shop-web"]]);
    expect(whereLine(skill(), names, "Claude Code")).toBe("All projects");
    expect(
      whereLine(
        skill({ source: "project", repoId: "shop-web" }),
        names,
        "Claude Code",
      ),
    ).toBe("Only in shop-web");
  });

  it("turns what a person types into a folder name", () => {
    expect(asSkillName("Ship Notes")).toBe("ship-notes");
    expect(asSkillName("ship_notes")).toBe("ship-notes");
  });

  it("says what is wrong with a name, or nothing", () => {
    expect(skillNameProblem("", [])).toBe("Give it a name.");
    expect(skillNameProblem("ship--notes", [])).toMatch(/single hyphens/);
    expect(skillNameProblem("-ship", [])).toMatch(/single hyphens/);
    expect(skillNameProblem("x".repeat(65), [])).toMatch(/64/);
    expect(skillNameProblem("ship-notes", ["ship-notes"])).toMatch(/already/);
    expect(skillNameProblem("ship-notes", ["other"])).toBeNull();
  });
});

describe("skillCounts", () => {
  it("says what each number counts: all, unused, and Claude Code's names only", () => {
    const cut = skill({
      name: "a",
      path: "/a/SKILL.md",
      descriptionCut: true,
      uses30: 0,
    });
    const counts = skillCounts([
      cut,
      // The same skill twice still lists one name.
      { ...cut },
      skill({ name: "b", path: "/b/SKILL.md", uses30: null }),
      skill({
        agent: "codex",
        name: "c",
        path: "/c/SKILL.md",
        descriptionCut: true,
      }),
    ]);
    expect(counts).toMatchObject({ all: 3, rows: 4, unused: 1, nameOnly: 1 });
  });

  it("counts only the skills the person installed, each once, and lists plugins and built-in apart", () => {
    const shared = "/code/harbor/.agents/skills/cook/SKILL.md";
    const skills = [
      // Codex and Cursor read the same .agents/skills file.
      skill({
        agent: "codex",
        source: "project",
        repoId: "harbor",
        path: shared,
      }),
      skill({
        agent: "cursor",
        source: "project",
        repoId: "harbor",
        path: shared,
      }),
      // Claude reads it through a link.
      skill({
        source: "project",
        repoId: "harbor",
        path: "/code/harbor/.claude/skills/cook/SKILL.md",
        realPath: shared,
      }),
      skill({ name: "mine", path: "/mine/SKILL.md" }),
      skill({
        source: "plugin",
        plugin: "posthog@official",
        path: "/p/a/SKILL.md",
      }),
      skill({
        source: "plugin",
        plugin: "posthog@official",
        path: "/p/b/SKILL.md",
      }),
      skill({ source: "plugin", plugin: "seo@market", path: "/s/a/SKILL.md" }),
      skill({ source: "built-in", path: "built-in:pdf" }),
    ];
    // The shared cook and /mine: a plugin's skills and a built-in one are not counted.
    expect(countSkills(skills)).toBe(2);
    expect(countUniqueSkills(skills)).toBe(6);
    const counts = skillCounts(skills);
    expect(counts).toMatchObject({
      all: 2,
      rows: 8,
      plugins: 3,
      pluginCount: 2,
      builtIn: 1,
      builtInAgents: ["claude"],
    });
    expect(skillsSplitLine(counts)).toBe("2 skills you installed");
    const plugins = pluginRows(skills);
    expect(plugins.map((p) => [p.key, p.name, p.from, p.skills])).toEqual([
      ["posthog@official", "posthog", "official", 2],
      ["seo@market", "seo", "market", 1],
    ]);
    // A built-in skill has no file: each agent's is its own.
    expect(skillKey(skill({ source: "built-in", path: "built-in:pdf" }))).toBe(
      "claude:built-in:pdf",
    );
  });

  it("counts one skill name in four projects once, and says where and whether the copies differ", () => {
    const copy = (repoId: string, version: string): SkillView =>
      skill({
        name: "apple-design",
        source: "project",
        repoId,
        path: `/code/${repoId}/.claude/skills/apple-design/SKILL.md`,
        uses30: 0,
        version,
      });
    const skills = [
      copy("worlds", "v1"),
      copy("cockpit", "v1"),
      copy("harbor", "v2"),
      copy("landing", "v2"),
      skill({ name: "cook", path: "/u/cook/SKILL.md", version: "c" }),
    ];
    expect(countSkills(skills)).toBe(2);
    expect(countUnused(skills)).toBe(1);
    const copies = skillCopies(skills);
    expect(copiesWord(copies.get("apple-design"))).toBe(
      "in 4 projects, 4 copies, 2 versions",
    );
    // One place, one version: nothing to say.
    expect(copiesWord(copies.get("cook"))).toBeNull();
    // The same text everywhere: only where.
    expect(
      copiesWord(
        skillCopies([copy("worlds", "v1"), copy("cockpit", "v1")]).get(
          "apple-design",
        ),
      ),
    ).toBe("in 2 projects");
    expect(
      copiesWord(
        skillCopies([
          copy("worlds", "v1"),
          skill({ name: "apple-design", version: "v1" }),
        ]).get("apple-design"),
      ),
    ).toBe("everywhere and in 1 project");
  });

  it("counts a skill used by one agent as used, though another never ran it", () => {
    const shared = "/code/.agents/skills/x/SKILL.md";
    expect(
      skillCounts([
        skill({ agent: "codex", path: shared, uses30: 0 }),
        skill({ path: "/l/SKILL.md", realPath: shared, uses30: 2 }),
      ]).unused,
    ).toBe(0);
  });
});

describe("cleanupCards", () => {
  it("lists the open plugin cards in the server's order", () => {
    const card = (id: string, kind: Finding["kind"]): Finding => ({
      id,
      kind,
      repoId: null,
      short: id,
      question: id,
      why: id,
      evidence: [],
      proof: null,
      thinker: null,
      options: [],
      status: "open",
    });
    const findings = [
      card("posthog", "plugin-unused"),
      card("cost", "cost"),
      card("seo", "plugin-unused"),
      card("done", "plugin-unused"),
    ];
    expect(
      cleanupCards(findings, (f) => f.id !== "done").map((f) => f.id),
    ).toEqual(["posthog", "seo"]);
  });
});
