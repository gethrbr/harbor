import { describe, expect, it } from "vitest";

import type { Finding, KnowledgeItemView } from "@/lib/api/knowledge-contract";

import { costWords, ruleProblem, wordCount } from "./rule-problems";

function rule(over: Partial<KnowledgeItemView> = {}): KnowledgeItemView {
  return {
    id: "r1",
    text: "Never `git add -A` in this tree.",
    source: { kind: "claude-md", path: "/code/shop/CLAUDE.md", line: 4 },
    repoId: "shop",
    loadedBy: ["claude"],
    heading: null,
    writtenAt: null,
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
    ...over,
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

const AGENTS = ["claude", "codex", "cursor"] as const;

describe("a rule's problem badge", () => {
  it("leads with how often agents ignored it, To fix's own count", () => {
    const r = rule({ brokenCount: 61 });
    const share = finding("share", [r]);
    expect(ruleProblem(r, [r], [share], AGENTS)).toEqual({
      kind: "broken",
      label: "Ignored 61 times",
    });
    expect(ruleProblem(rule({ brokenCount: 1 }), [r], [], AGENTS)?.label).toBe(
      "Ignored once",
    );
  });

  it("says who alone gets it when an open share finding cites it", () => {
    const r = rule();
    expect(ruleProblem(r, [r], [finding("share", [r])], AGENTS)?.label).toBe(
      "Only Claude gets it",
    );
    const two = rule({ loadedBy: ["claude", "cursor"] });
    expect(
      ruleProblem(two, [two], [finding("share", [two])], AGENTS)?.label,
    ).toBe("Only Claude and Cursor get it");
    // A done finding is not a problem any more, and To fix does not count it.
    expect(
      ruleProblem(r, [r], [finding("share", [r], "done")], AGENTS),
    ).toBeNull();
  });

  it("says written twice when an open double finding cites any of its places", () => {
    const a = rule();
    const b = rule({ id: "r2", source: { ...a.source, line: 9 } });
    expect(ruleProblem(a, [a, b], [finding("double", [b, a])], AGENTS)).toEqual(
      { kind: "double", label: "Written twice" },
    );
  });

  it("is null for a rule nothing is wrong with", () => {
    const r = rule();
    const other = rule({ id: "x", source: { ...r.source, line: 99 } });
    expect(ruleProblem(r, [r], [finding("share", [other])], AGENTS)).toBeNull();
  });
});

describe("what a rule costs", () => {
  it("counts its words as written", () => {
    expect(wordCount("Never `git add -A` in this tree.")).toBe(7);
    expect(wordCount("   ")).toBe(0);
    expect(costWords("Use pnpm")).toBe("2 words");
    expect(costWords("pnpm")).toBe("1 word");
  });
});
