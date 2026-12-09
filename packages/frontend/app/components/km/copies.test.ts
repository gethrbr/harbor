import { describe, expect, it } from "vitest";

import type {
  AgentId,
  KnowledgeItemView,
  SourceKind,
} from "@/lib/api/knowledge-contract";

import {
  bandId,
  copiesScene,
  EVERYWHERE_PLACE,
  everyProjectWrite,
  importFix,
  importWrite,
  wideCopies,
} from "./copies";
import type { KnowledgeLink, LinkKind } from "./knowledge-links";

let line = 0;
function row(
  id: string,
  text: string,
  repoId: string | null,
  kind: SourceKind = "claude-md",
  loadedBy: AgentId[] = ["claude", "cursor"],
): KnowledgeItemView {
  line += 1;
  const path =
    kind === "global-claude-md"
      ? "/Users/me/.claude/CLAUDE.md"
      : kind === "claude-memory"
        ? `/Users/me/.claude/projects/-Users-me-${repoId}/memory/${id}.md`
        : kind === "skill"
          ? `/Users/me/${repoId}/.claude/skills/${id}/SKILL.md`
          : `/Users/me/${repoId}/CLAUDE.md`;
  return {
    id,
    text,
    source: { kind, path, line },
    repoId,
    loadedBy,
    heading: null,
    writtenAt: null,
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
  };
}
const link = (
  source: string,
  target: string,
  kind: LinkKind = "same-words",
): KnowledgeLink => ({ source, target, kind });
const names = new Map([
  ["web", "web"],
  ["api", "api"],
  ["docs", "docs"],
  ["solo", "solo"],
]);

describe("copiesScene", () => {
  it("joins two places by what they share, and leaves links inside one place out", () => {
    const rows = [
      row("w1", "Use pnpm", "web"),
      row("w2", "Use pnpm", "web"),
      row("a1", "Use pnpm", "api"),
      row("d1", "Docs only", "docs"),
    ];
    const scene = copiesScene({
      rows,
      links: [link("w1", "w2"), link("w1", "a1")],
      names,
    });
    expect(scene.bands.map((b) => b.id)).toEqual([bandId("api", "web")]);
    expect(scene.bands[0]).toMatchObject({ rules: 1, skills: 0 });
    // The two the band joins sit side by side; docs shares nothing, so last.
    expect(scene.projects.map((p) => p.id)).toEqual(["api", "web", "docs"]);
  });

  it("draws no band for one file that a second project reads through an import", () => {
    // api's CLAUDE.md imports web's: one copy, read in two places, so nothing to join.
    const shared = { ...row("w1", "Use pnpm", "web"), importedBy: ["api"] };
    const scene = copiesScene({
      rows: [shared, row("a1", "Run the api tests", "api")],
      links: [],
      names,
    });
    expect(scene.bands).toEqual([]);
    expect(scene.quiet).toEqual([]);
    expect(scene.projects.find((p) => p.id === "web")?.rules).toBe(1);
    expect(scene.projects.find((p) => p.id === "api")?.rules).toBe(1);
  });

  it("counts the larger side, so 3 lines copied read 3 even when one side merged them", () => {
    const rows = [
      row("w1", "one two three four", "web"),
      row("a1", "one two three four", "api"),
      row("a2", "one two three four five", "api"),
      row("a3", "one two three four six", "api"),
    ];
    const scene = copiesScene({
      rows,
      links: [
        link("w1", "a1"),
        link("w1", "a2", "similar"),
        link("w1", "a3", "similar"),
      ],
      names,
    });
    expect(scene.bands[0]?.rules).toBe(3);
  });

  it("puts All projects on top and a rule it shares as a band down to the project", () => {
    const rows = [
      row("g1", "No any", null, "global-claude-md", ["claude"]),
      row("w1", "No any", "web"),
    ];
    const scene = copiesScene({ rows, links: [link("w1", "g1")], names });
    expect(scene.everywhere).toMatchObject({ name: "All projects", rules: 1 });
    expect(scene.bands[0]).toMatchObject({
      from: EVERYWHERE_PLACE,
      to: "web",
    });
  });

  it("counts a finding between two places as disagree or read twice", () => {
    const rows = [
      row("w1", "Tests run on vitest", "web"),
      row("a1", "Tests run on jest", "api"),
      row("g1", "Use pnpm", null, "global-claude-md"),
      row("w2", "Always pnpm", "web"),
    ];
    const scene = copiesScene({
      rows,
      links: [link("w1", "a1", "conflict"), link("g1", "w2", "double")],
      names,
    });
    const between = scene.bands.find((b) => b.id === bandId("api", "web"));
    expect(between).toMatchObject({ disagree: 1, twice: 0, rules: 0 });
    const down = scene.bands.find((b) => b.from === EVERYWHERE_PLACE);
    expect(down).toMatchObject({ disagree: 0, twice: 1 });
  });

  it("leaves notes, topics and pointers out, and keeps a notes-only project's card", () => {
    const rows = [
      row("n1", "Same note", "solo", "claude-memory", ["claude"]),
      row("n2", "Same note", "web", "claude-memory", ["claude"]),
      row("w1", "A rule", "web"),
      row("a1", "A rule nearby", "api"),
    ];
    const scene = copiesScene({
      rows,
      links: [link("n1", "n2"), link("w1", "a1", "topic")],
      names,
    });
    expect(scene.bands).toEqual([]);
    expect(scene.projects.map((p) => p.id).sort()).toEqual([
      "api",
      "solo",
      "web",
    ]);
    expect(scene.projects.find((p) => p.id === "solo")).toMatchObject({
      rules: 0,
      skills: 0,
    });
  });

  it("counts skills apart from rules", () => {
    const rows = [
      row("ws", "animate: build an animation", "web", "skill", ["claude"]),
      row("as", "animate: build an animation", "api", "skill", ["claude"]),
    ];
    const scene = copiesScene({ rows, links: [link("ws", "as")], names });
    // One skill alone is listed, not drawn.
    expect(scene.bands).toEqual([]);
    expect(scene.quiet[0]).toMatchObject({ rules: 0, skills: 1 });
  });

  it("counts a skill once by its name, however many agents list it, and draws three", () => {
    const names3 = ["animate", "polish", "audit"];
    const rows = names3.flatMap((name) => [
      row(`w-${name}-claude`, `${name}: does ${name}`, "web", "skill", [
        "claude",
      ]),
      row(`w-${name}-codex`, `${name}: does ${name}`, "web", "skill", [
        "codex",
      ]),
      row(`a-${name}`, `${name}: does ${name}`, "api", "skill", ["claude"]),
    ]);
    const links = names3.flatMap((name) => [
      link(`w-${name}-claude`, `a-${name}`),
      link(`w-${name}-codex`, `a-${name}`),
    ]);
    const scene = copiesScene({ rows, links, names });
    expect(scene.bands[0]).toMatchObject({ skills: 3 });
    expect(scene.projects.find((p) => p.id === "web")?.skills).toBe(3);
  });
});

describe("importFix", () => {
  const shared = ["Plan first", "Verify before done", "Keep it simple"];
  const items = [
    ...shared.map((t, n) => row(`w${n}`, t, "web")),
    row("wx", "Web only", "web"),
    ...shared.map((t, n) => row(`a${n}`, t, "api")),
    row("ax", "Api only one", "api"),
    row("ay", "Api only two", "api"),
  ];
  const scene = copiesScene({
    rows: items,
    links: shared.map((_, n) => link(`w${n}`, `a${n}`)),
    names,
  });
  const band = scene.bands[0];
  if (!band) throw new Error("no band");

  it("keeps the file that makes the importer gain the fewest new lines", () => {
    const fix = importFix(band, items);
    // api importing web gains 1 line ("Web only"); web importing api gains 2.
    expect(fix).toMatchObject({
      keeper: "/Users/me/web/CLAUDE.md",
      importer: "/Users/me/api/CLAUDE.md",
      gained: 1,
      line: "@~/web/CLAUDE.md",
    });
    expect(fix?.shared.map((i) => i.id).sort()).toEqual(["a0", "a1", "a2"]);
  });

  it("names the agents that read the importer but do not follow imports", () => {
    expect(importFix(band, items)?.losers).toEqual(["cursor"]);
  });

  it("writes the import first, then removes the shared lines, as one write", () => {
    const fix = importFix(band, items);
    if (!fix) throw new Error("no fix");
    const write = importWrite(fix);
    expect(write).toMatchObject({
      type: "many",
      writes: [
        {
          type: "add",
          text: "@~/web/CLAUDE.md",
          target: { kind: "file", path: "/Users/me/api/CLAUDE.md" },
        },
        { type: "remove" },
      ],
    });
  });

  it("is null when the two places share no CLAUDE.md line", () => {
    const skills = [
      row("ws", "animate: x", "web", "skill"),
      row("as", "animate: x", "api", "skill"),
    ];
    const only = copiesScene({
      rows: skills,
      links: [link("ws", "as")],
      names,
    });
    const skillBand = only.quiet[0];
    if (!skillBand) throw new Error("no band");
    expect(importFix(skillBand, skills)).toBeNull();
  });
});

describe("wideCopies", () => {
  it("offers every project only for a rule in three projects or more", () => {
    const rows = [
      row("w1", "Ask before a new dependency.", "web"),
      row("a1", "ask before a new dependency", "api"),
      row("d1", "Ask before a new dependency", "docs"),
      row("w2", "Two places only", "web"),
      row("a2", "Two places only", "api"),
    ];
    const wide = wideCopies(rows);
    expect(wide.map((w) => w.projects)).toEqual([["api", "docs", "web"]]);
    const [first] = wide;
    if (!first) throw new Error("none");
    expect(everyProjectWrite(first)).toMatchObject({
      type: "relocate",
      to: { kind: "harbor", repoId: null },
    });
  });
});
