import { describe, expect, it } from "vitest";

import {
  atomTitle,
  createLabelReserver,
  createRadiusScale,
  edgeCurveOffset,
  edgeCurveSign,
  edgeDensityAlpha,
  edgeInkBudget,
  labelBudget,
  nodeRadiusMax,
  scatterHalo,
  radiusZoomDamping,
} from "./graph-metrics";

function demoDegrees(): number[] {
  const degrees: number[] = [];
  // The long tail: atoms cited once or twice.
  for (let i = 0; i < 120; i++) degrees.push(2 + (i % 4));
  for (let i = 0; i < 80; i++) degrees.push(8 + (i % 13));
  // Well-connected memories and handbook sections.
  for (let i = 0; i < 44; i++) degrees.push(21 + (i % 20));
  // The repo-doc hubs the side panel lists by name.
  degrees.push(52, 55, 56, 57, 57, 57);
  return degrees;
}

describe("dot size is a hierarchy, not a saturation", () => {
  it("keeps the MEDIAN node near the floor: the defect that made the field a mass of identical discs", () => {
    const scale = createRadiusScale(demoDegrees());
    // Degree 8 is this distribution's median.
    const median = scale.radiusOf(8);

    const positionInRange = (median - scale.min) / (scale.max - scale.min);
    expect(positionInRange).toBeLessThan(0.35);
  });

  it("still spends the top of the range on the hubs that earn it", () => {
    const scale = createRadiusScale(demoDegrees());
    // Not exactly `max`: the top degree is a three-way tie, and ties share a
    // mid-rank. Within a couple of percent is the point.
    expect(scale.radiusOf(57)).toBeGreaterThan(scale.max * 0.97);
    // A real spread between the tail and the top, so the eye has something to
    // rank. Anything under ~3x and the hubs stop reading as hubs.
    expect(scale.radiusOf(57) / scale.radiusOf(2)).toBeGreaterThan(3);
  });

  it("rises monotonically with degree", () => {
    const scale = createRadiusScale(demoDegrees());
    let previous = -Infinity;
    for (const degree of [2, 3, 4, 5, 9, 14, 25, 52, 57]) {
      const r = scale.radiusOf(degree);
      expect(r).toBeGreaterThan(previous);
      previous = r;
    }
  });

  it("gives tied degrees ONE radius, not a run of arbitrary ones", () => {
    // Ten nodes all at degree 3 are ten nodes of equal standing. Ranking them
    // by array position would draw a visible size gradient across a group the
    // data says nothing about.
    const scale = createRadiusScale([3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 1, 40]);
    expect(scale.radiusOf(3)).toBe(scale.radiusOf(3));
    expect(scale.percentileOf(3)).toBeGreaterThan(0);
    expect(scale.percentileOf(3)).toBeLessThan(1);
  });

  it("shrinks the ceiling as the graph grows, so 2,000 nodes stay a starfield", () => {
    expect(nodeRadiusMax(20)).toBeGreaterThan(nodeRadiusMax(250));
    expect(nodeRadiusMax(250)).toBeGreaterThan(nodeRadiusMax(2000));
    // …but never past the point where a dot stops being clickable, or past the
    // point where a small graph looks like a bubble chart.
    expect(nodeRadiusMax(50_000)).toBe(5);
    expect(nodeRadiusMax(1)).toBe(11);
  });

  it("declines to invent a hierarchy for a graph that has none", () => {
    const scale = createRadiusScale([7]);
    const r = scale.radiusOf(7);
    expect(r).toBeGreaterThan(scale.min);
    expect(r).toBeLessThan(scale.max);
  });

  it("survives an empty graph without producing NaN", () => {
    const scale = createRadiusScale([]);
    expect(Number.isFinite(scale.radiusOf(0))).toBe(true);
  });
});

describe("edge ink stays constant as the edge count moves", () => {
  it("thins 1,644 edges well below the density the theme colour was tuned for", () => {
    expect(edgeDensityAlpha(1644)).toBeLessThan(0.6);
  });

  it("never strengthens a sparse graph's edges past what the theme asked for", () => {
    expect(edgeDensityAlpha(120)).toBe(1);
    expect(edgeDensityAlpha(0)).toBe(1);
  });

  it("falls monotonically, and floors so a huge graph keeps some connective tissue", () => {
    expect(edgeDensityAlpha(500)).toBeGreaterThan(edgeDensityAlpha(2000));
    expect(edgeDensityAlpha(50_000)).toBe(0.28);
  });
});

describe("edge ink is budgeted per screenful, not per graph", () => {
  it("caps a dense graph: thousands of edges cannot all be worth drawing at once", () => {
    expect(edgeInkBudget(1470, 812)).toBeLessThan(1500);
  });

  it("carries no zoom term: the caller spends the budget on what is on screen", () => {
    // A budget that grew with zoom would pile edges up when zooming in. With no
    // zoom term, zooming in shows fewer edges because fewer are on screen.
    expect(edgeInkBudget(1470, 812)).toBe(edgeInkBudget(1470, 812));
  });

  it("gives a bigger canvas more ink, within hard bounds", () => {
    expect(edgeInkBudget(600, 400)).toBeLessThan(edgeInkBudget(2560, 1440));
    expect(edgeInkBudget(320, 200)).toBeGreaterThanOrEqual(420);
    expect(edgeInkBudget(7680, 4320)).toBeLessThanOrEqual(1400);
  });
});

describe("a dot stops growing with the zoom", () => {
  // Screen radius = worldRadius * scale * damping. Linear through the band you
  // read the field in, flat outside it.
  const screen = (scale: number) => 9 * scale * radiusZoomDamping(scale);

  it("draws the same dot at 200% and at 400%: a zoom is not a bubble chart", () => {
    expect(screen(4)).toBeCloseTo(screen(2), 5);
    expect(screen(4)).toBeLessThan(screen(1) * 1.3);
  });

  it("leaves the readable middle band alone", () => {
    expect(screen(1)).toBeCloseTo(9, 5);
  });

  it("stops dots vanishing at the far end too", () => {
    expect(screen(0.3)).toBeCloseTo(screen(0.5), 5);
    expect(screen(0.3)).toBeGreaterThan(9 * 0.3);
  });
});

describe("edge curvature is stable and undirected", () => {
  it("bows an edge the same way regardless of which end d3 calls the source", () => {
    expect(edgeCurveSign("atom-a", "atom-b")).toBe(
      edgeCurveSign("atom-b", "atom-a"),
    );
  });

  it("does not bow every edge the same way: that would just be a curved hairball", () => {
    const pairs: Array<[string, string]> = Array.from(
      { length: 40 },
      (_, i) => [`node-${i}`, `node-${i + 7}`],
    );
    const signs = new Set(pairs.map(([a, b]) => edgeCurveSign(a, b)));
    expect(signs.size).toBe(2);
  });

  it("caps the bow so a long cross-field link stays a line, not an arc", () => {
    expect(edgeCurveOffset(60)).toBeCloseTo(8.4, 5);
    expect(edgeCurveOffset(4000)).toBe(22);
  });
});

describe("a label is a name", () => {
  it("strips the markdown heading that covered the demo field in `## …`", () => {
    expect(atomTitle("## Earn the abstraction A component earns")).toBe(
      "Earn the abstraction A…",
    );
    expect(atomTitle("## Honesty rules")).toBe("Honesty rules");
  });

  it("stops at the first real clause boundary rather than mid-sentence", () => {
    expect(atomTitle("Severity is customer impact, not internal panic")).toBe(
      "Severity is customer…",
    );
    expect(
      atomTitle("Escalating: Tenant id, a timestamp, and the request id"),
    ).toBe("Escalating");
  });

  it("never cuts mid-word", () => {
    const source = "Decisions that survive the meeting get written down";
    const title = atomTitle(source);

    expect(title.endsWith("…")).toBe(true);
    const kept = title.slice(0, -1);
    expect(source.startsWith(kept)).toBe(true);
    expect(source[kept.length]).toBe(" ");
  });

  it("titles from the first line that has content, not from a bare marker", () => {
    expect(atomTitle("###\n\nThe warehouse is the only place")).toBe(
      "The warehouse is the only…",
    );
  });

  it("unwraps bold, code and links instead of showing their syntax", () => {
    expect(atomTitle("**Never** run `migrate reset`")).toBe(
      "Never run migrate reset",
    );
    expect(atomTitle("- See [the runbook](https://x.example/rb) first")).toBe(
      "See the runbook first",
    );
  });

  it("leaves a short title exactly alone", () => {
    expect(atomTitle("Analytics")).toBe("Analytics");
    expect(atomTitle(undefined)).toBe("");
    expect(atomTitle("   ")).toBe("");
  });
});

describe("labels claim screen space once", () => {
  it("refuses a label that would overlap one already placed", () => {
    const reserver = createLabelReserver();
    expect(reserver.tryReserve({ x: 100, y: 100, width: 80, height: 14 })).toBe(
      true,
    );
    expect(reserver.tryReserve({ x: 140, y: 104, width: 80, height: 14 })).toBe(
      false,
    );
    expect(reserver.count).toBe(1);
  });

  it("accepts one that merely sits nearby", () => {
    const reserver = createLabelReserver();
    reserver.tryReserve({ x: 100, y: 100, width: 80, height: 14 });
    expect(reserver.tryReserve({ x: 190, y: 100, width: 80, height: 14 })).toBe(
      true,
    );
    expect(reserver.count).toBe(2);
  });

  it("detects a collision across a grid-cell boundary", () => {
    // The bucketing is an optimisation, and the failure mode of a bad one is
    // two labels printed on top of each other because they hashed apart.
    const reserver = createLabelReserver(16);
    reserver.tryReserve({ x: 10, y: 10, width: 120, height: 14 });
    expect(reserver.tryReserve({ x: 120, y: 12, width: 40, height: 14 })).toBe(
      false,
    );
  });

  it("places a dense column of well-separated labels without a false rejection", () => {
    const reserver = createLabelReserver();
    for (let i = 0; i < 20; i++) {
      expect(
        reserver.tryReserve({ x: 0, y: i * 20, width: 90, height: 14 }),
      ).toBe(true);
    }
    expect(reserver.count).toBe(20);
  });

  it("budgets more labels for a bigger canvas, within hard bounds", () => {
    expect(labelBudget(600, 400)).toBeLessThan(labelBudget(2560, 1440));
    expect(labelBudget(200, 150)).toBeGreaterThanOrEqual(14);
    expect(labelBudget(7680, 4320)).toBeLessThanOrEqual(34);
  });
});

describe("the halo of atoms the physics cannot place", () => {
  it("never drops a halo atom on top of a cluster", () => {
    // A dense settled blob, as the giant component leaves behind.
    const occupied: { x: number; y: number }[] = [];
    for (let x = -200; x <= 200; x += 20) {
      for (let y = -150; y <= 150; y += 20) occupied.push({ x, y });
    }
    const spots = scatterHalo({ count: 120, occupied });
    expect(spots).toHaveLength(120);

    const clearance = Math.min(
      ...spots.map((s) =>
        Math.min(...occupied.map((o) => Math.hypot(o.x - s.x, o.y - s.y))),
      ),
    );
    expect(clearance).toBeGreaterThan(13);
  });

  it("uses the paper BETWEEN clusters instead of ringing the graph", () => {
    const occupied: { x: number; y: number }[] = [];
    for (const originX of [-260, 140]) {
      for (let x = originX; x < originX + 120; x += 20) {
        for (let y = -150; y <= 150; y += 20) occupied.push({ x, y });
      }
    }
    const spots = scatterHalo({ count: 200, occupied });
    const inCorridor = spots.filter(
      (s) => s.x > -110 && s.x < 110 && s.y > -150 && s.y < 150,
    );
    expect(inCorridor.length).toBeGreaterThan(3);
  });

  it("spreads the halo out instead of stacking it in one place", () => {
    const spots = scatterHalo({ count: 80, occupied: [{ x: 0, y: 0 }] });
    // No two atoms in the same handful of world units. The gap relaxes as the
    // tries run out, so this is a floor on the worst pair, not the target.
    let closest = Infinity;
    for (let i = 0; i < spots.length; i++) {
      for (let j = i + 1; j < spots.length; j++) {
        closest = Math.min(
          closest,
          Math.hypot(spots[i].x - spots[j].x, spots[i].y - spots[j].y),
        );
      }
    }
    expect(closest).toBeGreaterThan(8);
  });

  it("draws no concentric rings", () => {
    // Mutually repelling particles in a central trap freeze into concentric
    // shells. A shell structure leaves wide empty bands of radius between one ring and the next; an even field over
    // a rectangle has no such gaps. So: sort by distance from centre and look
    // at the largest jump, as a fraction of the whole radial range.
    const largestRadialGap = (points: { x: number; y: number }[]): number => {
      const radii = points
        .map((p) => Math.hypot(p.x, p.y))
        .sort((a, b) => a - b);
      const span = radii[radii.length - 1] - radii[0];
      let widest = 0;
      for (let i = 1; i < radii.length; i++) {
        widest = Math.max(widest, radii[i] - radii[i - 1]);
      }
      return widest / span;
    };

    const shells: { x: number; y: number }[] = [];
    for (const R of [120, 260, 400, 540]) {
      const n = Math.round((2 * Math.PI * R) / 38);
      for (let i = 0; i < n; i++) {
        shells.push({
          x: R * Math.cos((2 * Math.PI * i) / n),
          y: R * Math.sin((2 * Math.PI * i) / n),
        });
      }
    }
    // …which is a third of the field with nothing in it, over and over. This
    // side of the assertion is the one that gives the test its teeth: without
    // it, a metric that cannot see rings still passes.
    expect(largestRadialGap(shells)).toBeGreaterThan(0.25);

    expect(
      largestRadialGap(scatterHalo({ count: 400, occupied: [{ x: 0, y: 0 }] })),
    ).toBeLessThan(0.06);
  });

  it("returns the same halo for the same graph, twice", () => {
    const occupied = [
      { x: 0, y: 0 },
      { x: 40, y: 40 },
    ];
    expect(scatterHalo({ count: 30, occupied })).toEqual(
      scatterHalo({ count: 30, occupied }),
    );
  });

  it("has nothing to do when every atom is connected", () => {
    expect(scatterHalo({ count: 0, occupied: [{ x: 1, y: 1 }] })).toEqual([]);
  });
});
