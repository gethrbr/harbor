/**
 * The `/graph` layout as an archipelago: one island per brain-map cluster,
 * placed beside the islands it shares the most links with.
 *
 * Each island is settled on its own from its internal links only; the islands
 * are then placed as discs, sprung together by the links between them and
 * hard-collided. Those links are summarised by `bridges` as one count per pair
 * of islands, drawn as a single arc.
 *
 * Pure (no React, no canvas) and deterministic, so a rebuild when the brain map
 * lands does not make an island jump.
 */
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";

export interface IslandNodeInput {
  id: string;
  /** Drawn radius in world units, so the layout leaves room for the dot. */
  radius: number;
}

export interface IslandLinkInput {
  source: string;
  target: string;
}

export interface Island {
  /**
   * The brain map's community id this island draws; with no brain map, its
   * connected group's index (see `assignIslands`).
   */
  community: number;
  /** Node ids, most-connected (within the island) first. */
  nodeIds: string[];
  /** Centre, in world units. */
  x: number;
  y: number;
  /** From the centre to the outer edge of the farthest dot. */
  radius: number;
}

/** Every link between two islands, counted once per pair. */
export interface Bridge {
  /** Community ids, `a < b`. */
  a: number;
  b: number;
  links: number;
}

export interface IslandLayout {
  /** Largest first. */
  islands: Island[];
  /** Node id → the community of the island it was placed on. */
  islandOf: Map<string, number>;
  /** World position of every node that is on an island. */
  positions: Map<string, { x: number; y: number }>;
  /** Nodes with no island at all: no community, and no neighbour with one. */
  loose: string[];
  /** Strongest first, already thinned to the ones worth drawing. */
  bridges: Bridge[];
}

/**
 * Clear water between two island rims, in world units.
 *
 * It is also where an island's NAME sits, above its rim, so it has to hold
 * a line of text at the zoom a large graph opens at (~0.5) without the label
 * landing on the island above.
 */
export const ISLAND_GAP = 64;

/**
 * Bridges each island keeps, strongest first.
 *
 * Three, because the point of a bridge is "this topic leans on THAT one".
 * 23 islands can have 253 pairs; drawing every pair with a link between it is
 * the hairball again, just thicker.
 */
const BRIDGES_PER_ISLAND = 3;

type Rand = () => number;

function mulberry32(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Which island each node goes on.
 *
 * A node with no community (merged document nodes and synthesised PR nodes
 * carry none) takes the island most of its neighbours are on, in up to three
 * sweeps so a chain of them resolves. Each sweep reads a snapshot, so the
 * answer does not depend on array order.
 *
 * With no communities at all (a null brain map), each connected group of two
 * or more atoms becomes an island, numbered largest first.
 */
export function assignIslands(
  nodes: readonly IslandNodeInput[],
  links: readonly IslandLinkInput[],
  communityOf: (id: string) => number | undefined,
): Map<string, number> {
  const islandOf = new Map<string, number>();
  for (const node of nodes) {
    const community = communityOf(node.id);
    if (community != null && community >= 0) islandOf.set(node.id, community);
  }
  const hadCommunities = islandOf.size > 0;

  const neighbours = new Map<string, string[]>();
  const add = (a: string, b: string): void => {
    const list = neighbours.get(a);
    if (list) list.push(b);
    else neighbours.set(a, [b]);
  };
  for (const link of links) {
    add(link.source, link.target);
    add(link.target, link.source);
  }

  for (let sweep = 0; sweep < 3; sweep++) {
    const adopted = new Map<string, number>();
    for (const node of nodes) {
      if (islandOf.has(node.id)) continue;
      const votes = new Map<number, number>();
      for (const other of neighbours.get(node.id) ?? []) {
        const community = islandOf.get(other);
        if (community != null)
          votes.set(community, (votes.get(community) ?? 0) + 1);
      }
      let best: number | null = null;
      let bestVotes = 0;
      for (const [community, count] of votes) {
        if (
          count > bestVotes ||
          (count === bestVotes && best != null && community < best)
        ) {
          best = community;
          bestVotes = count;
        }
      }
      if (best != null) adopted.set(node.id, best);
    }
    if (adopted.size === 0) break;
    for (const [id, community] of adopted) islandOf.set(id, community);
  }

  if (!hadCommunities) {
    componentsInto(islandOf, nodes, neighbours);
  }

  return islandOf;
}

/** Each connected group of 2+ nodes as an island, numbered largest first. */
function componentsInto(
  islandOf: Map<string, number>,
  nodes: readonly IslandNodeInput[],
  neighbours: ReadonlyMap<string, readonly string[]>,
): void {
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    const group = [node.id];
    for (let i = 0; i < group.length; i++) {
      for (const other of neighbours.get(group[i]) ?? []) {
        if (seen.has(other)) continue;
        seen.add(other);
        group.push(other);
      }
    }
    if (group.length >= 2) groups.push(group);
  }
  groups
    .sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1))
    .forEach((group, index) => {
      for (const id of group) islandOf.set(id, index);
    });
}

/**
 * Every inter-island link counted per pair, then thinned to each island's
 * strongest few.
 *
 * A pair is kept if EITHER island ranks it in its top few, so a small island
 * hanging off a big one keeps its one bridge even when that bridge is minor
 * for the big one.
 */
export function countBridges(
  links: readonly IslandLinkInput[],
  islandOf: ReadonlyMap<string, number>,
  perIsland = BRIDGES_PER_ISLAND,
): Bridge[] {
  const counts = new Map<string, Bridge>();
  for (const link of links) {
    const ia = islandOf.get(link.source);
    const ib = islandOf.get(link.target);
    if (ia == null || ib == null || ia === ib) continue;
    const a = Math.min(ia, ib);
    const b = Math.max(ia, ib);
    const key = `${a}|${b}`;
    const bridge = counts.get(key);
    if (bridge) bridge.links += 1;
    else counts.set(key, { a, b, links: 1 });
  }

  const all = [...counts.values()].sort(
    (x, y) => y.links - x.links || x.a - y.a || x.b - y.b,
  );
  const byIsland = new Map<number, Bridge[]>();
  for (const bridge of all) {
    for (const end of [bridge.a, bridge.b]) {
      const list = byIsland.get(end);
      if (list) list.push(bridge);
      else byIsland.set(end, [bridge]);
    }
  }
  const kept = new Set<Bridge>();
  for (const list of byIsland.values()) {
    for (const bridge of list.slice(0, perIsland)) kept.add(bridge);
  }
  return all.filter((bridge) => kept.has(bridge));
}

interface LocalNode extends SimulationNodeDatum {
  id: string;
  radius: number;
  degree: number;
}

/**
 * One island, settled on its own around (0, 0).
 *
 * Only the island's INTERNAL links pull. The hubs end up in the middle
 * because they hold the most of those links, which is the read wanted: an
 * island is its core topic with the detail around it.
 */
function settleIsland(
  memberIds: readonly string[],
  radiusOf: ReadonlyMap<string, number>,
  intraLinks: readonly IslandLinkInput[],
  seed: number,
): { offsets: Map<string, { x: number; y: number }>; radius: number } {
  const degree = new Map<string, number>();
  for (const link of intraLinks) {
    degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
    degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
  }

  const random = mulberry32(seed);
  const spread = Math.sqrt(memberIds.length) * 9;
  const nodes: LocalNode[] = memberIds.map((id) => ({
    id,
    radius: radiusOf.get(id) ?? 2,
    degree: degree.get(id) ?? 0,
    x: (random() - 0.5) * spread,
    y: (random() - 0.5) * spread,
  }));

  if (nodes.length === 1) {
    return {
      offsets: new Map([[nodes[0].id, { x: 0, y: 0 }]]),
      radius: nodes[0].radius,
    };
  }

  const linkData: SimulationLinkDatum<LocalNode>[] = intraLinks.map((l) => ({
    source: l.source,
    target: l.target,
  }));
  const simulation = forceSimulation<LocalNode>(nodes)
    .force(
      "link",
      forceLink<LocalNode, SimulationLinkDatum<LocalNode>>(linkData)
        .id((d) => d.id)
        .distance((l) => {
          const s = l.source as LocalNode;
          const t = l.target as LocalNode;
          return 16 + s.radius + t.radius;
        })
        // Divided by the lesser degree, d3's own convention: a leaf is held
        // firmly by its one link, an edge between two hubs is one of dozens.
        .strength((l) => {
          const s = l.source as LocalNode;
          const t = l.target as LocalNode;
          return 0.5 / (1 + Math.min(s.degree, t.degree) * 0.3);
        }),
    )
    .force(
      "charge",
      forceManyBody<LocalNode>()
        .strength((d) => -(26 + d.radius * d.radius * 1.4))
        .distanceMax(260),
    )
    .force("x", forceX<LocalNode>(0).strength(0.07))
    .force("y", forceY<LocalNode>(0).strength(0.07))
    .force(
      "collide",
      forceCollide<LocalNode>()
        .radius((d) => d.radius + 3)
        .strength(1)
        .iterations(2),
    )
    .stop();
  for (let i = 0; i < 320; i++) simulation.tick();

  // Recentre on the centroid, so the island's footprint is a disc around its
  // own middle rather than around wherever the seed happened to put it.
  let cx = 0;
  let cy = 0;
  for (const node of nodes) {
    cx += node.x ?? 0;
    cy += node.y ?? 0;
  }
  cx /= nodes.length;
  cy /= nodes.length;

  const offsets = new Map<string, { x: number; y: number }>();
  let radius = 0;
  for (const node of nodes) {
    const x = (node.x ?? 0) - cx;
    const y = (node.y ?? 0) - cy;
    offsets.set(node.id, { x, y });
    radius = Math.max(radius, Math.hypot(x, y) + node.radius);
  }
  return { offsets, radius };
}

interface MetaNode extends SimulationNodeDatum {
  id: number;
  radius: number;
}

/**
 * Where each island goes: related islands close, no two touching, and the
 * whole archipelago shaped like the landscape canvas it has to live in.
 */
function placeIslands(
  islands: readonly { community: number; radius: number }[],
  bridges: readonly Bridge[],
  aspect: number,
): Map<number, { x: number; y: number }> {
  const random = mulberry32(0x15_1a_4d);
  const totalArea = islands.reduce(
    (sum, island) => sum + (island.radius + ISLAND_GAP) ** 2,
    0,
  );
  const box = Math.sqrt(totalArea) * 1.4;
  const nodes: MetaNode[] = islands.map((island) => ({
    id: island.community,
    radius: island.radius,
    x: (random() - 0.5) * box * Math.sqrt(aspect),
    y: (random() - 0.5) * (box / Math.sqrt(aspect)),
  }));
  const strongest = bridges.reduce((max, b) => Math.max(max, b.links), 1);
  const linkData: (SimulationLinkDatum<MetaNode> & { links: number })[] =
    bridges.map((b) => ({ source: b.a, target: b.b, links: b.links }));

  const simulation = forceSimulation<MetaNode>(nodes)
    .force(
      "link",
      forceLink<MetaNode, SimulationLinkDatum<MetaNode> & { links: number }>(
        linkData,
      )
        .id((d) => d.id)
        .distance((l) => {
          const s = l.source as MetaNode;
          const t = l.target as MetaNode;
          return s.radius + t.radius + ISLAND_GAP;
        })
        .strength((l) => 0.04 + 0.22 * Math.sqrt(l.links / strongest)),
    )
    .force(
      "charge",
      forceManyBody<MetaNode>().strength((d) => -(120 + d.radius * 3)),
    )
    // Y pulls harder than X so the archipelago settles wide, the shape of
    // the canvas, rather than into a round heap with empty corners.
    .force("x", forceX<MetaNode>(0).strength(0.035 / aspect))
    .force("y", forceY<MetaNode>(0).strength(0.035 * aspect))
    .force(
      "collide",
      forceCollide<MetaNode>()
        .radius((d) => d.radius + ISLAND_GAP / 2)
        .strength(1)
        .iterations(4),
    )
    .stop();
  for (let i = 0; i < 700; i++) simulation.tick();

  // Centre the archipelago's bounding box on the origin.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, (node.x ?? 0) - node.radius);
    maxX = Math.max(maxX, (node.x ?? 0) + node.radius);
    minY = Math.min(minY, (node.y ?? 0) - node.radius);
    maxY = Math.max(maxY, (node.y ?? 0) + node.radius);
  }
  const ox = (minX + maxX) / 2;
  const oy = (minY + maxY) / 2;
  return new Map(
    nodes.map((node) => [
      node.id,
      { x: (node.x ?? 0) - ox, y: (node.y ?? 0) - oy },
    ]),
  );
}

/**
 * The whole archipelago.
 *
 * @param aspect width ÷ height the layout should aim for (the canvas's own).
 */
export function layoutIslands(options: {
  nodes: readonly IslandNodeInput[];
  links: readonly IslandLinkInput[];
  communityOf: (id: string) => number | undefined;
  aspect?: number;
}): IslandLayout {
  const { nodes, links, communityOf } = options;
  const aspect = Math.min(2.2, Math.max(1, options.aspect ?? 1.6));

  const islandOf = assignIslands(nodes, links, communityOf);
  const radiusOf = new Map(nodes.map((n) => [n.id, n.radius]));

  const nodesOf = new Map<number, string[]>();
  const loose: string[] = [];
  for (const node of nodes) {
    const community = islandOf.get(node.id);
    if (community == null) {
      loose.push(node.id);
      continue;
    }
    const list = nodesOf.get(community);
    if (list) list.push(node.id);
    else nodesOf.set(community, [node.id]);
  }

  const intraOf = new Map<number, IslandLinkInput[]>();
  const intraDegree = new Map<string, number>();
  for (const link of links) {
    const a = islandOf.get(link.source);
    if (a == null || a !== islandOf.get(link.target)) continue;
    const list = intraOf.get(a);
    if (list) list.push(link);
    else intraOf.set(a, [link]);
    intraDegree.set(link.source, (intraDegree.get(link.source) ?? 0) + 1);
    intraDegree.set(link.target, (intraDegree.get(link.target) ?? 0) + 1);
  }

  const settled = [...nodesOf.entries()]
    .map(([community, nodeIds]) => {
      const ordered = [...nodeIds].sort(
        (x, y) =>
          (intraDegree.get(y) ?? 0) - (intraDegree.get(x) ?? 0) ||
          x.localeCompare(y),
      );
      const { offsets, radius } = settleIsland(
        ordered,
        radiusOf,
        intraOf.get(community) ?? [],
        0x5eed + community * 7919,
      );
      return { community, nodeIds: ordered, offsets, radius };
    })
    .sort(
      (x, y) =>
        y.nodeIds.length - x.nodeIds.length || x.community - y.community,
    );

  const bridges = countBridges(links, islandOf);
  const centres = placeIslands(settled, bridges, aspect);

  const positions = new Map<string, { x: number; y: number }>();
  const islands: Island[] = settled.map((island) => {
    const centre = centres.get(island.community) ?? { x: 0, y: 0 };
    for (const [id, offset] of island.offsets) {
      positions.set(id, { x: centre.x + offset.x, y: centre.y + offset.y });
    }
    return {
      community: island.community,
      nodeIds: island.nodeIds,
      x: centre.x,
      y: centre.y,
      radius: island.radius,
    };
  });

  return { islands, islandOf, positions, loose, bridges };
}

/**
 * A point along the bridge arc from island `from` to island `to`, rim to rim.
 *
 * One function for the arc AND the light that travels along it, so the
 * moving dot can never leave the line it is supposed to run on.
 *
 * @param t 0 at `from`'s rim, 1 at `to`'s rim.
 * @param bow signed bow, as a share of the rim-to-rim length.
 */
export function bridgePoint(
  from: { x: number; y: number; radius: number },
  to: { x: number; y: number; radius: number },
  t: number,
  bow: number,
): { x: number; y: number } {
  const { start, control, end } = bridgeCurve(from, to, bow);
  const u = 1 - t;
  return {
    x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * control.y + t * t * end.y,
  };
}

/** The quadratic curve behind `bridgePoint`, for drawing it in one stroke. */
export function bridgeCurve(
  from: { x: number; y: number; radius: number },
  to: { x: number; y: number; radius: number },
  bow: number,
): {
  start: { x: number; y: number };
  control: { x: number; y: number };
  end: { x: number; y: number };
} {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.max(1, Math.hypot(dx, dy));
  const ux = dx / length;
  const uy = dy / length;
  // Start a hair outside each rim, so the arc meets the island rather than
  // running under its outermost dots.
  const start = {
    x: from.x + ux * (from.radius + 6),
    y: from.y + uy * (from.radius + 6),
  };
  const end = {
    x: to.x - ux * (to.radius + 6),
    y: to.y - uy * (to.radius + 6),
  };
  const span = Math.hypot(end.x - start.x, end.y - start.y);
  const control = {
    x: (start.x + end.x) / 2 - uy * span * bow,
    y: (start.y + end.y) / 2 + ux * span * bow,
  };
  return { start, control, end };
}
