import { describe, expect, it } from "vitest";

import type { Finding, KnowledgeItemView } from "@/lib/api/knowledge-contract";

import { knowledgeLinks, type LinkKind } from "./knowledge-links";
import { mergeRules } from "./manager";

let next = 0;
function item(
  text: string,
  over: Partial<KnowledgeItemView> & {
    path?: string;
    line?: number | null;
    kind?: KnowledgeItemView["source"]["kind"];
  } = {},
): KnowledgeItemView {
  next += 1;
  const { path, line, kind, ...rest } = over;
  return {
    id: `i${next}`,
    text,
    source: {
      kind: kind ?? "claude-md",
      path: path ?? `/code/shop/CLAUDE.md`,
      line: line === undefined ? next : line,
    },
    repoId: "shop",
    loadedBy: ["claude"],
    heading: null,
    writtenAt: null,
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
    ...rest,
  };
}

function finding(
  kind: Finding["kind"],
  cites: readonly KnowledgeItemView[],
  status: Finding["status"] = "open",
): Finding {
  return {
    id: `f-${kind}`,
    kind,
    repoId: "shop",
    short: kind,
    question: "",
    why: "",
    evidence: cites.map((c) => ({
      text: c.text,
      path: c.source.path,
      line: c.source.line,
    })),
    proof: null,
    thinker: null,
    options: [],
    status,
  };
}

function linksOf(
  items: KnowledgeItemView[],
  findings: Finding[] = [],
): { kind: LinkKind; pair: string[] }[] {
  const { rules, ruleOf } = mergeRules(items);
  const textOf = new Map(items.map((i) => [i.id, i.text]));
  return knowledgeLinks({ rules, items, ruleOf, findings }).links.map((l) => ({
    kind: l.kind,
    pair: [textOf.get(l.source) ?? l.source, textOf.get(l.target) ?? l.target],
  }));
}

describe("knowledgeLinks", () => {
  it("joins the rows an open conflict or double cites, and nothing a closed one cites", () => {
    const vitest = item("Tests run on vitest");
    const jest = item("Run the tests with jest", {
      path: "/code/shop/AGENTS.md",
    });
    const pnpm = item("Use pnpm");
    const yarn = item("Always use yarn");
    expect(
      linksOf(
        [vitest, jest, pnpm, yarn],
        [
          finding("conflict", [vitest, jest]),
          finding("double", [pnpm, yarn], "done"),
        ],
      ),
    ).toEqual([{ kind: "conflict", pair: [vitest.text, jest.text] }]);
  });

  it("the same words in two projects are one line; in one project they are one row, so no line", () => {
    const shop = item("Money is stored in cents.");
    const docs = item("money is stored in cents", {
      repoId: "docs",
      path: "/code/docs/CLAUDE.md",
    });
    const again = item("Money is stored in cents.", {
      path: "/code/shop/AGENTS.md",
    });
    expect(linksOf([shop, docs, again])).toEqual([
      { kind: "same-words", pair: [shop.text, docs.text] },
    ]);
  });

  it("nearly the same words link when their rare words match, not when they share common ones", () => {
    const filler = Array.from({ length: 20 }, (_, n) =>
      item(`Run pnpm before commit in package${n}a and folder${n}b`),
    );
    const named = item("Prefer named exports over default exports");
    const always = item(
      "Always use named exports in this codebase, never default exports.",
    );
    const links = linksOf([...filler, named, always]);
    expect(links).toContainEqual({
      kind: "similar",
      pair: [named.text, always.text],
    });
    // The filler rows share "run", "pnpm", "before" and "commit" with each
    // other, and differ in the rest: no line between any two of them.
    expect(links.filter((l) => l.pair.includes(filler[0].text))).toEqual([]);
  });

  it("short rows are never called alike", () => {
    expect(linksOf([item("Use pnpm only"), item("Use pnpm always")])).toEqual(
      [],
    );
  });

  it("a markdown link or a [[name]] to a note joins the line to that note", () => {
    const dir = "/home/me/.claude/projects/shop/memory";
    const index = item("- [Deploys](deploys.md): how we ship", {
      kind: "claude-memory",
      path: `${dir}/MEMORY.md`,
      repoId: null,
    });
    const note = item("We deploy from master only", {
      kind: "claude-memory",
      path: `${dir}/deploys.md`,
      line: 1,
      repoId: null,
    });
    const wiki = item("Superseded by [[deploys]]", {
      kind: "claude-memory",
      path: `${dir}/old.md`,
      line: 1,
      repoId: null,
    });
    const web = item("See [the docs](https://example.com/a.md)", {
      kind: "claude-memory",
      path: `${dir}/web.md`,
      repoId: null,
    });
    expect(linksOf([index, note, wiki, web])).toEqual([
      { kind: "points-to", pair: [index.text, note.text] },
      { kind: "points-to", pair: [wiki.text, note.text] },
    ]);
  });

  it("a rule names a skill in backticks or as a hyphenated skill, not as a bare word or a web route", () => {
    const skill = item("better-ui: Polishes surfaces", {
      kind: "skill",
      path: "/code/shop/.claude/skills/better-ui/SKILL.md",
      line: null,
    });
    const pricing = item("pricing: Help with pricing", {
      kind: "skill",
      path: "/code/shop/.claude/skills/pricing/SKILL.md",
      line: null,
    });
    const ticked = item("Before UI work, load `better-ui`");
    const prose = item("Follow the better-ui skill for corners");
    const route = item("The home page links to /pricing and the pricing table");
    const links = linksOf([skill, pricing, ticked, prose, route]);
    expect(links).toEqual([
      { kind: "skill", pair: [ticked.text, skill.text] },
      { kind: "skill", pair: [prose.text, skill.text] },
    ]);
  });

  it("a shared topic links within a project or to a global rule, never across two projects, and Other is no topic", () => {
    const a = item("Branch names start with feat/", { topic: "Git" });
    const b = item("Never push to main", { topic: "Git" });
    const global = item("Sign every commit", {
      topic: "Git",
      repoId: null,
      path: "/home/me/.claude/CLAUDE.md",
    });
    const elsewhere = item("Squash before merge", {
      topic: "Git",
      repoId: "docs",
      path: "/code/docs/CLAUDE.md",
    });
    const other1 = item("Use tabs");
    const other2 = item("Name files in kebab-case");
    const links = linksOf([a, b, global, elsewhere, other1, other2]);
    expect(links.every((l) => l.kind === "topic")).toBe(true);
    const pairs = links.map((l) => [...l.pair].sort().join(" + "));
    // No words in common, so each joins the topic's most typical member it
    // may relate to: here the global rule, which relates to all of them.
    expect(pairs).toEqual(
      expect.arrayContaining(
        [
          `${a.text} + ${global.text}`,
          `${b.text} + ${global.text}`,
          `${global.text} + ${elsewhere.text}`,
        ].map((p) => p.split(" + ").sort().join(" + ")),
      ),
    );
    expect(pairs).not.toContain(`${a.text} + ${elsewhere.text}`);
    expect(pairs).not.toContain(`${b.text} + ${elsewhere.text}`);
    expect(pairs.some((p) => p.includes(other1.text))).toBe(false);
  });

  it("a topic line is drawn on the map but never listed under Linked in the panel", () => {
    const a = item("Branch names start with feat/", { topic: "Git" });
    const b = item("Never push to main", { topic: "Git" });
    const result = knowledgeLinks({
      ...mergeRules([a, b]),
      items: [a, b],
      findings: [],
    });
    expect(result.links.map((l) => l.kind)).toEqual(["topic"]);
    expect(result.byRule.size).toBe(0);
  });

  it("a big topic links each rule to its closest members in words, not to every member", () => {
    const rules = [
      item("Run unit tests with vitest before pushing", { topic: "Tests" }),
      item("Unit tests live beside the file with vitest", { topic: "Tests" }),
      item("Vitest unit tests mock the network", { topic: "Tests" }),
      item("E2E browser flows use playwright", { topic: "Tests" }),
      item("Playwright browser flows record a trace", { topic: "Tests" }),
      item("Playwright E2E browser runs in CI", { topic: "Tests" }),
    ];
    const links = linksOf(rules);
    // A clique would be 15 lines; each rule adds at most 2.
    expect(links.length).toBeLessThanOrEqual(rules.length * 2);
    const pairs = links.map((l) => l.pair.join(" + "));
    const vitest = rules.slice(0, 3).map((r) => r.text);
    const playwright = rules.slice(3).map((r) => r.text);
    // Like with like: no line from a vitest rule to a playwright one.
    expect(
      pairs.some(
        (p) =>
          vitest.some((t) => p.includes(t)) &&
          playwright.some((t) => p.includes(t)),
      ),
    ).toBe(false);
  });

  it("a pair gets one line, of its strongest kind, and each end names it from its side", () => {
    const vitest = item("Tests run on vitest", { topic: "Testing" });
    const jest = item("Run the tests with jest", { topic: "Testing" });
    const { rules, ruleOf } = mergeRules([vitest, jest]);
    const result = knowledgeLinks({
      rules,
      items: [vitest, jest],
      ruleOf,
      findings: [finding("conflict", [vitest, jest])],
    });
    expect(result.links).toHaveLength(1);
    expect(result.links[0]?.kind).toBe("conflict");
    expect(result.byRule.get(vitest.id)).toEqual([
      { id: jest.id, kind: "conflict", label: "Disagrees with" },
    ]);

    const dir = "/m";
    const index = item("[Note](n.md)", {
      kind: "claude-memory",
      path: `${dir}/MEMORY.md`,
    });
    const note = item("The note", {
      kind: "claude-memory",
      path: `${dir}/n.md`,
      line: 1,
    });
    const pointed = knowledgeLinks({
      ...mergeRules([index, note]),
      items: [index, note],
      findings: [],
    });
    expect(pointed.byRule.get(index.id)?.[0]?.label).toBe("Points to");
    expect(pointed.byRule.get(note.id)?.[0]?.label).toBe("Pointed to by");
  });
});
