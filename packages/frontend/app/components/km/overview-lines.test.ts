import { describe, expect, it } from "vitest";

import { fixtures } from "@/components/km/test-kit";
import type {
  Finding,
  FindingKind,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";

import {
  cardSentence,
  harmRank,
  missesLine,
  overviewCards,
  overviewVerdict,
  shortActionLabel,
} from "./overview-lines";

function finding(
  id: string,
  kind: FindingKind,
  question: string,
  short = id,
  open?: string,
): Finding {
  return {
    id,
    kind,
    repoId: null,
    short,
    question,
    why: "",
    evidence: [],
    proof: null,
    thinker: null,
    options: [
      {
        id: open ? "open" : "fix",
        label: `Fix ${id}`,
        detail: "",
        suggested: true,
        changes: [{ type: "none" }],
        ...(open ? { open } : {}),
      },
      {
        id: "keep",
        label: "Leave it",
        detail: "",
        suggested: false,
        changes: [{ type: "none" }],
      },
    ],
    status: "open",
  };
}

/** A broken-rule finding whose fix blocks `pattern`, citing one rule line. */
function broken(id: string, pattern: string, path: string): Finding {
  const base = finding(id, "broken", "Block it?", `${id} short`);
  return {
    ...base,
    evidence: [{ text: "Never run git add -A", path, line: 1 }],
    options: base.options.map((o) =>
      o.suggested
        ? {
            ...o,
            changes: [
              {
                type: "guardrail",
                pattern,
                message: "",
                repoId: null,
                mode: "block",
              },
            ],
          }
        : o,
    ),
  };
}

/** The rule item at `path`, broken `times` times. */
function counted(path: string, times: number): KnowledgeItemView {
  return {
    ...fixtures.views("multi").items[0],
    source: { kind: "claude-md", path, line: 1 },
    brokenCount: times,
  } as KnowledgeItemView;
}

describe("cardSentence", () => {
  it("says a broken rule in First look's words", () => {
    expect(
      cardSentence(broken("b", "git add -A", "/u/me/CLAUDE.md"), [
        counted("/u/me/CLAUDE.md", 61),
      ]),
    ).toBe(
      'Agents ran "git add -A" 61 times, though a rule says "Never run git add -A"',
    );
  });

  it("says the problem, not the question", () => {
    expect(
      cardSentence(
        finding(
          "s",
          "stale",
          "CLAUDE.md names a file that is gone. Remove the line?",
        ),
      ),
    ).toBe("CLAUDE.md names a file that is gone.");
  });

  it("uses the short line where it says the harm better, or the question is only a question", () => {
    expect(
      cardSentence(
        finding(
          "m",
          "missed",
          "Claude Code reads the CLAUDE.md beside it. Add @AGENTS.md?",
          "Claude Code never reads the 14 rules in myhealth's AGENTS.md",
        ),
      ),
    ).toBe("Claude Code never reads the 14 rules in myhealth's AGENTS.md.");
    expect(
      cardSentence(
        finding("c", "conflict", "Which is right?", "Two rules disagree"),
      ),
    ).toBe("Two rules disagree.");
  });
});

describe("overviewCards", () => {
  it("makes one card per kind, most harmful first, counting the rest of each kind", () => {
    const cards = overviewCards([
      finding("d1", "double", "The same rule is written twice in web."),
      finding("b1", "broken", "Claude ran rm 3 times. Block it?"),
      finding("b2", "broken", "Claude ran curl 2 times. Block it?"),
      finding("s1", "share", "44 rules reach only Claude Code. Send them?"),
    ]);
    expect(cards.map((c) => [c.kind, c.finding.id, c.more])).toEqual([
      ["broken", "b1", 1],
      ["share", "s1", 0],
      ["double", "d1", 0],
    ]);
    expect(cards[0]?.option.label).toBe("Fix b1");
    expect(cards[0]?.direct).toBe(true);
  });

  it("leads the broken card with the most-broken rule, as First look does", () => {
    const [card] = overviewCards(
      [
        broken("rare", "rm", "/u/me/rare.md"),
        broken("often", "git add -A", "/u/me/often.md"),
      ],
      [counted("/u/me/rare.md", 3), counted("/u/me/often.md", 59)],
    );
    expect([card?.finding.id, card?.more]).toEqual(["often", 1]);
  });

  it("opens the card instead of acting when the fix is a file to edit by hand", () => {
    const [card] = overviewCards([
      finding("c1", "cut", "Too long.", "Codex skips 3 rules", "/AGENTS.md"),
    ]);
    expect(card?.direct).toBe(false);
  });
});

describe("overviewVerdict", () => {
  it("says all good when nothing is open", () => {
    expect(overviewVerdict([])).toBe(
      "All good. Your agents get your rules and follow them.",
    );
  });

  it("never says all good while an agent misses rules", () => {
    expect(overviewVerdict([], 0, 6)).toBe(
      "All good. Your agents get your rules and follow them.",
    );
    expect(overviewVerdict([], 6, 6)).toBe(
      "All 6 of your agents miss some of your rules. See where below.",
    );
    expect(overviewVerdict([], 2, 6)).toBe(
      "2 of your 6 agents miss some of your rules. See where below.",
    );
    expect(overviewVerdict([], 1, 6)).toBe(
      "1 of your 6 agents misses some of your rules. See where below.",
    );
    expect(missesLine(1, 1)).toBe(
      "Your agent misses some of your rules. See where below.",
    );
  });

  it("leads with the worst kind and counts every open finding", () => {
    expect(
      overviewVerdict([
        finding("b1", "broken", "q"),
        finding("d1", "double", "q"),
      ]),
    ).toBe(
      "2 things to fix, in 2 groups. The worst: your agents skip some of your rules.",
    );
    expect(overviewVerdict([finding("d1", "double", "q")])).toBe(
      "1 thing to fix. Nothing urgent: your agents get your rules and follow them.",
    );
  });
});

describe("harmRank", () => {
  it("ranks the cards and the pane's queue the same way, worst first", () => {
    expect(harmRank("broken")).toBeLessThan(harmRank("missed"));
    expect(harmRank("missed")).toBeLessThan(harmRank("unused"));
  });

  it("puts an unknown kind after every known one", () => {
    expect(harmRank(undefined)).toBeGreaterThan(harmRank("learned"));
  });

  it("matches the order of the cards, so the pane's first is the first card", () => {
    const open = [
      finding("u", "unused", "Never used."),
      finding("b", "broken", "Ignored."),
    ];
    const kinds = overviewCards(open).map((card) => card.kind);
    const sorted = [...kinds].sort((a, b) => harmRank(a) - harmRank(b));
    expect(kinds).toEqual(sorted);
    expect(kinds[0]).toBe("broken");
  });
});

describe("shortActionLabel", () => {
  it("says a send to many agents as a count", () => {
    expect(
      shortActionLabel(
        "Send them to Claude Code, Codex, Cursor, Copilot, Gemini CLI and OpenCode",
      ),
    ).toBe("Send to 6 agents");
    expect(shortActionLabel("Give it to Cursor and Copilot")).toBe(
      "Give to 2 agents",
    );
  });

  it("keeps a label that is short already, or names one agent", () => {
    expect(shortActionLabel("Make Claude read AGENTS.md")).toBe(
      "Make Claude read AGENTS.md",
    );
    expect(shortActionLabel("Send them to Cursor")).toBe("Send them to Cursor");
  });
});
