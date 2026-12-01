import { describe, expect, it } from "vitest";

import { STORED_FACT_ATOM_TYPE } from "@/lib/stored-values";

import { tallyNodeKinds, visibleCommunities } from "./graph-tally";

const atom = (id: string, nodeType: string) => ({
  id,
  nodeType,
  atom: { id },
});
const linked = (id: string, nodeType: string) => ({
  id,
  nodeType,
  atom: null,
});

describe("tallyNodeKinds", () => {
  it("does not count synthesised nodes as atoms: the `Atoms 326` bug", () => {
    // The prod shape: 279 atoms, plus 47 PR nodes minted from `pr:` edges.
    const nodes = [
      ...Array.from({ length: 243 }, (_, i) => atom(`c${i}`, "convention")),
      ...Array.from({ length: 36 }, (_, i) =>
        atom(`m${i}`, STORED_FACT_ATOM_TYPE),
      ),
      ...Array.from({ length: 47 }, (_, i) => linked(`pr:o/r#${i}`, "pr")),
    ];

    const tally = tallyNodeKinds(nodes);

    expect(tally.atomNodeCount).toBe(279);
    expect(tally.atomNodeCount).not.toBe(nodes.length);
    expect(tally.atomKindCounts).toEqual([
      ["convention", 243],
      [STORED_FACT_ATOM_TYPE, 36],
    ]);
    expect(tally.atomKindCounts.map(([kind]) => kind)).not.toContain("pr");
    expect(tally.linkedKindCounts).toEqual([["pr", 47]]);
  });

  it("keeps a filtered view's linked nodes visible but separate", () => {
    // The `Rules` lens in prod: 243 conventions and the 38 PRs implementing them.
    const nodes = [
      ...Array.from({ length: 243 }, (_, i) => atom(`c${i}`, "convention")),
      ...Array.from({ length: 38 }, (_, i) => linked(`pr:o/r#${i}`, "pr")),
    ];

    const tally = tallyNodeKinds(nodes);

    expect(tally.atomNodeCount).toBe(243);
    expect(tally.linkedKindCounts).toEqual([["pr", 38]]);
  });

  it("orders by count and breaks ties by name so the legend is stable", () => {
    const tally = tallyNodeKinds([
      atom("a", STORED_FACT_ATOM_TYPE),
      atom("b", "convention"),
      atom("c", "run-outcome"),
    ]);

    expect(tally.atomKindCounts).toEqual([
      ["convention", 1],
      ["run-outcome", 1],
      [STORED_FACT_ATOM_TYPE, 1],
    ]);
  });

  it("returns empty tallies for an empty graph", () => {
    expect(tallyNodeKinds([])).toEqual({
      atomKindCounts: [],
      linkedKindCounts: [],
      atomNodeCount: 0,
    });
  });
});

describe("visibleCommunities", () => {
  it("treats -1 as absence, not as community zero", () => {
    const nodes = [atom("a", "convention"), atom("b", "convention")];

    expect(visibleCommunities(nodes, { a: -1, b: -1 }).size).toBe(0);
    expect([...visibleCommunities(nodes, { a: 0, b: -1 })]).toEqual([0]);
  });

  it("ignores atoms the brain map never assigned", () => {
    const nodes = [atom("a", "convention"), atom("b", "convention")];

    expect([...visibleCommunities(nodes, { a: 7 })]).toEqual([7]);
  });

  it("never counts a synthesised node's community", () => {
    const nodes = [atom("a", "convention"), linked("pr:o/r#1", "pr")];

    // A PR node has no cluster; were it keyed by accident it would invent one.
    expect(visibleCommunities(nodes, { a: 3, "pr:o/r#1": 9 }).has(9)).toBe(
      false,
    );
  });

  it("counts each community once however many atoms carry it", () => {
    const nodes = [
      atom("a", "convention"),
      atom("b", "convention"),
      atom("c", "convention"),
    ];

    expect(visibleCommunities(nodes, { a: 3, b: 3, c: 4 }).size).toBe(2);
  });

  it("shrinks with the view: the `62 atoms · 27 clusters` bug", () => {
    const all = [
      atom("m1", STORED_FACT_ATOM_TYPE),
      atom("m2", STORED_FACT_ATOM_TYPE),
      atom("c1", "convention"),
      atom("c2", "convention"),
    ];
    const nodeCommunity = { m1: 1, m2: 1, c1: 2, c2: 3 };

    expect(visibleCommunities(all, nodeCommunity).size).toBe(3);
    // Filtered to memory only, two of those three clusters have nothing on
    // screen. The panel must not keep claiming three.
    const memoryOnly = all.filter((n) => n.nodeType === STORED_FACT_ATOM_TYPE);
    expect(visibleCommunities(memoryOnly, nodeCommunity).size).toBe(1);
  });
});
