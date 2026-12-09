import { describe, expect, it } from "vitest";

import type { LibraryEntry } from "@/lib/api/guardrails";
import type { Finding } from "@/lib/api/knowledge-contract";

import { buildCards } from "./library";
import { type RanAgainstRule, ranLabel } from "./ran-against-rules";

function broken(
  id: string,
  pattern: string,
  rule: { text: string; path: string; line: number },
  runs = 2,
): Finding {
  return {
    id,
    kind: "broken",
    repoId: "r1",
    short: "",
    question: "",
    why: "",
    evidence: [
      { text: rule.text, path: rule.path, line: rule.line },
      ...Array.from({ length: runs }, () => ({
        text: pattern,
        path: null,
        line: null,
        bad: true,
      })),
    ],
    proof: null,
    thinker: null,
    options: [
      {
        id: "block",
        label: `Block ${pattern}`,
        detail: "",
        suggested: true,
        changes: [
          {
            type: "guardrail",
            pattern,
            message: `This project's rules say: ${rule.text}`,
            repoId: "r1",
            mode: "block",
          },
        ],
      },
      {
        id: "rule-only",
        label: "Keep",
        detail: "",
        suggested: false,
        changes: [],
      },
    ],
    status: "open",
  };
}

/** What the server answers for one broken finding (`GET /knowledge/ran-against-rules`). */
function ranOf(finding: Finding, times: number): RanAgainstRule {
  const option = finding.options[0]!;
  const change = option.changes[0]!;
  if (change.type !== "guardrail") throw new Error("not a block");
  return {
    finding,
    option,
    command: change.pattern,
    message: change.message,
    rule: finding.evidence[0]?.text ?? "",
    times,
  };
}

const RULE_A = { text: "Never `git add -A`", path: "/r/CLAUDE.md", line: 3 };
const RULE_B = { text: "Never pkill -f", path: "/r/AGENTS.md", line: 9 };

describe("ranLabel", () => {
  it("words the count", () => {
    expect(ranLabel(1)).toBe("Your agents ran this once");
    expect(ranLabel(1253)).toBe("Your agents ran this 1,253 times");
  });
});

describe("buildCards with commands your agents ran", () => {
  const entry = {
    id: "git-add-all",
    command: "git add -A",
    why: "Stages everything.",
    shelf: "git",
    tools: [],
  } as unknown as LibraryEntry;

  it("puts them first, merging one the library already has", () => {
    // Most-run first, as the server sends them.
    const ran = [
      ranOf(broken("f2", "npx tsc", RULE_B), 40),
      ranOf(broken("f1", "git add -A", RULE_A), 4),
    ];
    const cards = buildCards([entry], [], ran);
    expect(cards.map((c) => [c.key, c.ran?.times ?? null])).toEqual([
      ["ran:f2", 40],
      ["git-add-all", 4],
    ]);
    // The merged card keeps the library's own wording and Add.
    expect(cards[1].entry).toBe(entry);
    expect(cards[1].why).toBe("Stages everything.");
    // A rule's Markdown ticks are not shown on the row.
    expect(cards[0].why).toBe("This project's rules say: Never pkill -f");
  });
});
