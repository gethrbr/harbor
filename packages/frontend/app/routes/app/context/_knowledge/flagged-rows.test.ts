import { describe, expect, it } from "vitest";

import type { AtomRetirement } from "@/lib/api/retirements";

import {
  countMayBeStale,
  filterByFlag,
  isMayBeStale,
  parseFlagFilter,
} from "./flagged-rows";
import type { KnowledgeRow, KnowledgeRowStatus } from "./knowledge-rows";

function receipt(outcome: "proposed" | "retired"): AtomRetirement {
  return {
    atomId: "ka_conv_1",
    conventionId: "c1",
    factId: null,
    outcome,
    cause: "subject-death",
    undecidableReason: outcome === "proposed" ? "multi-repo-scope" : null,
    evidence: "`src/styles/redesign.css` was deleted from the repository.",
    signalKind: "repo_push",
    signalRef: "dfb1d84",
    reposInScope: 2,
    citationCount: 13,
    decidedAt: "2026-08-30T00:00:00.000Z",
  };
}

function row(id: string, status: KnowledgeRowStatus = "ACTIVE"): KnowledgeRow {
  return {
    id,
    kind: "RULE",
    title: id,
    status,
    scopeLevel: "WORKSPACE",
    spaceId: null,
    spaceIds: [],
    spaceNames: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    measurable: true,
    addedBy: null,
    search: id,
    entity: { type: "convention", data: { id } as never },
  };
}

describe("isMayBeStale", () => {
  it("counts a proposed receipt and never a retired one", () => {
    expect(isMayBeStale(receipt("proposed"))).toBe(true);
    expect(isMayBeStale(receipt("retired"))).toBe(false);
  });

  // The common input by a wide margin: most rows have no receipt at all.
  it("is false for a row nothing was ever decided about", () => {
    expect(isMayBeStale(undefined)).toBe(false);
  });
});

describe("countMayBeStale: what the banner promises", () => {
  it("counts the flagged rows and nothing else", () => {
    const index = new Map([
      ["a", receipt("proposed")],
      ["b", receipt("retired")],
      ["c", receipt("proposed")],
    ]);

    expect(
      countMayBeStale([row("a"), row("b"), row("c"), row("d")], index),
    ).toBe(2);
  });

  it("ignores a flagged row somebody has since archived", () => {
    const index = new Map([["a", receipt("proposed")]]);

    expect(countMayBeStale([row("a", "ARCHIVED")], index)).toBe(0);
  });
});

describe("filterByFlag", () => {
  it("passes everything through under the default lens", () => {
    const rows = [row("a"), row("b")];

    expect(filterByFlag(rows, new Map(), "ALL")).toHaveLength(2);
  });

  it("keeps an archived flagged row when the reader asked for archived", () => {
    const index = new Map([["a", receipt("proposed")]]);

    expect(
      filterByFlag([row("a", "ARCHIVED")], index, "MAY_BE_STALE"),
    ).toHaveLength(1);
  });
});

describe("parseFlagFilter", () => {
  it("round-trips a known value and falls back on anything else", () => {
    expect(parseFlagFilter("MAY_BE_STALE")).toBe("MAY_BE_STALE");
    expect(parseFlagFilter("nonsense")).toBe("ALL");
    expect(parseFlagFilter(null)).toBe("ALL");
  });
});
