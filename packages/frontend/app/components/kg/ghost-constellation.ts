/**
 * The shape `/graph` draws while it has nothing to draw: a field of dots wired
 * to their nearest neighbours, roughly as dense as a settled graph.
 *
 * It is deterministic and built once at module scope, so the route's skeleton
 * and `KgGraphView`'s placeholder show the same field and the hand-off is
 * invisible. Points are rejection-sampled against Gaussian bumps on a jittered
 * grid (not a circle, to avoid the concentric shells that `scatterHalo` in
 * `graph-metrics.ts` removes), sized by neighbour count, and wired to
 * whatever is nearest.
 */

/** Positions are normalised to the unit square and rendered as percentages. */
export interface GhostDot {
  /** 0–1 across the field. */
  x: number;
  /** 0–1 down the field. */
  y: number;
  /** Rendered diameter in px - dots must not stretch with the container. */
  size: number;
  /**
   * The `--skeleton-delay` this dot inherits, in seconds. Derived from `x`, so
   * the app's standard sheen crosses the field as one wave left to right
   * instead of a hundred independent twinkles.
   */
  delay: number;
}

/** Drawn in a `viewBox="0 0 100 100"` overlay, so these are percentages too. */
export interface GhostEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface GhostConstellation {
  dots: GhostDot[];
  edges: GhostEdge[];
}

/** The seeded PRNG the layout code already uses. */
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Every distance here is measured in HEIGHTS, not in normalised units.
 * The field is drawn into a pane roughly this much wider than it is tall, so a
 * clump that is round in normalised space comes out as a horizontal smear on
 * screen. Weighting x by this in every distance - and dividing x offsets by it
 * when placing - is what keeps the mesh evenly spaced in both axes.
 *
 * It matches the ~1.6 : 1 the real simulation settles into (`kg-graph-view.tsx`
 * tunes `stretch` for exactly that), so the ghost and the graph fill the pane
 * the same way.
 */
const ASPECT = 1.62;

/** Dots to place. Enough to read as a corpus; few enough to stay cheap. */
const DOT_COUNT = 150;

/** The cells the density bumps are spread across - one bump to a cell, at most. */
const GRID_COLS = 4;
const GRID_ROWS = 2;
/** Bumps to place. One cell of the grid stays empty, which is the void. */
const BUMP_COUNT = 7;
/** How far a bump may wander inside its cell, as a fraction of the cell. */
const JITTER = 0.8;
/** The bump's falloff, in heights. */
const BUMP_SIGMA = 0.132;
/** Density in the gaps, so the void still carries loose atoms. */
const FLOOR = 0.03;

/** Spacing between the loosest and the tightest parts of the mesh, in heights. */
const SPACING_SPARSE = 0.075;
const SPACING_DENSE = 0.017;

/** How far an edge may reach in the thick of the mesh, in heights. */
const EDGE_REACH = 0.105;
/** How much of the mesh gets a second edge. */
const SECOND_EDGE_CHANCE = 0.45;
/** Below this density a dot is halo: usually unattached, never long-wired. */
const HALO_DENSITY = 0.3;
/** How often a halo dot gets an edge at all. */
const HALO_EDGE_CHANCE = 0.22;

/** Keeps the field clear of the floating chrome in all four corners. */
const MARGIN_X = 0.045;
const MARGIN_Y = 0.075;

/** Seconds between the leading and trailing edge of the sheen's pass. */
const SWEEP_SPAN = 0.85;

/** On-screen distance between two normalised points, in field heights. */
function distance(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot((ax - bx) * ASPECT, ay - by);
}

function span(t: number, margin: number): number {
  return margin + t * (1 - 2 * margin);
}

/**
 * Builds the field: bumps, then dots against them, then edges between whatever
 * ended up adjacent.
 */
export function buildGhostConstellation(seed = 339016200): GhostConstellation {
  const random = mulberry32(seed);

  // The density bumps: one per grid cell, jittered. A cell per bump guarantees
  // the spread across the field; jittering inside the cell keeps it from
  // reading as a lattice.
  const cells: number[] = [];
  for (let i = 0; i < GRID_COLS * GRID_ROWS; i++) cells.push(i);
  // Fisher–Yates, so the cell left empty is not always the last one.
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [cells[i], cells[j]] = [cells[j], cells[i]];
  }
  const bumps = cells.slice(0, BUMP_COUNT).map((cell) => ({
    x: span(
      ((cell % GRID_COLS) + 0.5 + (random() - 0.5) * JITTER) / GRID_COLS,
      MARGIN_X + 0.05,
    ),
    y: span(
      (Math.floor(cell / GRID_COLS) + 0.5 + (random() - 0.5) * JITTER) /
        GRID_ROWS,
      MARGIN_Y + 0.06,
    ),
    /** Bumps differ in weight - real clusters are not the same size. */
    weight: 0.55 + random() * 0.45,
  }));

  /** 0–1: how crowded the mesh should be at this point. */
  const densityAt = (x: number, y: number): number => {
    let sum = 0;
    for (const bump of bumps) {
      const d = distance(bump.x, bump.y, x, y);
      sum += bump.weight * Math.exp(-(d * d) / (2 * BUMP_SIGMA * BUMP_SIGMA));
    }
    return Math.min(1, FLOOR + sum);
  };

  // ── The dots - blue noise whose spacing tightens where density is high ────
  const points: { x: number; y: number; density: number }[] = [];
  for (
    let attempt = 0;
    points.length < DOT_COUNT && attempt < 24_000;
    attempt++
  ) {
    const x = span(random(), MARGIN_X);
    const y = span(random(), MARGIN_Y);
    const density = densityAt(x, y);
    // Two gates. The first thins the void so the bumps actually read as
    // clusters; the second is the blue-noise spacing that stops any region
    // collapsing into a blot - a uniform minimum would flatten the clusters
    // back out, so the spacing itself follows the density.
    if (random() > density) continue;
    const spacing = SPACING_SPARSE - (SPACING_SPARSE - SPACING_DENSE) * density;
    if (points.some((p) => distance(p.x, p.y, x, y) < spacing)) continue;
    points.push({ x, y, density });
  }

  // ── Sizes - by how many neighbours a dot ended up with ────────────────────
  // The same shape as the real view's radius scale, which ranks nodes by
  // degree: a dot in the thick of the mesh is a hub, one out in the void is an
  // orphan, and nothing had to declare which was which up front.
  const dots: GhostDot[] = points.map((p) => {
    const neighbours = points.filter(
      (q) => q !== p && distance(p.x, p.y, q.x, q.y) < 0.11,
    ).length;
    return {
      x: Number(p.x.toFixed(4)),
      y: Number(p.y.toFixed(4)),
      size: Math.min(10, 3 + Math.round(neighbours * 0.85)),
      delay: Number((p.x * SWEEP_SPAN).toFixed(3)),
    };
  });

  // ── The edges - short, to whatever is nearest ─────────────────────────────
  // Nearest-neighbour and nothing else. Wiring people back to a designated
  // hub is what drew the bicycle wheels; a settled layout's edges are the
  // length of the gap between adjacent nodes, which is what makes the mesh read
  // as a mesh rather than as a set of asterisks.
  const edges: GhostEdge[] = [];
  const seen = new Set<string>();
  points.forEach((p, i) => {
    const halo = p.density < HALO_DENSITY;
    // Reach follows density, and the halo's dots mostly get no edge at all, as
    // in a settled layout, where a long edge means two clusters touch.
    const reach = EDGE_REACH * Math.min(1, 0.45 + p.density);
    const wanted = halo
      ? random() < HALO_EDGE_CHANCE
        ? 1
        : 0
      : random() < SECOND_EDGE_CHANCE
        ? 2
        : 1;
    if (wanted === 0) return;
    const nearby = points
      .map((q, j) => ({ j, d: distance(p.x, p.y, q.x, q.y) }))
      .filter((n) => n.j !== i && n.d < reach)
      .sort((a, b) => a.d - b.d);
    for (const { j } of nearby.slice(0, wanted)) {
      const key = i < j ? `${i}-${j}` : `${j}-${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        x1: dots[i].x,
        y1: dots[i].y,
        x2: dots[j].x,
        y2: dots[j].y,
      });
    }
  });

  return { dots, edges };
}

/** The one field every consumer draws. Built once; never re-randomised. */
export const GHOST_CONSTELLATION = buildGhostConstellation();
