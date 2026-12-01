import { describe, expect, it } from "vitest";

import {
  buildGhostConstellation,
  GHOST_CONSTELLATION,
  type GhostDot,
} from "./ghost-constellation";

const ASPECT = 1.62;
const dist = (ax: number, ay: number, bx: number, by: number): number =>
  Math.hypot((ax - bx) * ASPECT, ay - by);

describe("the field", () => {
  const { dots, edges } = GHOST_CONSTELLATION;

  it("is deterministic: the route and the canvas must draw the same one", () => {
    expect(buildGhostConstellation(42)).toEqual(buildGhostConstellation(42));
    expect(GHOST_CONSTELLATION).toEqual(buildGhostConstellation(339016200));
  });

  it("keeps every dot inside the pane, clear of the floating chrome", () => {
    for (const dot of dots) {
      expect(dot.x).toBeGreaterThanOrEqual(0.04);
      expect(dot.x).toBeLessThanOrEqual(0.96);
      expect(dot.y).toBeGreaterThanOrEqual(0.07);
      expect(dot.y).toBeLessThanOrEqual(0.93);
    }
  });

  it("covers the whole pane: the defect that killed dart-throwing", () => {
    // Rejection sampling with a relaxing minimum gap packed the clusters into
    // whichever corner the seed opened in and then gave up, leaving a third of
    // the field blank and one cluster half off the right edge. Coverage is the
    // entire job of a placeholder standing in for a full canvas, so it is
    // asserted rather than eyeballed.
    const COLS = 4;
    const ROWS = 3;
    const cells = new Array(COLS * ROWS).fill(0);
    for (const dot of dots) {
      const col = Math.min(COLS - 1, Math.floor(dot.x * COLS));
      const row = Math.min(ROWS - 1, Math.floor(dot.y * ROWS));
      cells[row * COLS + col]++;
    }
    expect(Math.min(...cells)).toBeGreaterThanOrEqual(4);
  });

  it("varies its density, so the clusters read as clusters", () => {
    const neighbours = dots.map(
      (dot) =>
        dots.filter(
          (other) =>
            other !== dot && dist(dot.x, dot.y, other.x, other.y) < 0.11,
        ).length,
    );
    expect(Math.max(...neighbours)).toBeGreaterThanOrEqual(6);
    expect(Math.min(...neighbours)).toBe(0);
  });

  it("draws NO rings: the same defect the real layout had to remove", () => {
    // `scatterHalo` exists because free particles in a central trap crystallise
    // into concentric shells (see `graph-metrics.ts`). A placeholder that
    // opened with rings would advertise the exact look that pass deleted.
    const largestRadialGap = (
      points: readonly { x: number; y: number }[],
    ): number => {
      const radii = points
        .map((p) => dist(0.5, 0.5, p.x, p.y))
        .sort((a, b) => a - b);
      const span = radii[radii.length - 1] - radii[0];
      let widest = 0;
      for (let i = 1; i < radii.length; i++) {
        widest = Math.max(widest, radii[i] - radii[i - 1]);
      }
      return widest / span;
    };

    // The falsifier: four evenly-populated shells, which is what the bug looked
    // like. Without this the assertion below would pass on anything.
    const shells: { x: number; y: number }[] = [];
    for (const radius of [0.1, 0.22, 0.34, 0.46]) {
      for (let i = 0; i < 30; i++) {
        const angle = (i / 30) * Math.PI * 2;
        shells.push({
          x: 0.5 + (Math.cos(angle) * radius) / ASPECT,
          y: 0.5 + Math.sin(angle) * radius,
        });
      }
    }
    expect(largestRadialGap(shells)).toBeGreaterThan(0.2);

    expect(largestRadialGap(dots)).toBeLessThan(0.06);
  });

  it("keeps every edge short: no lonely hairlines across the void", () => {
    // A flat reach let sparse dots wire themselves to whatever happened to be
    // within range, drawing long single strokes over empty parts of the field.
    // In a settled layout a long edge means two clusters genuinely touch; a
    // decorative one has no such excuse.
    const lengths = edges.map((e) => dist(e.x1, e.y1, e.x2, e.y2));
    expect(Math.max(...lengths)).toBeLessThanOrEqual(0.106);
  });

  it("leaves loose atoms unattached, the way the real halo is", () => {
    const attached = new Set<string>();
    for (const edge of edges) {
      attached.add(`${edge.x1},${edge.y1}`);
      attached.add(`${edge.x2},${edge.y2}`);
    }
    const orphans = dots.filter((d) => !attached.has(`${d.x},${d.y}`));
    expect(orphans.length).toBeGreaterThan(8);
    // ...but most of the field is wired, or it is not a graph.
    expect(orphans.length).toBeLessThan(dots.length / 2);
  });

  it("sizes dots by how crowded they are, like the real radius scale", () => {
    const crowding = (dot: GhostDot): number =>
      dots.filter((o) => o !== dot && dist(dot.x, dot.y, o.x, o.y) < 0.11)
        .length;
    const busiest = [...dots].sort((a, b) => crowding(b) - crowding(a))[0];
    const loneliest = [...dots].sort((a, b) => crowding(a) - crowding(b))[0];
    expect(busiest.size).toBeGreaterThan(loneliest.size);
  });

  it("staggers the sheen left to right, in one wave", () => {
    // `--skeleton-delay` is inherited by `.skeleton::after` (app.css), so a
    // delay that tracked anything but x would scatter the pass into N flickers.
    const leftmost = [...dots].sort((a, b) => a.x - b.x)[0];
    const rightmost = [...dots].sort((a, b) => b.x - a.x)[0];
    expect(leftmost.delay).toBeLessThan(rightmost.delay);
    expect(rightmost.delay).toBeLessThan(1);
  });
});
