/**
 * The measuring stick for the `/graph` canvas: every number that decides how
 * the field looks, extracted from the renderer and made pure.
 *
 * Nothing here is an absolute. Every scale is relative to this graph (its own
 * degree distribution, edge count and zoom), so one set of constants looks
 * deliberate at 20 nodes and at 2,000 without a magic breakpoint.
 *
 * Pure by construction (no canvas, no React, no d3 import) so the curves are
 * unit-testable; `graph-metrics.test.ts` pins the shape of each one.
 */

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// ─── Node sizing ────────────────────────────────────────────────────────────

/**
 * Radius of the least-connected dot, in world units. Small on purpose: the tail
 * is the field, and a field that reads as *texture* is what makes the handful
 * of hubs sitting on top of it read as structure.
 */
export const NODE_RADIUS_MIN = 2;

/**
 * The exponent of the radius curve.
 *
 * A linear percentile spreads nodes evenly across the radius range, so the
 * median node lands at half the maximum and half the graph is drawn large.
 * Bending the curve past 1 pushes the middle down toward the floor (at `1.6`
 * the median sits at `0.5 ** 1.6 ≈ 0.33` of the range) and reserves the top
 * for genuine hubs: a quiet mesh with a few heavy anchors.
 */
const RADIUS_CURVE_EXPONENT = 1.6;

/**
 * The largest dot this graph is allowed, given how many nodes are in it.
 *
 * Dot size has to fall as the graph grows, or the field packs solid. `14.5 −
 * log₂(n)` shrinks generously at first and then barely at all (250 nodes →
 * ~6.5 world units, about a 13px disc at 100%), which matches how the room per
 * node falls off. The clamp stops either end from running away. Keeping the
 * largest dots small is what lets a field read as points, not blobs. The floor
 * moves with it (see `NODE_RADIUS_MIN`) so the hierarchy is not flattened.
 */
export function nodeRadiusMax(nodeCount: number): number {
  const n = Math.max(1, nodeCount);
  return clamp(14.5 - Math.log2(n), 5, 11);
}

/**
 * How much of the zoom a dot is allowed to feel.
 *
 * A dot scaled straight through the camera grows linearly with zoom, which
 * turns the canvas into a bubble chart; a constant pixel size shrinks dots to
 * specks when zoomed out. So the scale the dot sees is clamped to 0.62 to 1.25,
 * and zooming in beyond that shows more space between nodes instead. Returns
 * the multiplier for a world radius. Hit-testing must use the same multiplier.
 */
export function radiusZoomDamping(scale: number): number {
  if (scale <= 0) return 1;
  return clamp(scale, 0.62, 1.25) / scale;
}

/** Maps a node's degree to its radius, using this graph's own distribution. */
export interface RadiusScale {
  /** World-space radius for a node of this degree. */
  radiusOf(degree: number): number;
  /** Where this degree sits in the distribution, 0 (tail) → 1 (top hub). */
  percentileOf(degree: number): number;
  /** The floor and ceiling actually in force for this graph. */
  min: number;
  max: number;
}

/**
 * Build the degree → radius scale for one graph.
 *
 * Ranked, not linear on the raw count. Degree distributions in a
 * knowledge graph are heavy-tailed - a handful of hub documents at 50+ edges
 * and a long tail at 1–3 - so scaling linearly on the count gives the tail no
 * separation at all, and scaling against the *maximum* hands the whole range to
 * one outlier. Ranking sidesteps both: the curve is spent where the nodes are.
 *
 * Ties share a mid-rank, so ten nodes all at degree 3 get one radius rather
 * than ten arbitrary ones in a row.
 */
export function createRadiusScale(degrees: readonly number[]): RadiusScale {
  const max = nodeRadiusMax(degrees.length);
  const min = NODE_RADIUS_MIN;
  const span = max - min;

  // A graph too small to have a distribution gets the middle of the range -
  // there is no hierarchy to show, and drawing the only node at maximum size
  // would imply one.
  if (degrees.length <= 1) {
    const mid = min + span * 0.5;
    return { radiusOf: () => mid, percentileOf: () => 0.5, min, max };
  }

  const sorted = [...degrees].sort((a, b) => a - b);
  const last = sorted.length - 1;

  // Precomputed per DISTINCT degree: the caller resolves radii inside an
  // animation frame, and a binary search per node per frame is a cost with no
  // upside when degrees are small integers with heavy repetition.
  const percentiles = new Map<number, number>();
  for (let i = 0; i < sorted.length; ) {
    const degree = sorted[i];
    let j = i;
    while (j < sorted.length && sorted[j] === degree) j++;
    // Mid-rank of the tied run, normalised to [0, 1].
    percentiles.set(degree, (i + j - 1) / 2 / last);
    i = j;
  }

  const percentileOf = (degree: number): number => {
    const hit = percentiles.get(degree);
    if (hit != null) return hit;
    // A degree outside the sample still has to land somewhere sensible.
    if (degree <= sorted[0]) return 0;
    if (degree >= sorted[last]) return 1;
    let lo = 0;
    let hi = last;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < degree) lo = mid + 1;
      else hi = mid;
    }
    return lo / last;
  };

  return {
    percentileOf,
    radiusOf: (degree: number) =>
      min + span * Math.pow(percentileOf(degree), RADIUS_CURVE_EXPONENT),
    min,
    max,
  };
}

// ─── Edge density ───────────────────────────────────────────────────────────

/** The edge count the theme's baked-in edge alpha was tuned against. */
const EDGE_ALPHA_REFERENCE = 500;

/**
 * A multiplier on the theme's edge colour, so the *composited* density of the
 * web stays roughly constant as the edge count moves.
 *
 * Ink on the canvas grows with the number of lines, so the alpha of each
 * line has to fall as its reciprocal square root for the wash to look the same.
 * Capped at 1 because a sparse graph must never draw its edges *stronger* than
 * the theme intends - the theme owns the ceiling; this only ever takes away.
 */
export function edgeDensityAlpha(edgeCount: number): number {
  if (edgeCount <= 0) return 1;
  return clamp(Math.sqrt(EDGE_ALPHA_REFERENCE / edgeCount), 0.28, 1);
}

/**
 * How many edges one screenful may carry. Ink is a property of the viewport,
 * not of the graph.
 *
 * The budget is absolute and viewport-sized, and the caller spends it on the
 * strongest edges actually on screen. Zoomed out, everything is on screen and
 * the budget binds hard, which keeps a hairball readable. Zoomed in, few edges
 * are on screen and it rarely binds, so the region draws in full. There is no
 * zoom term in it.
 */
export function edgeInkBudget(width: number, height: number): number {
  const megapixels = (width * height) / 1_000_000;
  return Math.round(clamp(420 + megapixels * 420, 420, 1400));
}

/**
 * Which way an edge bows, derived from its endpoints so it never changes.
 *
 * The curve is why the field reads as a web rather than a moiré: dozens of
 * straight chords between the same two dense regions alias into bands, and
 * bowing each one slightly, in a direction stable across frames, separates
 * them. A hash rather than an array index, because the link array is rebuilt
 * whenever the filters move.
 */
export function edgeCurveSign(sourceId: string, targetId: string): 1 | -1 {
  // Order-independent, so an edge keeps its bow regardless of which end d3
  // happens to hand back as `source`.
  const [a, b] =
    sourceId < targetId ? [sourceId, targetId] : [targetId, sourceId];
  let hash = 2166136261;
  const combined = `${a} ${b}`;
  for (let i = 0; i < combined.length; i++) {
    hash ^= combined.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash & 1) === 0 ? 1 : -1;
}

/** How far an edge bows off the straight line, in world units. */
export function edgeCurveOffset(length: number): number {
  // A link should look drawn, not nudged. Capped, because past this the arc
  // becomes an object in its own right rather than a connection.
  return Math.min(length * 0.14, 22);
}

// ─── Labels ─────────────────────────────────────────────────────────────────

/** Where a title is allowed to stop early, in priority order. */
const CLAUSE_BREAKS = [". ", ": ", "; ", " — ", " – ", " - "];
/** A clause shorter than this is a fragment, not a title - keep reading. */
const MIN_CLAUSE_LENGTH = 8;

function stripMarkdown(line: string): string {
  return line
    .replace(/^\s*#{1,6}\s*/, "") // headings
    .replace(/^\s*>\s*/, "") // block quotes
    .replace(/^\s*[-*+]\s+/, "") // bullets
    .replace(/^\s*\d+[.)]\s+/, "") // ordered list markers
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links keep their text
    .replace(/\*\*|__|`/g, "") // bold / code fences
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A node's body → something you can put under a dot.
 *
 * The canvas was labelling nodes with `truncateBody(atom.body, 40)`, which
 * is the raw first 40 characters of markdown: the demo field was covered in
 * `## Earn the abstraction A compon...` and `## Honesty rules Three buckets
 * o...`. A label is a name, and a name does not begin with two hashes or end
 * mid-word.
 *
 * Also used for the cluster names in the side panel, which arrive from the
 * brain map with exactly the same disease.
 */
export function atomTitle(raw: string | undefined, max = 26): string {
  if (!raw) return "";

  // The first line with anything in it once its markers are gone - a body that
  // opens with a bare `##` should title from the heading text, not from "".
  let text = "";
  for (const line of raw.split("\n")) {
    const stripped = stripMarkdown(line);
    if (stripped.length > 0) {
      text = stripped;
      break;
    }
  }
  if (!text) return "";

  // Stop at the first real clause boundary, so a title is a phrase rather than
  // a sentence with its tail cut off.
  for (const brk of CLAUSE_BREAKS) {
    const at = text.indexOf(brk);
    if (at >= MIN_CLAUSE_LENGTH) {
      text = text.slice(0, at);
      break;
    }
  }

  if (text.length <= max) return text;

  // Truncate on a word boundary when there is one late enough to be worth it; a
  // mid-word cut makes a label look like debris.
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const body = lastSpace >= max * 0.6 ? cut.slice(0, lastSpace) : cut.trimEnd();
  return `${body.replace(/[,;:.–—-]+$/, "")}…`;
}

/** A label's footprint on screen, in CSS pixels. */
export interface LabelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Screen-space occupancy for the label pass.
 *
 * Callers walk their nodes in importance order (degree descending) and offer
 * each label; the first to claim a patch of screen keeps it, and anything that
 * would collide is not drawn. The order is deterministic and the test is
 * geometric, so the same view always labels the same nodes.
 *
 * Bucketed by grid cell rather than tested against every reservation: this
 * runs per frame, and the naive version is quadratic in the number of labels.
 */
export interface LabelReserver {
  /** Claim this rect if it is free. Returns whether the label should draw. */
  tryReserve(box: LabelBox): boolean;
  /** How many labels have been placed so far. */
  readonly count: number;
}

export function createLabelReserver(cellSize = 64): LabelReserver {
  const cells = new Map<string, LabelBox[]>();
  let count = 0;

  const cellRange = (box: LabelBox) => ({
    x0: Math.floor(box.x / cellSize),
    x1: Math.floor((box.x + box.width) / cellSize),
    y0: Math.floor(box.y / cellSize),
    y1: Math.floor((box.y + box.height) / cellSize),
  });

  return {
    get count() {
      return count;
    },
    tryReserve(box: LabelBox): boolean {
      const { x0, x1, y0, y1 } = cellRange(box);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const bucket = cells.get(`${cx},${cy}`);
          if (!bucket) continue;
          for (const other of bucket) {
            if (
              box.x < other.x + other.width &&
              box.x + box.width > other.x &&
              box.y < other.y + other.height &&
              box.y + box.height > other.y
            )
              return false;
          }
        }
      }
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const key = `${cx},${cy}`;
          const bucket = cells.get(key);
          if (bucket) bucket.push(box);
          else cells.set(key, [box]);
        }
      }
      count++;
      return true;
    },
  };
}

/**
 * How many labels one screenful is allowed to carry.
 *
 * Collision alone is not enough. Two dozen non-overlapping labels is a
 * diagram; sixty non-overlapping labels is still a wall of text that happens
 * not to overlap. The budget grows a little with the viewport so a fullscreen
 * canvas is not held to a sidebar's ration, and hard-stops well short of the
 * density where nothing stands out.
 */
export function labelBudget(width: number, height: number): number {
  const megapixels = (width * height) / 1_000_000;
  return Math.round(clamp(14 + megapixels * 14, 14, 34));
}

// ─── The halo of unconnected atoms ──────────────────────────────────────────

/**
 * Where to put the atoms the physics has no opinion about.
 *
 * Repelling particles in a central trap freeze into concentric shells, so the
 * halo is placed, not simulated: one position per free component, dart-thrown
 * into the space the giant component left over, then held by a per-node anchor
 * spring. Deterministic, and it always returns `count` positions: the minimum
 * gap relaxes to zero as the tries run out rather than returning short.
 */
export function scatterHalo(options: {
  /** How many free components need a home. */
  count: number;
  /** Settled positions of the giant component - the paper already spoken for. */
  occupied: readonly { x: number; y: number }[];
  /**
   * Target spacing between two halo components, in world units.
   *
   * Matched to the giant component's own node spacing (~45 units at the link
   * distances this graph uses), so one density runs across both halves and the
   * tail reads as the field the clusters sit in.
   */
  pitch?: number;
}): { x: number; y: number }[] {
  const { count, occupied, pitch = 46 } = options;
  if (count <= 0) return [];

  /**
   * Frame the halo on where the giant component's mass is: same centre, same
   * aspect, plus enough extra area for `count` atoms at `pitch` apart. Sizing
   * off area keeps the margin honest.
   *
   * Percentiles, not the bounding box: a giant component is a dense middle with
   * a few long tendrils, and framing on the extremes centres the halo on a
   * point with nothing at it. The 5th to 95th percentile cuts off the whiskers.
   */
  const spanOf = (values: number[]): { lo: number; hi: number } => {
    if (values.length === 0) return { lo: 0, hi: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const at = (q: number): number =>
      sorted[clamp(Math.round(q * (sorted.length - 1)), 0, sorted.length - 1)];
    return { lo: at(0.05), hi: at(0.95) };
  };
  const xSpan = spanOf(occupied.map((p) => p.x));
  const ySpan = spanOf(occupied.map((p) => p.y));
  const coreW = Math.max(pitch, xSpan.hi - xSpan.lo);
  const coreH = Math.max(pitch, ySpan.hi - ySpan.lo);
  const centerX = (xSpan.lo + xSpan.hi) / 2;
  const centerY = (ySpan.lo + ySpan.hi) / 2;
  const aspect = coreW / coreH;
  const area = coreW * coreH + count * pitch * pitch;
  const fieldW = Math.sqrt(area * aspect);
  const fieldH = Math.sqrt(area / aspect);

  /**
   * A hash grid over the giant, so "is this candidate on top of a cluster?" is
   * a set lookup rather than a scan of every settled node.
   *
   * The cell is sized to a dot's clearance, not to the pitch: a 3x3 block of
   * pitch-sized cells would fence off more room than there is between two
   * clusters and push the halo into a ring around the graph. At 14 units a
   * candidate in a free cell clears every settled node by one dot's width, and
   * the block reaches at most ~42 units, which fits the corridors between
   * clusters.
   */
  const CELL = 14;
  const cellKey = (x: number, y: number): string =>
    `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  const taken = new Set<string>();
  for (const p of occupied) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        taken.add(cellKey(p.x + dx * CELL, p.y + dy * CELL));
      }
    }
  }

  // mulberry32, seeded by construction: same graph in, same halo out.
  let state = 0x9e3779b9;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = Math.imul(state ^ (state >>> 15), 1 | state);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };

  const TRIES = 40;
  const placed: { x: number; y: number }[] = [];
  for (let i = 0; i < count; i++) {
    let best = { x: centerX, y: centerY };
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const x = centerX + (random() - 0.5) * fieldW;
      const y = centerY + (random() - 0.5) * fieldH;
      if (taken.has(cellKey(x, y))) continue;
      // The gap shrinks to nothing over the attempts: early tries hold out for
      // real blue noise, late ones take what they can get.
      const gap = pitch * 0.8 * (1 - attempt / TRIES);
      let clear = true;
      for (const p of placed) {
        if (Math.hypot(p.x - x, p.y - y) < gap) {
          clear = false;
          break;
        }
      }
      if (clear) {
        best = { x, y };
        break;
      }
    }
    taken.add(cellKey(best.x, best.y));
    placed.push(best);
  }
  return placed;
}
