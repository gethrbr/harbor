// Builds the drawn graph from the atoms, and lays it out as islands.
import { type RefObject, type Dispatch, type SetStateAction } from "react";

import {
  forceCollide,
  forceLink,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
} from "d3-force";

import { type KgAtom } from "@/lib/api/kg";

import { type Bridge, layoutIslands } from "./graph-islands";
import { scatterHalo, atomTitle, createRadiusScale } from "./graph-metrics";
import {
  type GraphNode,
  type GraphLink,
  type DrawnIsland,
  type Archipelago,
  parseExternalEdgeTarget,
} from "./kg-graph-model";
import { type NodeType, NODE_STYLES, getNodeFill } from "./kg-graph-theme";

export interface IslandLayoutScene {
  readonly nodes: GraphNode[];
  readonly measured: boolean;
  readonly nodesRef: RefObject<GraphNode[]>;
  readonly linksRef: RefObject<GraphLink[]>;
  readonly links: GraphLink[];
  readonly labelOrderRef: RefObject<GraphNode[]>;
  readonly dimensionsRef: RefObject<{ width: number; height: number }>;
  readonly communityOf: (atomId: string) => number | undefined;
  readonly clusterLabelById: Map<number, string>;
  readonly communityRank: Map<number, number>;
  readonly islandsRef: RefObject<DrawnIsland[]>;
  readonly islandByCommunityRef: RefObject<Map<number, DrawnIsland>>;
  readonly islandOfRef: RefObject<Map<string, number>>;
  readonly bridgesRef: RefObject<Bridge[]>;
  readonly setArchipelago: Dispatch<SetStateAction<Archipelago>>;
  readonly setSelectedIsland: Dispatch<SetStateAction<number | null>>;
  readonly assembleStartRef: RefObject<number>;
  readonly requestDraw: () => void;
  readonly fitToView: (animate?: boolean) => void;
  readonly simulationRef: RefObject<Simulation<GraphNode, GraphLink> | null>;
}

export function layOutIslands(scene: IslandLayoutScene) {
  const {
    nodes,
    measured,
    nodesRef,
    linksRef,
    links,
    labelOrderRef,
    dimensionsRef,
    communityOf,
    clusterLabelById,
    communityRank,
    islandsRef,
    islandByCommunityRef,
    islandOfRef,
    bridgesRef,
    setArchipelago,
    setSelectedIsland,
    assembleStartRef,
    requestDraw,
    fitToView,
    simulationRef,
  } = scene;
  if (nodes.length === 0 || !measured) return;

  nodesRef.current = nodes.map((n) => ({ ...n }));
  linksRef.current = links.map((l) => ({ ...l }));
  labelOrderRef.current = [...nodesRef.current].sort(
    (a, b) => b.degree - a.degree || a.id.localeCompare(b.id),
  );

  const { width: viewW, height: viewH } = dimensionsRef.current;
  // The whole width: no card is open at rest, and one that opens later is
  // a passing layer the islands should not be shaped around.
  const visibleW = Math.max(120, viewW);
  const layout = layoutIslands({
    nodes: nodesRef.current.map((n) => ({ id: n.id, radius: n.radius })),
    links: links.map((l) => ({
      source: String(l.source),
      target: String(l.target),
    })),
    communityOf,
    aspect: visibleW / Math.max(1, viewH),
  });

  for (const node of nodesRef.current) {
    const home = layout.positions.get(node.id);
    if (!home) continue;
    node.x = node.homeX = home.x;
    node.y = node.homeY = home.y;
  }
  // The few atoms linked to nothing at all are dust in the water around the
  // islands, placed rather than simulated - see `scatterHalo`.
  if (layout.loose.length > 0) {
    const byId = new Map(nodesRef.current.map((n) => [n.id, n]));
    const spots = scatterHalo({
      count: layout.loose.length,
      occupied: [...layout.positions.values()],
    });
    layout.loose.forEach((id, i) => {
      const node = byId.get(id);
      if (!node) return;
      node.x = node.homeX = spots[i].x;
      node.y = node.homeY = spots[i].y;
    });
  }

  const labelOf = new Map(nodesRef.current.map((n) => [n.id, n.label]));
  const islands: DrawnIsland[] = layout.islands.map((island, order) => {
    const named = clusterLabelById.get(island.community);
    return {
      ...island,
      // The brain map's own label where it has one, so the island and
      // its row in the panel say the same thing; past the eight it names,
      // the same rule it uses (the most-connected person's title).
      name: named
        ? atomTitle(named, 30)
        : (labelOf.get(island.nodeIds[0]) ?? ""),
      rank: communityRank.get(island.community),
      order,
    };
  });
  islandsRef.current = islands;
  islandByCommunityRef.current = new Map(
    islands.map((island) => [island.community, island]),
  );
  islandOfRef.current = layout.islandOf;
  bridgesRef.current = layout.bridges;
  setArchipelago({
    islands,
    islandOf: layout.islandOf,
    bridges: layout.bridges,
  });
  // A filter can sink the island whose card is open; close the card then.
  setSelectedIsland((open) =>
    open != null && islands.some((island) => island.community === open)
      ? open
      : null,
  );
  assembleStartRef.current = 0;

  const homeX = (d: GraphNode): number => d.homeX ?? 0;
  const homeY = (d: GraphNode): number => d.homeY ?? 0;
  const intraLinks = linksRef.current.filter((link) => {
    const island = layout.islandOf.get(String(link.source));
    return (
      island != null && island === layout.islandOf.get(String(link.target))
    );
  });
  const simulation = forceSimulation<GraphNode>(nodesRef.current)
    .force(
      "link",
      forceLink<GraphNode, GraphLink>(intraLinks)
        .id((d) => d.id)
        // At rest every link is exactly its settled length, so the springs
        // only do anything once a drag stretches one.
        .distance((d) => {
          const s = d.source as GraphNode;
          const t = d.target as GraphNode;
          return Math.hypot(homeX(s) - homeX(t), homeY(s) - homeY(t));
        })
        .strength(0.08),
    )
    .force("x", forceX<GraphNode>(homeX).strength(0.14))
    .force("y", forceY<GraphNode>(homeY).strength(0.14))
    .force(
      "collide",
      forceCollide<GraphNode>()
        .radius((d) => d.radius + 2.5)
        .strength(0.7),
    )
    // A drag runs d3's own timer; each step it takes moves dots, so each
    // asks for a frame, and the last one as it cools draws them home.
    .on("tick", requestDraw)
    .alpha(0)
    .stop();

  fitToView();

  simulationRef.current = simulation;
  // The refs above are a new picture that `render`'s deps cannot see.
  requestDraw();
  return () => {
    simulation.stop();
  };
  // `communityOf` is in here on purpose: the brain map arrives on its own
  // request, after the atoms, and the islands are its communities.
}

export interface GraphBuildScene {
  readonly atoms: KgAtom[];
}

export function buildGraph(scene: GraphBuildScene) {
  const { atoms } = scene;
  const atomMap = new Map(atoms.map((a) => [a.id, a]));
  const graphNodes: GraphNode[] = [];
  const graphLinks: GraphLink[] = [];
  const seenLinks = new Set<string>();
  const virtualNodes = new Map<string, GraphNode>();

  // ── Pass 1: nodes and the deduped link set ──────────────────────────────
  for (const atom of atoms) {
    const nodeType: NodeType =
      atom.type && atom.type in NODE_STYLES ? atom.type : "task";
    graphNodes.push({
      id: atom.id,
      atom,
      nodeType,
      label: atomTitle(atom.body),
      radius: 0,
      degree: 0,
      sizePct: 0,
      fill: getNodeFill(nodeType),
    });

    for (const edge of atom.edges) {
      const ext = parseExternalEdgeTarget(edge.targetId);
      if (ext) {
        if (!virtualNodes.has(edge.targetId)) {
          virtualNodes.set(edge.targetId, {
            id: edge.targetId,
            atom: null,
            nodeType: ext.type,
            label: ext.label,
            radius: 0,
            degree: 0,
            sizePct: 0,
            fill: getNodeFill(ext.type),
          });
        }
      } else if (!atomMap.has(edge.targetId)) {
        continue;
      }
      const key = [atom.id, edge.targetId].sort().join("-");
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      graphLinks.push({
        source: atom.id,
        target: edge.targetId,
        type: edge.type,
        weight: edge.weight,
      });
    }
  }

  graphNodes.push(...virtualNodes.values());

  // ── Pass 2: degree off the links that will actually be drawn ────────────
  // Undirected adjacency. `graphLinks` still holds string endpoints here -
  // d3 rewrites them to objects, but only on the `linksRef` copies.
  const adjacencyMap = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    const set = adjacencyMap.get(a);
    if (set) set.add(b);
    else adjacencyMap.set(a, new Set([b]));
  };
  for (const link of graphLinks) {
    connect(String(link.source), String(link.target));
    connect(String(link.target), String(link.source));
  }

  for (const node of graphNodes) {
    node.degree = adjacencyMap.get(node.id)?.size ?? 0;
  }

  const scale = createRadiusScale(graphNodes.map((n) => n.degree));
  for (const node of graphNodes) {
    node.sizePct = scale.percentileOf(node.degree);
    node.radius = scale.radiusOf(node.degree);
  }

  return {
    nodes: graphNodes,
    links: graphLinks,
    adjacency: adjacencyMap,
  };
}
