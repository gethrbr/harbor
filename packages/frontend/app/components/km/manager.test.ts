// What your agents know as a manager: its views, search, range pick and a
// rule's own history, on the shared fixtures.
import { describe, expect, it } from "vitest";

import {
  authorOf,
  EVERYWHERE,
  giveTarget,
  groupByScope,
  historyOf,
  inType,
  inView,
  kindOf,
  matchesSearch,
  folderOf,
  mergeRules,
  tabKind,
  noteFolder,
  placeOf,
  missingFor,
  pickRange,
  readersOf,
  ruleCounts,
  ruleFileChoices,
  typeFrom,
  viewFrom,
  withView,
} from "./manager";
import { fixtures } from "./test-kit";

const items = fixtures.views("multi").items;
const byText = (text: string) => {
  const item = items.find((i) => i.text === text);
  if (!item) throw new Error(`no "${text}" in the fixture`);
  return item;
};
const facts = {
  agents: ["claude", "codex", "cursor", "copilot"] as const,
  flagged: new Set<string>(),
};

describe("the manager's views", () => {
  it("reads one view from the URL, and writing one drops the last", () => {
    expect(viewFrom(new URLSearchParams("agent=codex"))).toEqual({
      by: "agent",
      id: "codex",
    });
    expect(viewFrom(new URLSearchParams("repo=docs"))).toEqual({
      by: "repo",
      id: "docs",
    });
    expect(viewFrom(new URLSearchParams("agent=nobody"))).toEqual({
      by: "all",
    });
    const next = withView(new URLSearchParams("agent=codex&item=x"), {
      by: "repo",
      id: "docs",
    });
    expect(next.toString()).toBe("item=x&repo=docs");
  });

  it("sorts every place a rule lives into four kinds", () => {
    expect(kindOf("claude-md")).toBe("files");
    expect(kindOf("global-agents-md")).toBe("files");
    expect(kindOf("claude-memory")).toBe("notes");
    expect(kindOf("skill")).toBe("skills");
    expect(kindOf("harbor")).toBe("harbor");
  });

  it("reads the type tab from the URL: Rules, Notes, Skills, else All", () => {
    expect(typeFrom(new URLSearchParams("type=notes"))).toBe("notes");
    expect(typeFrom(new URLSearchParams("type=instructions&agent=codex"))).toBe(
      "instructions",
    );
    expect(typeFrom(new URLSearchParams("type=whatever"))).toBeNull();
    expect(typeFrom(new URLSearchParams(""))).toBeNull();
    const pnpm = byText("Use pnpm. Never run npm install in this repo.");
    expect(inType(pnpm, "instructions")).toBe(true);
    expect(inType(pnpm, "notes")).toBe(false);
    expect(inType(pnpm, null)).toBe(true);
    const note = items.find((i) => kindOf(i.source.kind) === "notes");
    const skill = items.find((i) => i.source.kind === "skill");
    if (!note || !skill) throw new Error("the fixture has no note or skill");
    expect(inType(note, "notes")).toBe(true);
    expect(inType(skill, "skills")).toBe(true);
    expect(inType(skill, "instructions")).toBe(false);
    // One source per tab: the rules Harbor keeps are Learnings, never Rules files.
    const harbor = items.find((i) => i.source.kind === "harbor");
    if (!harbor) throw new Error("the fixture has no Harbor rule");
    expect(inType(harbor, "instructions")).toBe(false);
    expect(inType(harbor, "learnings")).toBe(true);
    expect(inType(harbor, "notes")).toBe(false);
  });

  it("groups by where things apply: Everywhere first, then projects by name, never Other", () => {
    const names = new Map([
      ["zeta", "zeta"],
      ["alpha", "Alpha"],
    ]);
    const base = byText("Snapshot tests are not allowed");
    const make = (
      id: string,
      repoId: string | null,
      loadedBy: ("claude" | "codex" | "cursor" | "copilot")[],
    ) => ({
      ...base,
      id,
      repoId,
      loadedBy,
      source: { kind: "claude-md" as const, path: `/${id}`, line: 1 },
    });
    const groups = groupByScope(
      [
        make("z1", "zeta", ["codex"]),
        make("g1", null, ["claude"]),
        make("a1", "alpha", ["cursor"]),
        make("z2", "zeta", ["claude"]),
      ],
      names,
      ["claude", "codex", "cursor", "copilot"],
    );
    expect(groups.map((g) => [g.id, g.name, g.items.map((i) => i.id)])).toEqual(
      [
        [EVERYWHERE, "All projects", ["g1"]],
        ["alpha", "Alpha", ["a1"]],
        ["zeta", "zeta", ["z1", "z2"]],
      ],
    );
    // Who reads anything in it, in the app's order.
    expect(groups[2]?.readers).toEqual(["claude", "codex"]);
    // On the real fixture: no group is named Other, and Everywhere leads.
    const real = groupByScope(items, new Map(), facts.agents);
    expect(real.map((g) => g.name)).not.toContain("Other");
    expect(real[0]?.id).toBe(EVERYWHERE);
  });

  it("Missing for <agent>: a shared rules file that agent does not read", () => {
    const pnpm = byText("Use pnpm. Never run npm install in this repo.");
    const snapshot = byText("Snapshot tests are not allowed");
    const missingCodex = { by: "missing", id: "codex" } as const;
    expect(viewFrom(new URLSearchParams("missing=codex"))).toEqual(
      missingCodex,
    );
    expect(inView(pnpm, missingCodex, facts)).toBe(true);
    expect(inView(pnpm, { by: "missing", id: "claude" }, facts)).toBe(false);
    // Harbor's rules reach every agent; notes and skills are an agent's own.
    expect(inView(snapshot, missingCodex, facts)).toBe(false);
    expect(
      items
        .filter((i) => missingFor(i, "codex"))
        .every((i) => kindOf(i.source.kind) === "files"),
    ).toBe(true);
    // Reading it only in its folder is not missing it.
    expect(missingFor({ ...pnpm, onlyInFolder: ["codex"] }, "codex")).toBe(
      false,
    );
    expect(inView(pnpm, { by: "agent", id: "codex" }, facts)).toBe(false);
    expect(inView(snapshot, { by: "agent", id: "codex" }, facts)).toBe(true);
  });

  it("a project's view holds a file another project's CLAUDE.md imports, listed once under its own", () => {
    const pnpm = byText("Use pnpm. Never run npm install in this repo.");
    const imported = { ...pnpm, repoId: "web", importedBy: ["api"] };
    expect(inView(imported, { by: "repo", id: "web" }, facts)).toBe(true);
    expect(inView(imported, { by: "repo", id: "api" }, facts)).toBe(true);
    expect(inView(imported, { by: "repo", id: "docs" }, facts)).toBe(false);
    // The list still groups it under the project it is written in, once.
    const groups = groupByScope([imported], new Map(), facts.agents);
    expect(groups.map((g) => g.id)).toEqual(["web"]);
  });

  // Fresh-eyes F1 (2026-12-07): a note Claude saved in a folder that is no
  // project sat under "All projects", though Claude reads it only there.
  it("a Claude note of a folder that isn't a project is that folder's, never All projects", () => {
    const base = items[0];
    if (!base) throw new Error("empty fixture");
    const note = (id: string, slug: string) => ({
      ...base,
      id,
      repoId: null,
      loadedBy: [],
      importedBy: undefined,
      source: {
        kind: "claude-memory" as const,
        path: `/Users/me/.claude/projects/${slug}/memory/${id}.md`,
        line: 1,
      },
    });
    const gone = note("n1", "-Users-me-landifire");
    const home = note("n2", "-Users-me");
    const global = {
      ...base,
      id: "g1",
      repoId: null,
      source: {
        kind: "global-claude-md" as const,
        path: "/Users/me/.claude/CLAUDE.md",
        line: 1,
      },
    };
    expect(noteFolder(gone)).toBe("landifire");
    expect(noteFolder(home)).toBe("your home folder");
    expect(noteFolder(global)).toBeNull();
    expect(placeOf(gone)).toBe("folder:landifire");
    expect(placeOf(global)).toBe(EVERYWHERE);
    // Claude saved the note; the person wrote the CLAUDE.md.
    expect(authorOf(gone)).toBe("Claude Code");
    expect(authorOf(global)).toBe("You");

    const groups = groupByScope([gone, global, home], new Map(), facts.agents);
    expect(groups.map((g) => [g.name, g.items.map((i) => i.id)])).toEqual([
      ["All projects", ["g1"]],
      ["landifire, not a project", ["n1"]],
      ["your home folder, not a project", ["n2"]],
    ]);
    expect(groups[1]?.readers).toEqual([]);
    // The All projects filter and count leave it out too.
    expect(inView(gone, { by: "repo", id: EVERYWHERE }, facts)).toBe(false);
    expect(
      ruleCounts([gone, global], facts.agents).byPlace.get(EVERYWHERE),
    ).toBe(1);
  });

  // annoyed-user, 12-07: Notes' "No agent reads" filter, from ?show=unread.
  it("No agent reads: a note none of this Mac's agents loads", () => {
    expect(viewFrom(new URLSearchParams("show=unread"))).toEqual({
      by: "unread",
    });
    expect(withView(new URLSearchParams(), { by: "unread" }).toString()).toBe(
      "show=unread",
    );
    const note = items.find((i) => i.source.kind.endsWith("-memory"));
    if (!note) throw new Error("no note in the fixture");
    expect(inView(note, { by: "unread" }, facts)).toBe(false);
    expect(inView({ ...note, loadedBy: [] }, { by: "unread" }, facts)).toBe(
      true,
    );
  });

  it("who knows a rule: its readers, or every agent for Harbor's", () => {
    expect(
      readersOf(
        byText("Use pnpm. Never run npm install in this repo."),
        facts.agents,
      ),
    ).toEqual(["claude", "cursor"]);
    expect(
      readersOf(byText("Snapshot tests are not allowed"), facts.agents),
    ).toEqual([...facts.agents]);
  });
});

describe("which source tab a rule is on", () => {
  const items = fixtures.views("multi").items;
  const file = items.find((i) => i.source.kind === "claude-md");
  if (!file) throw new Error("the fixture has no CLAUDE.md rule");

  it("a file rule given to every agent keeps its Harbor copy and stays on Rules files", () => {
    const copy = {
      ...file,
      id: "harbor-copy",
      source: { kind: "harbor" as const, path: "harbor:copy", line: null },
    };
    const { rules, places } = mergeRules([file, copy]);
    const [rule] = rules;
    if (!rule) throw new Error("no merged rule");
    // Harbor's copy leads the row, as before.
    expect(rule.source.kind).toBe("harbor");
    expect(tabKind(rule, places)).toBe("files");
    expect(inType(rule, "instructions", places)).toBe(true);
    expect(inType(rule, "learnings", places)).toBe(false);
  });

  it("a rule Harbor alone keeps is a learning", () => {
    const { rules, places } = mergeRules(
      items.filter((i) => i.source.kind === "harbor"),
    );
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(tabKind(rule, places)).toBe("harbor");
  });
});

describe("where a rule can go", () => {
  const names = new Map([
    ["shop-web", "shop-web"],
    ["docs", "docs"],
  ]);

  it("names each rules file once, in plain words, project files first", () => {
    const files = ruleFileChoices(items, names);
    expect(new Set(files.map((f) => f.path)).size).toBe(files.length);
    expect(new Set(files.map((f) => f.label)).size).toBe(files.length);
    expect(files.find((f) => f.path.endsWith("shop-web/CLAUDE.md"))).toEqual(
      expect.objectContaining({
        label: "CLAUDE.md in shop-web",
        readers: ["claude", "cursor"],
      }),
    );
    expect(files.some((f) => f.path.startsWith("harbor:"))).toBe(false);
    const firstShared = files.findIndex((f) => f.repoId === null);
    if (firstShared >= 0) {
      expect(files.slice(firstShared).every((f) => f.repoId === null)).toBe(
        true,
      );
    }
  });

  it("gives a rule to one agent through a file it reads in the same project", () => {
    const vitest = byText("Tests run on vitest: pnpm test");
    expect(giveTarget(vitest, "codex", items, names)).toEqual({
      kind: "file",
      path: "/Users/dev/code/shop-web/AGENTS.md",
      label: "AGENTS.md in shop-web",
      made: false,
    });
  });

  it("with no such file, it names the file that agent reads there, which Harbor makes", () => {
    const plain = byText("Write in plain words; one idea per sentence");
    const docsAgents = "/Users/dev/code/docs/AGENTS.md";
    expect(
      giveTarget(
        plain,
        "codex",
        items,
        names,
        [plain],
        [{ agent: "codex", repoId: "docs", path: docsAgents }],
      ),
    ).toEqual({
      kind: "file",
      path: docsAgents,
      label: "AGENTS.md",
      made: true,
    });
    // An older CLI sends no list: the name an agent reads at a project's root.
    expect(giveTarget(plain, "gemini", items, names)).toEqual({
      kind: "file",
      path: "",
      label: "GEMINI.md",
      made: true,
    });
  });

  it("names nowhere for an agent with no file for every project, and no Harbor copy", () => {
    const plain = {
      ...byText("Write in plain words; one idea per sentence"),
      repoId: null,
    };
    expect(giveTarget(plain, "cursor", items, names, [plain], [])).toEqual({
      kind: "none",
    });
    expect(giveTarget(plain, "copilot", items, names)).toEqual({
      kind: "none",
    });
  });
});

describe("search", () => {
  it("needs every word, in any order, in the rule, its subject or its file", () => {
    const vitest = byText("Tests run on vitest: pnpm test");
    expect(matchesSearch(vitest, "PNPM vitest")).toBe(true);
    expect(matchesSearch(vitest, "shop-web/CLAUDE.md")).toBe(true);
    expect(matchesSearch(vitest, "vitest jest")).toBe(false);
    expect(matchesSearch(vitest, "   ")).toBe(true);
  });
});

describe("the range pick", () => {
  const order = ["a", "b", "c", "d", "e"];
  it("adds everything between the last click and this one, either way", () => {
    expect([...pickRange(order, "b", "d", new Set())]).toEqual(["b", "c", "d"]);
    expect([...pickRange(order, "d", "b", new Set(["a"]))]).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });
  it("with no last click, picks just this one", () => {
    expect([...pickRange(order, null, "c", new Set())]).toEqual(["c"]);
  });
});

describe("a rule's history", () => {
  it("finds the changes Harbor made to its file that had its words", () => {
    const history = fixtures.views("multi").history;
    const plain = byText("Write in plain words; one idea per sentence");
    expect(historyOf(plain, history).map((h) => h.id)).toEqual([
      "h-docs-duplicate",
    ]);
    expect(
      historyOf(byText("Tests run on vitest: pnpm test"), history),
    ).toEqual([]);
  });
});

describe("one rule, many places", () => {
  const twice = "Every bug fix ships with a test that failed before it";

  it("the same words in two files of a project are one rule, read by both files' readers", () => {
    const { rules, places, ruleOf } = mergeRules(items);
    expect(rules.length).toBe(items.length - 1);
    const rule = rules.find((r) => r.text === twice);
    if (!rule) throw new Error("no merged rule");
    expect(
      places.get(rule.id)?.map((p) => p.source.path.split("/").pop()),
    ).toEqual(expect.arrayContaining(["CLAUDE.md", "AGENTS.md"]));
    expect(rule.loadedBy).toEqual([...facts.agents]);
    for (const place of places.get(rule.id) ?? []) {
      expect(ruleOf.get(place.id)).toBe(rule.id);
    }
  });

  it("a copy given to another agent never adds a row", () => {
    const vitest = byText("Tests run on vitest: pnpm test");
    const copy = {
      ...vitest,
      id: "copy",
      source: {
        ...vitest.source,
        kind: "agents-md" as const,
        path: "/Users/dev/code/shop-web/AGENTS.md",
      },
      loadedBy: ["codex" as const],
      topic: "Other",
    };
    const after = mergeRules([...items, copy]);
    expect(after.rules.length).toBe(mergeRules(items).rules.length);
    // The row keeps its id and its subject, so it stays where it was.
    const rule = after.rules.find((r) => r.text === vitest.text);
    expect(rule?.id).toBe(vitest.id);
    expect(rule?.topic).toBe(vitest.topic);
    expect(rule?.loadedBy).toContain("codex");
  });

  it("the lead place is the same whatever order a scan lists the places in", () => {
    const vitest = byText("Tests run on vitest: pnpm test");
    const copy = {
      ...vitest,
      id: "copy",
      source: {
        ...vitest.source,
        kind: "agents-md" as const,
        path: "/Users/dev/code/shop-web/AGENTS.md",
      },
    };
    // A rescan lists AGENTS.md first (paths sorted); the CLAUDE.md copy still leads.
    for (const order of [
      [vitest, copy],
      [copy, vitest],
    ]) {
      const { rules, places } = mergeRules(order);
      expect(rules.map((r) => r.id)).toEqual([vitest.id]);
      expect(places.get(vitest.id)?.map((p) => p.id)).toEqual([
        vitest.id,
        "copy",
      ]);
    }
  });

  it("notes and skills always stand alone, even with the same words", () => {
    const note = items.find((i) => i.source.kind === "claude-memory");
    if (!note) throw new Error("no note");
    const again = { ...note, id: "again" };
    expect(mergeRules([note, again]).rules).toHaveLength(2);
  });
});

describe("a rule for one folder", () => {
  const root = byText("Package manager: pnpm (not npm, not yarn)");
  const nested = {
    ...root,
    id: "nested",
    text: "The API package uses fastify",
    source: {
      ...root.source,
      path: "/Users/dev/code/shop-web/packages/api/AGENTS.md",
    },
  };

  it("a rules file below another of its name covers only its folder", () => {
    expect(folderOf(nested, [...items, nested])).toBe("packages/api");
    expect(folderOf(root, [...items, nested])).toBeNull();
  });

  it("onlyInFolder alone also marks it", () => {
    const lone = { ...nested, onlyInFolder: ["codex" as const] };
    expect(folderOf(lone, [lone])).toBe("api");
  });
});

describe("missing for one agent in one place (Setup's links)", () => {
  it("keeps the place in the URL, and narrows the list to it", () => {
    const view = viewFrom(new URLSearchParams("missing=codex&repo=shop-api"));
    expect(view).toEqual({ by: "missing", id: "codex", repoId: "shop-api" });
    expect(withView(new URLSearchParams(), view).toString()).toBe(
      "missing=codex&repo=shop-api",
    );
    const missed = items.filter((i) => missingFor(i, "codex"));
    expect(missed.length).toBeGreaterThan(0);
    for (const item of missed) {
      expect(inView(item, view, facts)).toBe(item.repoId === "shop-api");
    }
  });

  it("reads `everywhere` as the place with no project", () => {
    const view = viewFrom(new URLSearchParams("repo=everywhere"));
    for (const item of items) {
      expect(inView(item, view, facts)).toBe(item.repoId === null);
    }
    expect(EVERYWHERE).toBe("everywhere");
  });
});

describe("one count for every screen", () => {
  it("counts rules, each agent's and each place's, the way the list filters them", () => {
    const { rules } = mergeRules(items);
    const counts = ruleCounts(rules, facts.agents);
    expect(counts.all).toBe(rules.length);
    for (const id of facts.agents) {
      expect(counts.byAgent.get(id)).toBe(
        rules.filter((r) => inView(r, { by: "agent", id }, facts)).length,
      );
    }
    const places = [...counts.byPlace.values()].reduce((a, b) => a + b, 0);
    expect(places).toBe(rules.length);
    expect(counts.byPlace.get(EVERYWHERE)).toBe(
      rules.filter((r) => r.repoId === null).length,
    );
  });
});
