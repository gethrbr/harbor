// First look's report: a line only when it is true here, most harmful first.
import { describe, expect, it } from "vitest";

import { fixtures } from "@/components/km/test-kit";
import type {
  Finding,
  KnowledgeItemView,
  KnowledgeSummary,
} from "@/lib/api/knowledge-contract";

import { factLines, reportLines, rulesInventory } from "./first-report";

const summary = fixtures.summary("multi");
const items = fixtures.views("multi").items;
const open = fixtures.findings("multi").filter((f) => f.status === "open");

function finding(
  over: Partial<Finding> & Pick<Finding, "id" | "kind">,
): Finding {
  return {
    repoId: null,
    short: "",
    question: "",
    why: "",
    evidence: [],
    proof: null,
    thinker: null,
    options: [],
    status: "open",
    ...over,
  };
}

const evidence = (n: number): Finding["evidence"] =>
  Array.from({ length: n }, (_, i) => ({
    text: `rule ${i}`,
    path: `/u/me/${i}.md`,
    line: 1,
  }));

describe("First look's report", () => {
  it("leads with the broken rules: the total, then the worst one and its fix", () => {
    const lines = reportLines(open, items, summary);
    expect(lines.map((l) => l.key)).toEqual(["broken", "cost", "double"]);
    expect(lines[0]).toMatchObject({
      title: "Your agents broke your own rules 4 times in 30 days",
      // The command the agents ran, then the rule, so "Block npm install" follows.
      detail:
        'Agents ran "npm install" 4 times, though a rule says "Never run npm install in this repo."',
      findingId: "broken-npm-install",
      action: "Block npm install",
    });
  });

  it("picks the rule broken most often as the example", () => {
    const rare = finding({
      id: "broken-rare",
      kind: "broken",
      short: "rare",
      evidence: [{ text: "rare", path: "/u/me/rare.md", line: 1 }],
    });
    const often = finding({
      id: "broken-often",
      kind: "broken",
      short: "often",
      evidence: [{ text: "often", path: "/u/me/often.md", line: 2 }],
    });
    const counted = (path: string, line: number, brokenCount: number) =>
      ({
        ...items[0],
        source: { kind: "claude-md", path, line },
        brokenCount,
      }) as KnowledgeItemView;
    const lines = reportLines(
      [rare, often],
      [counted("/u/me/rare.md", 1, 3), counted("/u/me/often.md", 2, 59)],
      summary,
    );
    expect(lines[0]).toMatchObject({
      title: "Your agents broke your own rules 62 times in 30 days",
      findingId: "broken-often",
    });
  });

  it("cuts a long rule at a word, without its Markdown ticks", () => {
    const worst = open.find((f) => f.kind === "broken")!;
    const long = {
      ...worst,
      evidence: [
        {
          ...worst.evidence[0]!,
          text: "run `npm run typecheck --workspace packages/cli` before every push",
        },
        ...worst.evidence.slice(1),
      ],
    };
    expect(reportLines([long], items, summary)[0]?.detail).toBe(
      'Agents ran "npm install" 4 times, though a rule says "run npm run typecheck --workspace…"',
    );
  });

  it("without a command to block, says the finding's own line", () => {
    const worst = open.find((f) => f.kind === "broken")!;
    const kept = {
      ...worst,
      options: worst.options.filter((o) =>
        o.changes.every((c) => c.type !== "guardrail"),
      ),
    };
    expect(reportLines([kept], items, summary)[0]?.detail).toBe(worst.short);
  });

  it("says which AGENTS.md Claude never reads, second", () => {
    const missed = finding({
      id: "missed-a",
      kind: "missed",
      short: "Claude Code never reads the 14 rules in myhealth's AGENTS.md",
      evidence: evidence(14),
    });
    const lines = reportLines([...open, missed], items, summary);
    expect(lines.map((l) => l.key)).toEqual([
      "broken",
      "missed",
      "cost",
      "double",
    ]);
    expect(lines[1]).toMatchObject({
      title: "Claude Code never reads the 14 rules in myhealth's AGENTS.md",
      findingId: "missed-a",
      action: "Make Claude read it",
    });

    const two = reportLines(
      [
        missed,
        finding({ id: "missed-b", kind: "missed", evidence: evidence(3) }),
      ],
      items,
      summary,
    );
    expect(two[0]?.title).toBe(
      "Claude Code never reads 17 rules in 2 AGENTS.md files",
    );
  });

  it("names the words before every message and the skills that never ran", () => {
    const skills = finding({
      id: "cost-skills",
      kind: "cost",
      short: "103 skills not used in 30 days",
      evidence: evidence(103),
    });
    const lines = reportLines([...open, skills], items, summary);
    const cost = lines.find((l) => l.key === "cost");
    expect(cost).toMatchObject({
      // 7,974 tokens for Claude Code, the heaviest reader.
      title: "About 6,000 words read before every Claude Code message",
      detail: "103 of your own skills never ran in 30 days",
      findingId: "cost-skills",
      action: "See them",
    });
  });

  it("puts the costliest plugin second, after broken rules, with how many more", () => {
    const plugin = (id: string, question: string) =>
      finding({ id, kind: "plugin-unused", short: id, question });
    const lines = reportLines(
      [
        ...open,
        plugin(
          "posthog",
          "The posthog plugin adds 161 skills to every message. You used one of them once in 30 days.",
        ),
        plugin("seo", "The seo plugin adds 26 skills to every message."),
      ],
      items,
      summary,
    );
    expect(lines.map((l) => l.key)).toEqual([
      "broken",
      "plugin",
      "cost",
      "double",
    ]);
    expect(lines[1]).toMatchObject({
      kind: "plugin-unused",
      title:
        "The posthog plugin adds 161 skills to every message. You used one of them once in 30 days.",
      detail: "1 more plugin you hardly use",
      findingId: "posthog",
    });
  });

  it("counts rules written twice and notes Claude cannot see on one line", () => {
    const unlisted = finding({
      id: "unlisted",
      kind: "memory-unlisted",
      evidence: evidence(21),
    });
    const lines = reportLines([...open, unlisted], items, summary);
    expect(lines.at(-1)).toMatchObject({
      key: "double",
      title: "1 rule written twice, 21 memories Claude can't see",
      findingId: "double-pnpm",
    });
    expect(reportLines([unlisted], items, summary)[0]).toMatchObject({
      title: "21 memories Claude can't see",
      findingId: "unlisted",
      action: "Show Claude",
    });
  });

  it("has no lines when nothing is wrong, and none for kinds it does not tell", () => {
    expect(reportLines([], items, summary)).toEqual([]);
    const share = open.filter(
      (f) => f.kind === "share" || f.kind === "conflict",
    );
    expect(reportLines(share, items, summary)).toEqual([]);
  });

  it("works without a summary: no word count, 30 days", () => {
    const lines = reportLines(open, items, null as KnowledgeSummary | null);
    expect(lines[0]?.title).toBe(
      "Your agents broke your own rules 4 times in 30 days",
    );
    expect(lines.find((l) => l.key === "cost")?.title).toBe(
      "CLAUDE.md is about 4 pages long",
    );
  });
});

describe("the facts that fill a thin report", () => {
  type Rule = Parameters<typeof rulesInventory>[0][number];
  const rule = (
    kind: Rule["source"]["kind"],
    path: string,
    repoId: string | null,
    loadedBy: Rule["loadedBy"],
  ): Rule => ({ source: { kind, path, line: 1 }, repoId, loadedBy });
  const repos = [
    { id: "r1", name: "shop-api" },
    { id: "r2", name: "docs" },
  ];

  it("counts rules files only, and names a CLAUDE.md that just points to AGENTS.md", () => {
    const inventory = rulesInventory(
      [
        // shop-api: Claude reads AGENTS.md through CLAUDE.md, which says nothing else.
        rule("agents-md", "/c/shop-api/AGENTS.md", "r1", ["codex", "claude"]),
        rule("agents-md", "/c/shop-api/AGENTS.md", "r1", ["codex", "claude"]),
        // docs: CLAUDE.md has its own rules, so it is not a stub.
        rule("agents-md", "/c/docs/AGENTS.md", "r2", ["codex", "claude"]),
        rule("claude-md", "/c/docs/CLAUDE.md", "r2", ["claude"]),
        rule("global-claude-md", "/home/CLAUDE.md", null, ["claude"]),
        // Not rules files.
        rule("claude-memory", "/home/memory/a.md", null, ["claude"]),
        rule("skill", "/home/skills/x/SKILL.md", null, ["claude"]),
        rule("harbor", "harbor:1", null, ["cursor"]),
      ],
      repos,
    );
    expect(inventory).toEqual({
      rules: 5,
      files: 4,
      readers: ["claude", "codex"],
      stubs: ["shop-api"],
    });
    const [inv] = factLines(inventory, [], null, 5);
    expect(inv).toMatchObject({
      key: "inventory",
      title: "5 rules in 4 files, read by Claude Code and Codex",
      detail: "In shop-api, CLAUDE.md just points to AGENTS.md",
    });
  });

  it("leads with the load, unless a cost finding already says it", () => {
    const inventory = rulesInventory(items, summary.repos);
    const keys = factLines(inventory, [], summary, 5).map((f) => f.key);
    expect(keys).toEqual(["weight", "inventory"]);
    const withCost = reportLines(open, items, summary).filter(
      (l) => l.key === "cost",
    );
    expect(withCost).toHaveLength(1);
    expect(
      factLines(inventory, withCost, summary, 5).map((f) => f.key),
    ).toEqual(["inventory"]);
    expect(factLines(inventory, [], summary, 1).map((f) => f.key)).toEqual([
      "weight",
    ]);
  });

  it("with no rules file at all, gives one calm next step", () => {
    const none = rulesInventory([], []);
    expect(factLines(none, [], summary, 0)).toEqual([
      expect.objectContaining({
        key: "empty",
        action: { label: "Write a rule", to: "/instructions" },
      }),
    ]);
  });
});
