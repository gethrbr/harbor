import { describe, expect, it } from "vitest";

import type { KgAtom } from "@/lib/api/kg";

import { nextSearchMatch, rankSearchMatches } from "./graph-search";

const atom = (id: string, body: string, tags: string[] = []): KgAtom => ({
  id,
  type: "convention",
  tags,
  body,
  confidence: 0.9,
  lastAccessedAt: "2026-10-01T00:00:00Z",
  reverted: false,
  edges: [],
});

const ATOMS = [
  atom("a1", "Deploys go through the release workflow"),
  atom("a2", "Never force push a release branch", ["git"]),
  atom("a3", "Spacing is a 4px scale"),
];

describe("rankSearchMatches", () => {
  it("puts the atom matching the most words first", () => {
    expect(rankSearchMatches(ATOMS, "release push")).toEqual(["a2"]);
    expect(rankSearchMatches(ATOMS, "release")).toEqual(["a1", "a2"]);
  });

  it("reads tags as well as the body", () => {
    expect(rankSearchMatches(ATOMS, "git")).toEqual(["a2"]);
  });

  it("matches nothing on an empty or one-letter query", () => {
    expect(rankSearchMatches(ATOMS, "")).toEqual([]);
    expect(rankSearchMatches(ATOMS, "  a ")).toEqual([]);
  });
});

describe("nextSearchMatch, what Enter opens", () => {
  it("opens the best match first", () => {
    expect(nextSearchMatch(["a1", "a2"], null)).toBe("a1");
    expect(nextSearchMatch(["a1", "a2"], "a3")).toBe("a1");
  });

  it("walks to the next match, and wraps at the end", () => {
    expect(nextSearchMatch(["a1", "a2"], "a1")).toBe("a2");
    expect(nextSearchMatch(["a1", "a2"], "a2")).toBe("a1");
  });

  it("has nothing to open with no match", () => {
    expect(nextSearchMatch([], null)).toBeNull();
  });
});
