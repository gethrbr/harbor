import { describe, expect, it } from "vitest";

import type {
  KnowledgeItemView,
  SourceKind,
} from "@/lib/api/knowledge-contract";
import { graphPickFrom } from "@/routes/app/km/knowledge";

import { copiesScene, EVERYWHERE_PLACE } from "./copies";
import type { KnowledgeLink, LinkKind } from "./knowledge-links";
import {
  firstWords,
  graphMatches,
  isolateGroup,
  localGraph,
  projectNodeId,
  ruleGraph,
} from "./rule-graph";
import { anchors } from "./rule-graph-canvas";
import { bandOfLink, problemsOf } from "./rule-graph-view";

function row(
  id: string,
  text: string,
  repoId: string | null,
  kind: SourceKind = "claude-md",
  extra: Partial<KnowledgeItemView> = {},
): KnowledgeItemView {
  return {
    id,
    text,
    source: { kind, path: `/Users/me/${repoId ?? "global"}/${id}`, line: 1 },
    repoId,
    loadedBy: ["claude"],
    heading: null,
    writtenAt: null,
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
    ...extra,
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
]);

const ROWS = [
  row("w1", "Use pnpm", "web"),
  row("a1", "Use pnpm", "api"),
  row("a2", "Never use pnpm", "api"),
  row("g1", "Be brief", null, "global-claude-md"),
  row("s1", "deploy: Ship it", "api", "skill"),
  row("n1", "A note", "web", "claude-memory"),
  row("lonely", "Nothing like it", "web"),
];

describe("ruleGraph", () => {
  it("gives every rule and skill a dot in its project's group, a dot per project, and All projects in the middle", () => {
    const graph = ruleGraph({ rows: ROWS, links: [], names });
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.get("w1")?.group).toBe("web");
    expect(byId.get("g1")?.group).toBe(EVERYWHERE_PLACE);
    expect(byId.get(projectNodeId("api"))).toMatchObject({
      kind: "project",
      label: "api",
    });
    // Notes are shown too, as Obsidian shows every note.
    expect(byId.get("n1")?.kind).toBe("note");
    // A rule hangs on its file, and the file on its project.
    const file = graph.links.find(
      (l) => l.kind === "part" && (l.source === "w1" || l.target === "w1"),
    );
    expect(graph.nodes.find((n) => n.kind === "file")).toBeDefined();
    expect(file).toBeDefined();
    // All projects first, then projects by name, each its own colour.
    expect(graph.groups.map((g) => [g.id, g.hue])).toEqual([
      [EVERYWHERE_PLACE, -1],
      ["api", 0],
      ["web", 1],
    ]);
  });

  it("draws a line only where it means something, and the stronger one when two kinds join the same dots", () => {
    const graph = ruleGraph({
      rows: ROWS,
      links: [
        link("w1", "a1"),
        link("a1", "a2", "similar"),
        link("a1", "a2", "conflict"),
        link("w1", "g1", "topic"),
        link("g1", "a2", "points-to"),
      ],
      names,
    });
    const kinds = new Map(graph.links.map((l) => [l.id, l.kind]));
    expect(kinds.get("a1|w1")).toBe("same");
    expect(kinds.get("a1|a2")).toBe("disagree");
    expect(kinds.get("a2|g1")).toBe("import");
    // A topic is not a line.
    expect(kinds.has("g1|w1")).toBe(false);
    // A skill hangs on its project.
    expect(kinds.get(`project:api|s1`)).toBe("part");
    // Only a line between two places names them, for the shared-rules pane.
    const between = graph.links.find((l) => l.id === "a1|w1");
    expect(between?.places).toEqual(["api", "web"]);
    expect(graph.links.find((l) => l.id === "a1|a2")?.places).toBeNull();
    // The dot grows with its lines: its copy, its disagreement and its file.
    expect(graph.nodes.find((n) => n.id === "a1")?.degree).toBe(3);
  });

  it("draws a dashed import line from a file to the project that imports it", () => {
    const graph = ruleGraph({
      rows: [
        row("h1", "Money in cents", "web", "claude-md", {
          importedBy: ["api"],
        }),
      ],
      links: [],
      names,
    });
    expect(graph.links.filter((l) => l.kind === "import")).toEqual([
      expect.objectContaining({
        source: "h1",
        target: projectNodeId("api"),
        kind: "import",
      }),
    ]);
  });

  it("follows the settings: notes off, skills off", () => {
    const graph = ruleGraph({
      rows: ROWS,
      links: [link("w1", "a1"), link("n1", "w1")],
      names,
      settings: { notes: false, skills: false, orphans: true },
    });
    const ids = graph.nodes
      .filter((n) => ROWS.some((r) => r.id === n.id))
      .map((n) => n.id)
      .sort();
    expect(ids).toEqual(["a1", "a2", "g1", "lonely", "w1"]);
  });

  it("shows one project alone, a dot with its neighbours, and the dots a search finds", () => {
    const graph = ruleGraph({
      rows: ROWS,
      links: [link("w1", "a1"), link("a1", "a2", "conflict")],
      names,
    });
    const api = isolateGroup(graph, "api");
    expect(new Set(api.nodes.map((n) => n.group))).toEqual(new Set(["api"]));
    expect(api.links.every((l) => l.places === null)).toBe(true);
    const local = localGraph(graph, "a1");
    expect(
      local.nodes
        .filter((n) => ROWS.some((r) => r.id === n.id))
        .map((n) => n.id)
        .sort(),
    ).toEqual(["a1", "a2", "w1"]);
    expect([...graphMatches(graph, "PNPM never")]).toEqual(["a2"]);
    expect(graphMatches(graph, "  ").size).toBe(0);
  });
});

describe("the Graph's address and its lines between places", () => {
  const rows = [row("w1", "Use pnpm", "web"), row("a1", "Use pnpm", "api")];
  const links = [link("w1", "a1")];
  const scene = copiesScene({ rows, links, names });
  const graph = ruleGraph({ rows, links, names });

  it("opens two places' shared rules from ?pair= and shows a project alone from ?project=", () => {
    expect(
      graphPickFrom(new URLSearchParams("pair=api~web"), scene, graph),
    ).toEqual({ band: "api~web", isolated: null });
    expect(
      graphPickFrom(new URLSearchParams("project=web"), scene, graph),
    ).toEqual({ band: null, isolated: "web" });
  });

  it("opens nothing for what is no longer there", () => {
    expect(
      graphPickFrom(new URLSearchParams("pair=a~b&project=gone"), scene, graph),
    ).toEqual({ band: null, isolated: null });
    expect(
      graphPickFrom(new URLSearchParams("pair=api~web"), null, null),
    ).toEqual({ band: null, isolated: null });
  });

  it("finds the band a line between two places belongs to", () => {
    const between = graph.links.find((l) => l.places !== null);
    expect(between && bandOfLink(scene, between)?.id).toBe("api~web");
  });
});

describe("names and layout", () => {
  it("names a dot short: a skill by its name, a rule by its first words", () => {
    const graph = ruleGraph({ rows: ROWS, links: [], names });
    const short = (id: string): string | undefined =>
      graph.nodes.find((n) => n.id === id)?.short;
    expect(short("s1")).toBe("deploy");
    expect(short("w1")).toBe("Use pnpm");
    expect(short(projectNodeId("api"))).toBe("api");
    expect(firstWords("**Never** use the `any` type, ever")).toBe(
      "Never use the any…",
    );
  });

  it("joins one rule written in many places as a star on one copy, never a chain", () => {
    const rows = ["a", "b", "c", "d"].map((id) => row(id, "Use pnpm", id));
    const graph = ruleGraph({
      rows,
      links: [link("a", "b"), link("b", "c"), link("c", "d")],
      names: new Map(rows.map((r) => [r.id, r.id])),
    });
    const same = graph.links.filter((l) => l.kind === "same");
    expect(same).toHaveLength(3);
    expect(same.every((l) => l.source === "a")).toBe(true);
  });

  it("gives each project its own place on the ring, clear of the middle and of each other", () => {
    const rows = [
      ...Array.from({ length: 40 }, (_, i) =>
        row(`g${i}`, `g${i}`, null, "global-claude-md"),
      ),
      ...Array.from({ length: 60 }, (_, i) => row(`h${i}`, `h${i}`, "harbor")),
      ...Array.from({ length: 60 }, (_, i) =>
        row(`m${i}`, `m${i}`, "milestone"),
      ),
      row("x", "x", "tiny"),
    ];
    const at = anchors(
      ruleGraph({
        rows,
        links: [],
        names: new Map([
          ["harbor", "harbor"],
          ["milestone", "milestone"],
          ["tiny", "tiny"],
        ]),
      }),
    );
    const places = [...at.entries()];
    for (const [one, a] of places) {
      for (const [two, b] of places) {
        if (one >= two) continue;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(
          a.spread + b.spread,
        );
      }
    }
  });
});

describe("the Graph's answer in words", () => {
  it("counts a copy one agent reads twice apart from one shared across projects", () => {
    const graph = ruleGraph({
      rows: [...ROWS, row("d1", "Use pnpm", "api", "claude-md")],
      links: [
        // a1 and d1 are both in api: an agent there reads it twice.
        link("a1", "d1"),
        // w1 is in web: each project reads only its own copy.
        link("w1", "a1"),
        // g1 is in All projects, so web reads it with w1.
        link("g1", "w1"),
        link("a1", "a2", "conflict"),
      ],
      names,
    });
    const found = problemsOf(graph);
    expect(found.twice.count).toBeGreaterThanOrEqual(1);
    expect(found.twice.dots.has("d1")).toBe(true);
    expect(found.twice.dots.has("g1")).toBe(true);
    expect(found.shared.dots.has("w1")).toBe(true);
    expect(found.disagree.count).toBe(1);
    expect([...found.disagree.dots].sort()).toEqual(["a1", "a2"]);
  });

  it("never counts nearly the same words, or a note its agent cannot find, as read twice", () => {
    const graph = ruleGraph({
      rows: [
        row("a1", "Use named exports", "api"),
        row("a3", "Prefer named exports", "api"),
        row("u1", "Use pnpm", "api", "claude-memory", { indexed: false }),
        row("u2", "Use pnpm", "api"),
      ],
      links: [link("a1", "a3", "similar"), link("u1", "u2")],
      names,
    });
    expect(graph.links.find((l) => l.id === "a1|a3")?.near).toBe(true);
    const found = problemsOf(graph);
    expect(found.twice.count).toBe(0);
    expect(found.shared.count).toBe(0);
  });

  it("names a rules file with its folder, and a project's MEMORY.md with the project", () => {
    const graph = ruleGraph({
      rows: [
        row("w1", "Use pnpm", "web"),
        row("n1", "A note", "web", "claude-memory", {
          indexed: true,
          source: {
            kind: "claude-memory",
            path: "/Users/me/agent/projects/-Users-me-web/memory/n1.md",
            line: 1,
          },
        }),
      ],
      links: [],
      names,
    });
    const labels = graph.nodes
      .filter((n) => n.kind === "file" || n.kind === "index")
      .map((n) => n.label)
      .sort();
    expect(labels).toEqual(["web/MEMORY.md", "web/w1"]);
  });
});
