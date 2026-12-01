import { describe, expect, it } from "vitest";

import {
  assignIslands,
  bridgeCurve,
  bridgePoint,
  countBridges,
  layoutIslands,
  type IslandLinkInput,
} from "./graph-islands";

const node = (id: string, radius = 4) => ({ id, radius });
const link = (source: string, target: string): IslandLinkInput => ({
  source,
  target,
});
const communities =
  (map: Record<string, number>) =>
  (id: string): number | undefined =>
    map[id];

describe("assignIslands", () => {
  it("puts an atom with no community on its neighbours' majority island", () => {
    const islandOf = assignIslands(
      [node("a"), node("b"), node("c"), node("x")],
      [link("x", "a"), link("x", "b"), link("x", "c")],
      communities({ a: 1, b: 1, c: 2 }),
    );
    expect(islandOf.get("x")).toBe(1);
  });

  it("breaks a tied vote toward the lower community, whatever the order", () => {
    const nodes = [node("a"), node("b"), node("x")];
    const forward = assignIslands(
      nodes,
      [link("x", "a"), link("x", "b")],
      communities({ a: 5, b: 2 }),
    );
    const backward = assignIslands(
      [...nodes].reverse(),
      [link("x", "b"), link("x", "a")],
      communities({ a: 5, b: 2 }),
    );
    expect(forward.get("x")).toBe(2);
    expect(backward.get("x")).toBe(2);
  });

  it("resolves a chain of unclustered atoms across sweeps", () => {
    const islandOf = assignIslands(
      [node("a"), node("x"), node("y")],
      [link("a", "x"), link("x", "y")],
      communities({ a: 3 }),
    );
    expect(islandOf.get("x")).toBe(3);
    expect(islandOf.get("y")).toBe(3);
  });

  it("leaves an atom with no community and no clustered neighbour loose", () => {
    const islandOf = assignIslands(
      [node("a"), node("lonely")],
      [],
      communities({ a: 0 }),
    );
    expect(islandOf.has("lonely")).toBe(false);
  });

  it("ignores the -1 'no community' sentinel", () => {
    const islandOf = assignIslands([node("a")], [], communities({ a: -1 }));
    expect(islandOf.has("a")).toBe(false);
  });

  it("with no brain map at all, draws each connected group as an island", () => {
    const islandOf = assignIslands(
      ["a", "b", "c", "d", "e", "solo"].map((id) => node(id)),
      [link("a", "b"), link("b", "c"), link("d", "e")],
      () => undefined,
    );
    // Largest group first, so the triple is island 0 and the pair island 1.
    expect(["a", "b", "c"].map((id) => islandOf.get(id))).toEqual([0, 0, 0]);
    expect(["d", "e"].map((id) => islandOf.get(id))).toEqual([1, 1]);
    // An atom linked to nothing is still dust, not a one-dot island.
    expect(islandOf.has("solo")).toBe(false);
  });
});

describe("countBridges", () => {
  it("counts every link between two islands once per pair", () => {
    const islandOf = new Map([
      ["a1", 0],
      ["a2", 0],
      ["b1", 1],
    ]);
    const bridges = countBridges(
      [link("a1", "b1"), link("b1", "a2"), link("a1", "a2")],
      islandOf,
    );
    expect(bridges).toEqual([{ a: 0, b: 1, links: 2 }]);
  });

  it("keeps a pair when EITHER island ranks it in its top few", () => {
    // Island 0 links strongly to 1 and 2, weakly to 3; island 3 has only 0.
    const islandOf = new Map<string, number>();
    const links: IslandLinkInput[] = [];
    const add = (from: number, to: number, count: number): void => {
      for (let i = 0; i < count; i++) {
        const a = `i${from}-${to}-${i}`;
        const b = `i${to}-${from}-${i}`;
        islandOf.set(a, from);
        islandOf.set(b, to);
        links.push(link(a, b));
      }
    };
    add(0, 1, 5);
    add(0, 2, 4);
    add(0, 3, 1);
    const bridges = countBridges(links, islandOf, 2);
    const pairs = bridges.map((bridge) => `${bridge.a}|${bridge.b}`).sort();
    // 0's top two are 1 and 2; 0|3 survives because it is island 3's best.
    expect(pairs).toEqual(["0|1", "0|2", "0|3"]);
  });
});

describe("layoutIslands", () => {
  // Three clusters of eight, a ring inside each, one link between clusters.
  const nodes = Array.from({ length: 24 }, (_, i) => node(`n${i}`));
  const links: IslandLinkInput[] = [];
  const community: Record<string, number> = {};
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < 8; i++) {
      community[`n${c * 8 + i}`] = c;
      links.push(link(`n${c * 8 + i}`, `n${c * 8 + ((i + 1) % 8)}`));
    }
  }
  links.push(link("n0", "n8"), link("n9", "n16"));
  const run = () =>
    layoutIslands({ nodes, links, communityOf: communities(community) });

  it("is deterministic: the same graph lands in the same place", () => {
    const first = run();
    const second = run();
    expect([...first.positions.entries()]).toEqual([
      ...second.positions.entries(),
    ]);
  });

  it("places every clustered node and keeps islands apart", () => {
    const layout = run();
    expect(layout.positions.size).toBe(24);
    expect(layout.loose).toEqual([]);
    expect(layout.islands).toHaveLength(3);
    for (let i = 0; i < layout.islands.length; i++) {
      for (let j = i + 1; j < layout.islands.length; j++) {
        const a = layout.islands[i];
        const b = layout.islands[j];
        const gap = Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius;
        expect(gap).toBeGreaterThan(0);
      }
    }
  });

  it("keeps each node inside its own island's disc", () => {
    const layout = run();
    for (const island of layout.islands) {
      for (const id of island.nodeIds) {
        const p = layout.positions.get(id);
        expect(p).toBeDefined();
        if (!p) continue;
        expect(Math.hypot(p.x - island.x, p.y - island.y)).toBeLessThanOrEqual(
          island.radius + 1e-6,
        );
      }
    }
  });

  it("draws one bridge per related pair", () => {
    const pairs = run()
      .bridges.map((bridge) => `${bridge.a}|${bridge.b}`)
      .sort();
    expect(pairs).toEqual(["0|1", "1|2"]);
  });
});

describe("bridgePoint", () => {
  const from = { x: 0, y: 0, radius: 10 };
  const to = { x: 100, y: 0, radius: 20 };

  it("starts and ends where the drawn curve does", () => {
    const { start, end } = bridgeCurve(from, to, 0.14);
    expect(bridgePoint(from, to, 0, 0.14)).toEqual(start);
    const last = bridgePoint(from, to, 1, 0.14);
    expect(last.x).toBeCloseTo(end.x, 9);
    expect(last.y).toBeCloseTo(end.y, 9);
  });

  it("runs rim to rim, not centre to centre", () => {
    const { start, end } = bridgeCurve(from, to, 0);
    expect(start.x).toBeGreaterThan(from.radius);
    expect(end.x).toBeLessThan(to.x - to.radius);
  });
});
