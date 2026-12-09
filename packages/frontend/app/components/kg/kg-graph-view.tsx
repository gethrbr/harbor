import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { type Simulation } from "d3-force";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  ArrowUpRight,
  ChartNoAxesColumn,
  Maximize2,
  Minimize2,
  Search,
  X,
} from "lucide-react";

import {
  INSPECTOR_PANEL_CLASS,
  SIDE_PANEL_WIDTH,
} from "@/components/kg/graph-chrome";
import { GhostGraph } from "@/components/kg/graph-skeleton";
import {
  ZoomCluster,
  ZoomClusterButton,
} from "@/components/shared/zoom-cluster";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSwipeToDismiss } from "@/hooks/use-swipe-to-dismiss";
import { type BrainMap, type KgAtom } from "@/lib/api/kg";
import { FACT_MASS } from "@/lib/edition-copy";

import {
  createAliveClock,
  createDrawScheduler,
  type DrawScheduler,
} from "./draw-scheduler";
import { type Bridge } from "./graph-islands";
import { atomTitle, clamp, radiusZoomDamping } from "./graph-metrics";
import { nextSearchMatch, rankSearchMatches } from "./graph-search";
import { tallyNodeKinds, visibleCommunities } from "./graph-tally";
import { graphCardBody } from "./kg-graph-card";
import { drawGraphFrame } from "./kg-graph-draw";
import { buildGraph, layOutIslands } from "./kg-graph-layout";
import {
  type GraphNode,
  type DrawnIsland,
  type Archipelago,
  NO_ARCHIPELAGO,
  type Gesture,
  IDLE_GESTURE,
  releaseDraggedNode,
  PHONE_VISIBLE_SHARE,
  PANEL_CLUSTER_ROWS,
  type GraphLink,
  truncateBody,
} from "./kg-graph-model";
import { movePointer, pressPointer } from "./kg-graph-pointer";
import { GraphStats } from "./kg-graph-stats";
import {
  type NodeType,
  NODE_STYLES,
  communityColor,
  useCanvasTheme,
} from "./kg-graph-theme";

export function KgGraphView({
  atoms,
  brainMap,
  updatedAt,
  isFiltered = false,
  search,
  onSearchChange,
}: {
  atoms: KgAtom[];
  brainMap?: BrainMap | null;
  /**
   * The search box's words, owned by the route, which keeps them in `?q=`
   * beside the kind and the Space so Back returns to the same lens.
   */
  search: string;
  onSearchChange: (next: string) => void;
  /**
   * True when `atoms` is a SUBSET of the workspace (a kind lens or a space is
   * active). The panel uses it to suppress whole-brain statistics that cannot
   * be scoped to a subset - see `reinforcedPct` in the header.
   */
  isFiltered?: boolean;
  /**
   * When the most recent atom was written. Shown in the panel's Overview block
   * beside the counts it qualifies, not in the toolbar.
   */
  updatedAt?: string;
}) {
  // Always by cluster once the brain map is in (the Type lens is gone); type
  // colour is only the fallback for a workspace the map could not cluster.
  const communityMode = !!brainMap;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const simulationRef = useRef<Simulation<GraphNode, GraphLink> | null>(null);
  /**
   * The archipelago, as last laid out. Refs for the render loop, which reads
   * them every frame; the panel reads the same layout from `archipelago`.
   */
  const islandsRef = useRef<DrawnIsland[]>([]);
  const islandByCommunityRef = useRef(new Map<number, DrawnIsland>());
  const islandOfRef = useRef(new Map<string, number>());
  const bridgesRef = useRef<Bridge[]>([]);
  /**
   * When the current layout first painted, for the assemble-in on load. `0`
   * means "not yet painted": the clock starts on the first frame, so a slow
   * main thread cannot eat the animation before anyone sees it.
   */
  const assembleStartRef = useRef(0);
  /** An in-flight camera move, so a wheel or a drag can cancel it. */
  const flightRef = useRef<number>(0);
  /**
   * The canvas draws on request, not on a loop (see `createDrawScheduler`).
   * Null before mount and after unmount, so a late request is a no-op.
   */
  const drawSchedulerRef = useRef<DrawScheduler | null>(null);
  /** The latest `render`, which the scheduler's frame calls. */
  const drawRef = useRef<() => boolean>(() => false);
  /**
   * Ask for a frame. Anything that changes the picture without changing
   * `render` (a simulation tick, a new layout in the refs) calls this.
   */
  const requestDraw = useCallback((): void => {
    drawSchedulerRef.current?.request();
  }, []);
  /**
   * When the reader last used the map. The bridge lights rest
   * `LIGHTS_REST_AFTER_MS` after it, frozen where they are, and the next input
   * wakes them.
   */
  const lastInputRef = useRef(0);
  /** The lights' own time, which stands still while they rest. */
  const [lightsClock] = useState(createAliveClock);
  const wakeLights = useCallback((): void => {
    lastInputRef.current = performance.now();
    requestDraw();
  }, [requestDraw]);
  /** The size the canvas's backing store was last allocated at. */
  const backingRef = useRef({ width: 0, height: 0, dpr: 0 });
  const nodesRef = useRef<GraphNode[]>([]);
  const linksRef = useRef<GraphLink[]>([]);
  /**
   * The same node objects as `nodesRef`, ordered most-connected first.
   *
   * Same references, not copies - the label pass reads live `x`/`y` off
   * these while d3 is still moving them. Sorted once when the layout is built
   * rather than per frame: the order only changes when the graph does.
   */
  const labelOrderRef = useRef<GraphNode[]>([]);
  // The pointer gesture lives in a ref (not state) so a press can resolve into
  // either a click or a drag without re-rendering mid-gesture, and so a plain
  // click never reheats the layout. Pointer Events run one gesture for a
  // finger, a pen and a mouse; `touch` gets a wider slop and hit target.
  // `grabX`/`grabY` is where a finger caught the node, so its centre does not
  // jump under the fingertip (0 for a mouse).
  const gestureRef = useRef<Gesture>(IDLE_GESTURE);
  const lastMouseRef = useRef({ x: 0, y: 0 });
  /** Every pointer down on the canvas, by id, in client coordinates. */
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  /** Where a two-finger pinch started: the spread, its centre and the camera. */
  const pinchRef = useRef<{
    distance: number;
    midX: number;
    midY: number;
    transform: { x: number; y: number; scale: number };
  } | null>(null);
  const canvas = useCanvasTheme();

  /**
   * Louvain community id → its position in the size-ordered cluster list.
   *
   * The one map behind every coloured thing on this surface (dots, panel
   * cluster list, legend), built once per brain map so a legend cannot
   * disagree with the canvas.
   */
  const communityRank = useMemo(() => {
    const map = new Map<number, number>();
    if (!brainMap) return map;

    // The named clusters keep ranks 0..n in the order the panel lists them, so
    // a legend dot and its region on the canvas are the same colour.
    [...brainMap.clusters]
      .sort((a, b) => b.size - a.size)
      .forEach((cluster, index) => map.set(cluster.id, index));

    /**
     * Then every other community, ranked from `nodeCommunity`. The API names
     * only the largest eight (`BRAIN_MAP_CLUSTER_LIMIT` in
     * `knowledge-graph.service.ts`), but a colour costs nothing per cluster.
     * ordered by size and appended after the named clusters, so the
     * panel's eight keep their hues.
     */
    const sizes = new Map<number, number>();
    for (const community of Object.values(brainMap.nodeCommunity)) {
      if (map.has(community)) continue;
      sizes.set(community, (sizes.get(community) ?? 0) + 1);
    }
    let next = map.size;
    [...sizes.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .forEach(([community]) => map.set(community, next++));

    return map;
  }, [brainMap]);

  /** Brain-map community id → the label the API gave it (the largest eight). */
  const clusterLabelById = useMemo(
    () => new Map((brainMap?.clusters ?? []).map((c) => [c.id, c.label])),
    [brainMap],
  );

  /**
   * atomId → its Louvain community, through the chunk merge.
   *
   * `collapseChunks` merges a document's chunks into one node under a
   * synthetic `g:<key>` id, while `brainMap.nodeCommunity` is keyed by real
   * atom id. The merged node carries its people in `mergedFrom`, and the first
   * one with a community speaks for the group.
   */
  const communityByNode = useMemo(() => {
    const map = new Map<string, number>();
    if (!brainMap) return map;
    // Built over `atoms`, not the graph nodes, only so this can sit above the
    // node memo - every graph node is an atom by id, and the virtual PR/Figma
    // nodes have no community either way.
    for (const atom of atoms) {
      const direct = brainMap.nodeCommunity[atom.id];
      if (direct != null) {
        map.set(atom.id, direct);
        continue;
      }
      for (const memberId of atom.mergedFrom ?? []) {
        const viaMember = brainMap.nodeCommunity[memberId];
        if (viaMember != null) {
          map.set(atom.id, viaMember);
          break;
        }
      }
    }
    return map;
  }, [brainMap, atoms]);

  /** Raw Louvain community for an atom - what the cluster force gathers on. */
  const communityOf = useCallback(
    (atomId: string): number | undefined => communityByNode.get(atomId),
    [communityByNode],
  );

  /**
   * The pairs the brain map flagged as surprising, as `a|b` keys. Only these
   * get the accent colour: edges merely crossing communities are most of the
   * graph.
   */
  const surpriseEdgeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const s of brainMap?.surprises ?? []) {
      keys.add(s.aId < s.bId ? `${s.aId}|${s.bId}` : `${s.bId}|${s.aId}`);
    }
    return keys;
  }, [brainMap]);

  const [dimensions, setDimensions] = useState({ width: 800, height: 600 });
  const dimensionsRef = useRef(dimensions);
  /**
   * Whether the canvas has reported its real size yet. The islands are shaped
   * to the viewport (`aspect`), and laying them out against the `800 × 600`
   * placeholder would shape them to a box nobody is looking at.
   */
  const [measured, setMeasured] = useState(false);
  /** The island under the pointer, by community id, when no dot is. */
  const [hoveredIsland, setHoveredIsland] = useState<number | null>(null);
  /**
   * The same layout, for the panel: its cluster rows and its dots read the
   * islands the canvas drew, so a row and its island cannot disagree.
   */
  const [archipelago, setArchipelago] = useState<Archipelago>(NO_ARCHIPELAGO);
  const [transform, setTransform] = useState({ x: 0, y: 0, scale: 1 });
  const [hoveredNode, setHoveredNode] = useState<GraphNode | null>(null);
  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
  const searchQuery = search;
  const setSearchQuery = onSearchChange;
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Open on arrival when the URL brought words, so the box shows them.
  const [searchOpen, setSearchOpen] = useState(search !== "");
  const searchInputRef = useRef<HTMLInputElement>(null);
  /**
   * Reduced motion is not "no feedback" - it is a gentler equivalent. Every
   * spring below degrades to a short cross-fade with no transform and no blur,
   * so the same state changes still read; they just stop moving.
   */
  const reduceMotion = useReducedMotion();
  /**
   * No panel at rest: the headline numbers ride in a pill beside search, and
   * one card opens under the Insights button for whatever was asked about
   * (an atom, an island, or the insights).
   */
  const [insightsOpen, setInsightsOpen] = useState(false);
  /** The island whose card is open, by community id. */
  const [selectedIsland, setSelectedIsland] = useState<number | null>(null);

  /**
   * The layout settles headlessly in an effect, which runs after React has
   * painted. The ghost field the route was already showing stays up until a
   * frame has actually been painted, so the graph fades in over a picture of
   * itself rather than over an empty rectangle.
   */
  const firstFrameRef = useRef(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  /** The card shows the top of this stack: an atom, else an island, else insights. */
  const cardOpen =
    selectedNode != null || selectedIsland != null || insightsOpen;
  // Read by `fitToView` through a ref, so that callback stays stable - it is a
  // dependency of the layout effect, and re-creating it re-settles the graph.
  const cardOpenRef = useRef(cardOpen);
  cardOpenRef.current = cardOpen;
  /**
   * Below `md` the card is a bottom sheet, not a floating card on the right.
   * A ref beside it serves the camera moves, which read only refs (see
   * `fitToView`).
   */
  const isPhone = useIsMobile();
  const isPhoneRef = useRef(isPhone);
  isPhoneRef.current = isPhone;

  // Best first, so Enter knows which to open (`graph-search.ts`).
  const searchMatches = useMemo(
    () => rankSearchMatches(atoms, searchQuery),
    [atoms, searchQuery],
  );
  const filteredAtomIds = useMemo(
    () => new Set(searchMatches),
    [searchMatches],
  );

  /**
   * The whole graph, built in two passes over one memo.
   *
   * Radius cannot be known until the links are deduped, collapsed and
   * resolved, which is what the first pass produces, so sizing is the second
   * pass (degree comes from the drawn links, not `atom.edges.length`).
   * `adjacency` is built here too, so the dots, the hub list and the
   * connection counts share one source for degree.
   */
  const { nodes, links, adjacency } = useMemo(
    () => buildGraph({ atoms }),
    [atoms],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  /**
   * Links sorted strongest-first, so the render loop's level-of-detail cut is a
   * `slice` rather than a sort every frame.
   *
   * Ties broken by id, not left to `sort`'s stability across two different
   * arrays - the set drawn at a given zoom has to be the same set on the next
   * frame or the weakest visible edges flicker as the graph settles.
   */
  const linksByStrength = useMemo(() => {
    return links
      .map((link, index) => ({ link, index }))
      .sort((a, b) => b.link.weight - a.link.weight || a.index - b.index)
      .map((entry) => entry.index);
  }, [links]);

  const topHubs = useMemo(() => {
    return [...nodes]
      .map((n) => ({ node: n, degree: n.degree }))
      .filter((h) => h.degree > 0)
      .sort((a, b) => b.degree - a.degree)
      .slice(0, 6);
  }, [nodes]);

  /**
   * Atoms and linked nodes are counted apart. `nodes` is atoms plus the
   * `virtualNodes` synthesised from `pr:` / `figma:` edge targets; a virtual
   * node is a thing an atom points at, with no body, confidence or cluster,
   * so it must not count as an atom. Splitting the tally also lets the panel
   * say that a kind lens still brings the PRs those rules were implemented by.
   */
  const { atomKindCounts, linkedKindCounts, atomNodeCount } = useMemo(
    () => tallyNodeKinds<NodeType>(nodes),
    [nodes],
  );

  /**
   * The cluster count is recomputed over what is on screen:
   * `brainMap.clusterCount` is a whole-workspace figure, but the rest of its
   * sentence responds to the filter. With nothing filtered the two agree.
   */
  const visibleCommunitySet = useMemo(
    () => (brainMap ? visibleCommunities(nodes, brainMap.nodeCommunity) : null),
    [nodes, brainMap],
  );

  const visibleClusterCount = visibleCommunitySet?.size ?? null;

  /**
   * The largest islands on screen, for the panel's cluster rows.
   *
   * The rows are the islands, not `brainMap.clusters`, whose sizes count every
   * chunk while the canvas merges a file's chunks into one dot
   * (`collapseChunks`). A row counts the dots its island draws. Also filtered
   * by `visibleCommunitySet`, computed in the same render as `nodes`, so a
   * stale island never lists for a frame.
   */
  const visibleClusters = useMemo(() => {
    if (!visibleCommunitySet) return [];
    return archipelago.islands
      .filter((island) => visibleCommunitySet.has(island.community))
      .sort(
        (a, b) =>
          b.nodeIds.length - a.nodeIds.length ||
          (a.rank ?? Infinity) - (b.rank ?? Infinity),
      )
      .slice(0, PANEL_CLUSTER_ROWS);
  }, [archipelago, visibleCommunitySet]);

  /**
   * The colour the canvas paints a node, for the panel's dots: its island's
   * hue for an atom, neutral for a linked PR or design, and the kind palette
   * only when there is no brain map to draw islands from.
   */
  const canvasColourOf = (node: GraphNode): string => {
    if (!communityMode) return canvas.nodePalette[node.nodeType] ?? node.fill;
    const community = node.atom ? archipelago.islandOf.get(node.id) : undefined;
    return communityColor(
      community == null ? undefined : communityRank.get(community),
      canvas.isDark,
    );
  };

  /** An island's name for a row or a card: the brain map's, else its own. */
  const islandTitle = (island: DrawnIsland, max: number): string => {
    const named = clusterLabelById.get(island.community);
    return named ? atomTitle(named, max) : island.name;
  };

  /** The island whose card is open, if it is still drawn. */
  const openIslandCard =
    selectedIsland == null
      ? undefined
      : archipelago.islands.find(
          (island) => island.community === selectedIsland,
        );

  /** Its six best-connected atoms, the ones the island hangs off. */
  const openIslandHubs = useMemo(() => {
    if (!openIslandCard) return [];
    return openIslandCard.nodeIds
      .map((id) => nodeById.get(id))
      .filter((node): node is GraphNode => node != null)
      .sort((a, b) => b.degree - a.degree)
      .slice(0, 6);
  }, [openIslandCard, nodeById]);

  /** The islands its bridges reach, strongest first. */
  const openIslandLinks = useMemo(() => {
    if (!openIslandCard) return [];
    const byCommunity = new Map(
      archipelago.islands.map((island) => [island.community, island]),
    );
    return archipelago.bridges
      .filter(
        (bridge) =>
          bridge.a === openIslandCard.community ||
          bridge.b === openIslandCard.community,
      )
      .map((bridge) => ({
        island: byCommunity.get(
          bridge.a === openIslandCard.community ? bridge.b : bridge.a,
        ),
        links: bridge.links,
      }))
      .filter(
        (entry): entry is { island: DrawnIsland; links: number } =>
          entry.island != null,
      )
      .sort((a, b) => b.links - a.links);
  }, [openIslandCard, archipelago]);

  /** Insights are what the card shows only when nothing sits above them. */
  const showingInsights =
    insightsOpen && selectedNode == null && openIslandCard == null;
  const cardEyebrow = selectedNode
    ? NODE_STYLES[selectedNode.nodeType].label
    : openIslandCard
      ? "Cluster"
      : "Insights";
  const cardDot = selectedNode
    ? canvasColourOf(selectedNode)
    : openIslandCard
      ? communityColor(openIslandCard.rank, canvas.isDark)
      : null;

  // Select from the sidebar (a connection / hub link). Prefer the live
  // simulation node (it carries x/y) so we can gently recenter the view on it.
  const selectNodeById = useCallback(
    (id: string) => {
      const target =
        nodesRef.current.find((n) => n.id === id) ??
        nodes.find((n) => n.id === id) ??
        null;
      if (!target) return;
      setSelectedNode(target);
      if (target.x != null && target.y != null) {
        // On a phone the sheet covers the bottom, so the node is
        // centred in the strip left above it.
        const centreY = isPhone
          ? (dimensions.height * PHONE_VISIBLE_SHARE) / 2
          : dimensions.height / 2;
        setTransform((t) => ({
          x: dimensions.width / 2 - (target.x as number) * t.scale,
          y: centreY - (target.y as number) * t.scale,
          scale: t.scale,
        }));
      }
    },
    [nodes, dimensions.width, dimensions.height, isPhone],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const next = {
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        };
        dimensionsRef.current = next;
        setDimensions(next);
        setMeasured(true);
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const transformRef = useRef(transform);
  transformRef.current = transform;

  /**
   * The world-space box the archipelago occupies, names included. Exact
   * extent, no percentile trim: islands have no ragged rim, and a trim would
   * crop whole islands off the edge.
   */
  const worldBounds = (): {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  } | null => {
    const islands = islandsRef.current;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    if (islands.length > 0) {
      for (const island of islands) {
        minX = Math.min(minX, island.x - island.radius);
        maxX = Math.max(maxX, island.x + island.radius);
        // Room above the rim for the island's name.
        minY = Math.min(minY, island.y - island.radius - 30);
        maxY = Math.max(maxY, island.y + island.radius);
      }
    } else {
      for (const n of nodesRef.current) {
        if (n.x == null || n.y == null) continue;
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      }
    }
    return Number.isFinite(minX) ? { minX, maxX, minY, maxY } : null;
  };

  /**
   * The part of the canvas the card leaves visible: beside it on a wide screen, and
   * above it on a phone, where it is a bottom sheet.
   */
  const visibleView = (
    reserveCard: boolean,
  ): { width: number; height: number } => {
    const { width, height } = dimensionsRef.current;
    if (reserveCard && isPhoneRef.current) {
      return {
        width: Math.max(120, width),
        height: Math.max(120, height * PHONE_VISIBLE_SHARE),
      };
    }
    const inset = reserveCard ? SIDE_PANEL_WIDTH + 16 : 0;
    return { width: Math.max(120, width - inset), height };
  };

  /**
   * The camera that fits a world box into the part of the canvas the reader
   * can see. The card floats over the canvas rather than shrinking it, so with
   * a card open the visible box is the width minus the card. `reserveCard` is
   * for a move that is about to open one, before the ref has caught up.
   */
  const frameBox = (
    box: { minX: number; maxX: number; minY: number; maxY: number },
    maxScale: number,
    reserveCard = cardOpenRef.current,
  ): { x: number; y: number; scale: number } => {
    const { width: viewWidth, height } = visibleView(reserveCard);
    const padX = 48;
    const padY = 72;
    const gw = Math.max(1, box.maxX - box.minX);
    const gh = Math.max(1, box.maxY - box.minY);
    const scale = clamp(
      Math.min((viewWidth - padX * 2) / gw, (height - padY * 2) / gh),
      0.25,
      maxScale,
    );
    const cx = (box.minX + box.maxX) / 2;
    const cy = (box.minY + box.maxY) / 2;
    return { x: viewWidth / 2 - cx * scale, y: height / 2 - cy * scale, scale };
  };

  /**
   * Glide the camera to `target` instead of cutting to it.
   *
   * **The world point at the centre of the view travels in a straight line
   * while the zoom moves in log space**, so the move reads as one continuous
   * dolly. Interpolating the raw translate and scale separately swings the
   * picture sideways mid-zoom, because the translate is in screen units of a
   * scale that is changing under it.
   */
  const flyTo = (target: { x: number; y: number; scale: number }): void => {
    cancelAnimationFrame(flightRef.current);
    if (reduceMotion) {
      setTransform(target);
      return;
    }
    const from = transformRef.current;
    const view = visibleView(cardOpenRef.current);
    const vx = view.width / 2;
    const vy = view.height / 2;
    const c0 = { x: (vx - from.x) / from.scale, y: (vy - from.y) / from.scale };
    const c1 = {
      x: (vx - target.x) / target.scale,
      y: (vy - target.y) / target.scale,
    };
    const l0 = Math.log(from.scale);
    const l1 = Math.log(target.scale);
    const started = performance.now();
    const duration = 700;
    const step = (now: number): void => {
      const t = clamp((now - started) / duration, 0, 1);
      // easeInOutCubic: leaves gently, arrives gently.
      const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
      const scale = Math.exp(l0 + (l1 - l0) * e);
      const cx = c0.x + (c1.x - c0.x) * e;
      const cy = c0.y + (c1.y - c0.y) * e;
      setTransform({ x: vx - cx * scale, y: vy - cy * scale, scale });
      if (t < 1) flightRef.current = requestAnimationFrame(step);
    };
    flightRef.current = requestAnimationFrame(step);
  };

  /** Fly to one island, close enough to read its atoms' names. */
  const flyToIsland = (island: DrawnIsland): void => {
    flyTo(
      frameBox(
        {
          minX: island.x - island.radius,
          maxX: island.x + island.radius,
          minY: island.y - island.radius - 30,
          maxY: island.y + island.radius,
        },
        2.4,
        true,
      ),
    );
  };

  /** Open an island's card and fly to it, leaving room for the card. */
  const openIsland = (island: DrawnIsland): void => {
    setSelectedNode(null);
    setInsightsOpen(false);
    setSelectedIsland(island.community);
    flyToIsland(island);
  };

  /**
   * Frame the whole archipelago, or glide to it (the Focus button).
   *
   * Islands have an exact extent, so the frame is exact and the zoom floor is
   * low (0.25): island names are drawn at screen size, so the map stays
   * readable zoomed out.
   */
  const fitToView = useCallback(
    (animate = false) => {
      const box = worldBounds();
      if (!box) return;
      const target = frameBox(box, 1.5);
      if (animate) flyTo(target);
      else setTransform(target);
    },
    // `flyTo` and `frameBox` read only refs, so this stays stable - it is a
    // dependency of the layout effect, and re-creating it re-lays the graph.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /**
   * Lay the graph out as islands, once per graph (not on resize), so a panel
   * toggle or a window resize never moves a single dot.
   *
   * `layoutIslands` settles each cluster on its own and then places the
   * islands; see `graph-islands.ts`.
   *
   * The simulation kept here is for the hand, not the layout. It starts cold
   * and only runs while a node is dragged: every node is sprung to its own
   * home and the island's internal links are set to their settled length, so a
   * dragged dot tugs its neighbours and everything springs back on release.
   */
  useEffect(
    () =>
      layOutIslands({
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
      }),
    [
      nodes,
      links,
      communityOf,
      communityRank,
      clusterLabelById,
      fitToView,
      measured,
      requestDraw,
    ],
  );

  /**
   * Keep the viewport-sized forces aligned without restarting the layout:
   * resizing or toggling the side panel must not reheat the graph.
   *
   * The camera pans by half the size change, which keeps whatever world point
   * was centred centred at the same zoom, so a resize cannot throw away a
   * view the reader positioned by hand. The first real size is not a resize:
   * counting starts from the first size anyone saw, not the `800 × 600`
   * placeholder.
   */
  const lastDimensionsRef = useRef<{ width: number; height: number } | null>(
    null,
  );
  useEffect(() => {
    if (!measured) return;
    const previous = lastDimensionsRef.current;
    lastDimensionsRef.current = dimensions;
    if (!previous) return;

    const dx = (dimensions.width - previous.width) / 2;
    const dy = (dimensions.height - previous.height) / 2;
    if (dx !== 0 || dy !== 0) {
      setTransform((t) => ({ ...t, x: t.x + dx, y: t.y + dy }));
    }
  }, [dimensions, measured]);

  /**
   * Paint one frame. Returns whether anything on it is still moving, which is
   * what books the next one (see `createDrawScheduler`).
   */
  const render = useCallback(
    (): boolean =>
      drawGraphFrame({
        canvasRef,
        dimensions,
        transform,
        backingRef,
        canvas,
        islandsRef,
        islandOfRef,
        islandByCommunityRef,
        assembleStartRef,
        nodesRef,
        hoveredNode,
        selectedNode,
        adjacency,
        searchQuery,
        hoveredIsland,
        selectedIsland,
        bridgesRef,
        reduceMotion,
        lastInputRef,
        lightsClock,
        linksRef,
        linksByStrength,
        surpriseEdgeKeys,
        filteredAtomIds,
        communityMode,
        labelOrderRef,
        nodeById,
        firstFrameRef,
        setHasFirstFrame,
      }),
    [
      dimensions,
      transform,
      hoveredNode,
      selectedNode,
      searchQuery,
      filteredAtomIds,
      canvas,
      communityMode,
      linksByStrength,
      surpriseEdgeKeys,
      adjacency,
      nodeById,
      hoveredIsland,
      selectedIsland,
      reduceMotion,
      lightsClock,
    ],
  );

  useEffect(() => {
    const scheduler = createDrawScheduler(() => drawRef.current());
    drawSchedulerRef.current = scheduler;
    return () => {
      scheduler.cancel();
      drawSchedulerRef.current = null;
    };
  }, []);

  // Everything `render` reads from React is one of its deps, so a new `render`
  // IS a changed picture: the camera (a fly-to's every step), hover,
  // selection, search, size, theme, a new graph. Each is someone using the
  // map, so it wakes the lights too.
  useEffect(() => {
    drawRef.current = render;
    wakeLights();
  }, [render, wakeLights]);

  /**
   * What changes the picture from outside React: the tab coming back (the
   * lights stop booking frames while it is hidden), and the window moving to a
   * screen with another pixel ratio, where the size does not change.
   */
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === "visible") requestDraw();
    };
    // A `resolution` query matches one ratio, so it is re-armed at each.
    let ratioQuery: MediaQueryList | undefined;
    const onRatio = (): void => {
      watchRatio();
      requestDraw();
    };
    const watchRatio = (): void => {
      ratioQuery?.removeEventListener("change", onRatio);
      ratioQuery = window.matchMedia?.(
        `(resolution: ${window.devicePixelRatio || 1}dppx)`,
      );
      ratioQuery?.addEventListener("change", onRatio);
    };
    watchRatio();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      ratioQuery?.removeEventListener("change", onRatio);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [requestDraw]);

  const screenToWorld = useCallback(
    (sx: number, sy: number) => ({
      x: (sx - transform.x) / transform.scale,
      y: (sy - transform.y) / transform.scale,
    }),
    [transform],
  );

  const findNodeAtPosition = useCallback(
    (x: number, y: number, slopPx = 7): GraphNode | null => {
      const wp = screenToWorld(x, y);
      // Keep the hit target ~7px on screen regardless of zoom - at low zoom a
      // bare world-space radius is only a couple of pixels and impossible to hit.
      // A finger passes `TOUCH_HIT_SLOP` instead.
      const slop = slopPx / transform.scale;
      // Same damping the renderer uses, or the target drifts off the dot at
      // high zoom - you would be clicking where the node *would* have been.
      const damping = radiusZoomDamping(transform.scale);
      for (let i = nodesRef.current.length - 1; i >= 0; i--) {
        const n = nodesRef.current[i];
        if (n.x == null || n.y == null) continue;
        const dx = n.x - wp.x;
        const dy = n.y - wp.y;
        const r = n.radius * damping + slop;
        if (dx * dx + dy * dy < r * r) return n;
      }
      return null;
    },
    [screenToWorld, transform.scale],
  );

  /**
   * The island under a screen point: its disc, or the name above it. Only
   * asked when no dot is under the pointer, so a dot always wins.
   */
  const findIslandAtPosition = useCallback(
    (x: number, y: number): DrawnIsland | null => {
      const wp = screenToWorld(x, y);
      const slack = 6 / transform.scale;
      const nameBand = 26 / transform.scale;
      for (const island of islandsRef.current) {
        const dx = wp.x - island.x;
        const dy = wp.y - island.y;
        if (dx * dx + dy * dy < (island.radius + slack) ** 2) return island;
        const top = island.y - island.radius;
        if (
          wp.y < top &&
          wp.y > top - nameBand &&
          Math.abs(dx) < 110 / transform.scale
        )
          return island;
      }
      return null;
    },
    [screenToWorld, transform.scale],
  );

  // Distance (screen px) a press must travel before it counts as a drag rather
  // than a click. Below this, the gesture stays a click and never reheats.
  const DRAG_THRESHOLD_SQ = 16;

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) =>
      movePointer(
        {
          canvasRef,
          pointersRef,
          gestureRef,
          pinchRef,
          setTransform,
          DRAG_THRESHOLD_SQ,
          simulationRef,
          screenToWorld,
          lastMouseRef,
          findNodeAtPosition,
          setHoveredNode,
          findIslandAtPosition,
          setHoveredIsland,
        },
        e,
      ),
    [findNodeAtPosition, findIslandAtPosition, screenToWorld],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) =>
      pressPointer(
        {
          canvasRef,
          pointersRef,
          flightRef,
          gestureRef,
          simulationRef,
          pinchRef,
          transformRef,
          findNodeAtPosition,
          screenToWorld,
          lastMouseRef,
        },
        e,
      ),
    [findNodeAtPosition, screenToWorld],
  );

  /**
   * On a phone the card is a sheet over the bottom of the canvas, so a node
   * tapped low down would open its card on top of itself. It glides up into
   * the strip the sheet leaves, at the same zoom.
   */
  const revealAboveSheet = (node: GraphNode): void => {
    if (node.y == null) return;
    const t = transformRef.current;
    const view = visibleView(true);
    const screenY = node.y * t.scale + t.y;
    if (screenY > 24 && screenY < view.height - 24) return;
    flyTo({ x: t.x, y: view.height / 2 - node.y * t.scale, scale: t.scale });
  };

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      pointersRef.current.delete(e.pointerId);
      const g = gestureRef.current;
      // One finger of a pinch lifted: the other carries on as a pan from
      // where it is now, and cannot be a tap.
      if (g.mode === "pinch") {
        pinchRef.current = null;
        const [rest] = [...pointersRef.current.values()];
        gestureRef.current = rest
          ? { ...IDLE_GESTURE, mode: "pan", moved: true, touch: true }
          : { ...IDLE_GESTURE };
        if (rest) lastMouseRef.current = { x: rest.x, y: rest.y };
        return;
      }
      if (g.mode === "dragNode" && g.node) {
        // Release the dragged node and let the warmth bleed off gently.
        releaseDraggedNode(g, simulationRef.current);
      } else if (g.mode === "pendingNode" && g.node && !g.moved) {
        // A clean click on a node → toggle selection, with NO layout reheat.
        setSelectedNode((prev) => (prev?.id === g.node?.id ? null : g.node));
        if (isPhoneRef.current && selectedNode?.id !== g.node.id) {
          revealAboveSheet(g.node);
        }
      } else if (g.mode === "pan" && !g.moved) {
        // A clean click off the dots closes an open atom first. With no atom
        // open, a click on an island opens its card; one on open water closes
        // the island card.
        if (selectedNode) {
          setSelectedNode(null);
        } else {
          const island = findIslandAtPosition(g.startX, g.startY);
          if (island) openIsland(island);
          else setSelectedIsland(null);
        }
      }
      gestureRef.current = { ...IDLE_GESTURE };
      if (canvasRef.current)
        canvasRef.current.style.cursor = hoveredNode ? "pointer" : "grab";
    },
    // `openIsland` and `revealAboveSheet` read only refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hoveredNode, selectedNode, findIslandAtPosition],
  );

  // The browser took the pointer back (a system gesture, a scroll
  // it claimed). Nothing selects, and a dragged node goes home.
  const handlePointerCancel = useCallback((): void => {
    releaseDraggedNode(gestureRef.current, simulationRef.current);
    pointersRef.current.clear();
    pinchRef.current = null;
    gestureRef.current = { ...IDLE_GESTURE };
  }, []);

  /** × and Esc close the top of the card's stack: atom, island, insights. */
  const closeCard = useCallback((): void => {
    if (selectedNode) setSelectedNode(null);
    else if (selectedIsland != null) setSelectedIsland(null);
    else setInsightsOpen(false);
  }, [selectedNode, selectedIsland]);

  /**
   * Pulling the phone sheet down puts the whole card away, not just the top
   * of its stack, so the swipe clears all three.
   */
  const closeAllCards = useCallback((): void => {
    setSelectedNode(null);
    setSelectedIsland(null);
    setInsightsOpen(false);
  }, []);
  const sheetSwipe = useSwipeToDismiss<HTMLDivElement>(closeAllCards);

  useEffect(() => {
    if (!cardOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      // The search field owns its own Esc (clear and shut).
      if (e.target instanceof HTMLInputElement) return;
      closeCard();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cardOpen, closeCard]);

  // Leaving the canvas cancels any in-flight gesture (without selecting) and
  // unpins a node mid-drag. A captured press does not leave mid-gesture, so
  // this mostly clears the hover. A finger is skipped: it has no hover, and
  // its leave arrives as it lifts, which mid-pinch would end the other
  // finger's pan.
  const handlePointerLeave = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType === "touch") return;
      releaseDraggedNode(gestureRef.current, simulationRef.current);
      gestureRef.current = { ...IDLE_GESTURE };
      setHoveredNode(null);
      setHoveredIsland(null);
    },
    [],
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      cancelAnimationFrame(flightRef.current);
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const factor = e.deltaY > 0 ? 0.95 : 1.05;

      setTransform((t) => {
        const newScale = Math.max(0.1, Math.min(4, t.scale * factor));
        const wx = (x - t.x) / t.scale;
        const wy = (y - t.y) / t.scale;
        return { x: x - wx * newScale, y: y - wy * newScale, scale: newScale };
      });
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const handleZoom = useCallback(
    (dir: "in" | "out") => {
      const factor = dir === "in" ? 1.15 : 0.87;
      cancelAnimationFrame(flightRef.current);
      setTransform((t) => {
        const newScale = Math.max(0.1, Math.min(4, t.scale * factor));
        const cx = dimensions.width / 2;
        const cy = dimensions.height / 2;
        const wx = (cx - t.x) / t.scale;
        const wy = (cy - t.y) / t.scale;
        return {
          x: cx - wx * newScale,
          y: cy - wy * newScale,
          scale: newScale,
        };
      });
    },
    [dimensions],
  );

  // "Focus" frames the whole graph in view - no layout reheat, so the dots
  // don't scatter when you just want to re-center.
  const handleReset = useCallback(() => {
    fitToView(true);
  }, [fitToView]);

  if (atoms.length === 0) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center">
          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-neutral-100">
            <Search className="h-4 w-4 text-text-tertiary" />
          </div>
          {/* A kind lens that matched nothing is handled in `graph.tsx`, where
              the filter that caused it can be offered back. */}
          <p className="text-sm text-text-secondary">Nothing to draw yet</p>
          <p className="mt-1 text-xs text-text-tertiary">
            Approve rules or {FACT_MASS} and they&apos;ll appear here
          </p>
        </div>
      </div>
    );
  }

  const neighbors: GraphNode[] = selectedNode
    ? [...(adjacency.get(selectedNode.id) ?? [])]
        .map((id) => nodeById.get(id))
        .filter((n): n is GraphNode => Boolean(n))
    : [];

  // One row shared by the connections list and the "most connected" hubs.
  const renderNodeRow = (n: GraphNode, trailing?: React.ReactNode) => (
    <button
      key={n.id}
      type="button"
      onClick={() => selectNodeById(n.id)}
      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-neutral-100/60"
    >
      {/* One line per row. The dot is the island the atom lives on, the same
          mark the Clusters rows and the canvas use. */}
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: canvasColourOf(n) }}
      />
      <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">
        {n.atom ? truncateBody(n.atom.body, 40) : n.label}
      </span>
      {trailing ?? (
        <ArrowUpRight className="!size-3 shrink-0 text-text-tertiary" />
      )}
    </button>
  );

  /**
   * One header for every card: what it is about, and the way out. The dot is
   * `canvasColourOf` / the island's hue, never the kind palette: it claims to
   * be the colour on the canvas. Held in a const with `cardBody` below because
   * the same card renders in two shells, the floating card and the phone sheet.
   */
  const cardHeader = (
    <div className="flex items-center justify-between gap-2 pb-1 pl-4 pr-2 pt-2">
      <div className="flex min-w-0 items-center gap-2">
        {cardDot && (
          <span
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: cardDot }}
          />
        )}
        <span className="truncate text-2xs font-medium uppercase tracking-wider text-text-tertiary">
          {cardEyebrow}
        </span>
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Close"
        className="size-7 shrink-0"
        onClick={closeCard}
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );

  /** The card's reading: an atom, an island, or the insights. */
  const cardBody = graphCardBody({
    brainMap,
    isFiltered,
    updatedAt,
    selectedNode,
    openIslandCard,
    neighbors,
    renderNodeRow,
    islandTitle,
    openIslandLinks,
    openIslandHubs,
    openIsland,
    setHoveredIsland,
    canvas,
    atomNodeCount,
    links,
    visibleClusterCount,
    atomKindCounts,
    communityMode,
    linkedKindCounts,
    topHubs,
    visibleClusters,
    selectNodeById,
  });

  return (
    <div
      className={`relative flex bg-background ${
        isFullscreen ? "fixed inset-0 z-50" : "h-full"
      }`}
    >
      <div
        ref={containerRef}
        className="relative min-w-0 flex-1 overflow-hidden"
        // Any input on the map or its chrome wakes the resting lights. In the
        // capture phase, so the canvas's own wheel handler cannot swallow it.
        onPointerMoveCapture={wakeLights}
        onPointerDownCapture={wakeLights}
        onWheelCapture={wakeLights}
        onKeyDownCapture={wakeLights}
      >
        {/* Bottom-left: zoom, fit and full screen, the same `ZoomCluster`
            /distribution draws, so the two canvases share one pill. */}
        <ZoomCluster
          className="absolute bottom-4 left-4 z-10"
          zoom={transform.scale}
          onZoomIn={() => handleZoom("in")}
          onZoomOut={() => handleZoom("out")}
          onFit={handleReset}
        >
          <ZoomClusterButton
            label={isFullscreen ? "Exit full screen" : "Full screen"}
            pressed={isFullscreen}
            onClick={() => setIsFullscreen((f) => !f)}
          >
            {isFullscreen ? <Minimize2 /> : <Maximize2 />}
          </ZoomClusterButton>
        </ZoomCluster>

        {/**
         * Top-left: search. One pill that grows: the glass capsule animates its
         * own width from 36 to 232 with the icon pinned at the left, so the
         * control the user clicked is the one that expands.
         *
         * The field is always mounted (clipped by `overflow-hidden` when shut)
         * so the width carries the motion. Focus moves with a ref rather than
         * `autoFocus`, which would fight it and trips `jsx-a11y/no-autofocus`.
         */}
        <div className="absolute left-4 top-4 z-20 flex items-center gap-2">
          <motion.div
            className="glass flex h-9 shrink-0 items-center overflow-hidden rounded-full"
            animate={{ width: searchOpen ? 232 : 36 }}
            initial={false}
            transition={
              reduceMotion
                ? { duration: 0 }
                : { type: "spring", bounce: 0, duration: 0.36 }
            }
          >
            <button
              type="button"
              aria-label="Search items"
              aria-expanded={searchOpen}
              className="grid h-9 w-9 shrink-0 place-items-center text-text-tertiary transition-transform hover:text-text-primary active:scale-90"
              onClick={() => {
                setSearchOpen(true);
                searchInputRef.current?.focus();
              }}
            >
              <Search className="size-3.5" />
            </button>
            <input
              ref={searchInputRef}
              value={searchQuery}
              tabIndex={searchOpen ? 0 : -1}
              aria-hidden={!searchOpen}
              onChange={(e) => setSearchQuery(e.target.value)}
              onBlur={() => {
                if (!searchQuery) setSearchOpen(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchQuery("");
                  setSearchOpen(false);
                  e.currentTarget.blur();
                }
                // Enter opens the best match, and the next one on
                // each press after, the way a find bar walks its hits.
                if (e.key === "Enter") {
                  const next = nextSearchMatch(
                    searchMatches,
                    selectedNode?.id ?? null,
                  );
                  if (next) {
                    e.preventDefault();
                    selectNodeById(next);
                  }
                }
              }}
              placeholder="Search items…"
              aria-label="Search items"
              className="h-9 min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary max-sm:text-lg"
            />
            <AnimatePresence>
              {searchOpen && searchQuery && (
                <motion.button
                  type="button"
                  aria-label="Clear search"
                  initial={{ opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.6 }}
                  transition={{ duration: 0.12 }}
                  onClick={() => {
                    setSearchQuery("");
                    setSearchOpen(false);
                  }}
                  className="grid h-9 w-8 shrink-0 place-items-center text-text-tertiary hover:text-text-primary"
                >
                  <X className="size-3" />
                </motion.button>
              )}
            </AnimatePresence>
          </motion.div>

          {/* The headline numbers, as a caption on the map rather than a KPI
              block in a panel. `xl` only: below it the centred lens pill
              needs this strip of the top edge. The Insights card repeats them
              under `xl` so they are never nowhere. Steps aside while search is
              open, for the same reason. */}
          <AnimatePresence initial={false}>
            {!searchOpen && (
              <motion.div
                key="stats"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: reduceMotion ? 0 : 0.15 }}
                className="glass hidden h-9 items-center whitespace-nowrap rounded-lg px-3.5 text-xs text-text-tertiary xl:flex"
              >
                <span>
                  <GraphStats
                    atoms={atomNodeCount}
                    links={links.length}
                    clusters={visibleClusterCount}
                  />
                </span>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Top-right: Insights. It is the card's origin: the card scales out
            of this button and back into it, so the two read as one object.
            Pressing it while an atom or island card is up swaps that card for
            the insights. Shown on a phone too, where the card is a sheet. */}
        <Button
          variant="ghost"
          aria-pressed={showingInsights}
          className={`glass absolute right-4 top-4 z-20 h-9 ${
            showingInsights ? "text-text-primary" : ""
          }`}
          onClick={() => {
            if (showingInsights) {
              setInsightsOpen(false);
              return;
            }
            setSelectedNode(null);
            setSelectedIsland(null);
            setInsightsOpen(true);
          }}
        >
          <ChartNoAxesColumn className="!size-3.5" />
          Insights
        </Button>

        {/* Canvas */}
        <canvas
          ref={canvasRef}
          className="h-full w-full"
          style={{
            cursor: "grab",
            // The cross-fade is the only motion here, so under reduced
            // motion the graph simply is there once it has been drawn.
            opacity: hasFirstFrame ? 1 : 0,
            transition: reduceMotion
              ? "none"
              : "opacity 420ms var(--ease-apple)",
            // Every finger gesture is the canvas's own (pan, pinch,
            // drag), so the browser must not claim one as a page scroll/zoom.
            touchAction: "none",
          }}
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={handlePointerLeave}
        />

        {/* After the canvas in the DOM, so it covers it without a z-index. */}
        <AnimatePresence>
          {!hasFirstFrame && (
            <motion.div
              key="ghost"
              className="absolute inset-0"
              exit={{ opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.32 }}
            >
              <GhostGraph />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* The card: an atom, an island, or the insights, whichever is on top.
          It floats as an inset glass layer over a full-width canvas and is
          only up when asked for (see `insightsOpen`). Below `md` the same card
          is the bottom sheet after this one. */}
      <AnimatePresence>
        {cardOpen && !isPhone && (
          <motion.aside
            key="card"
            aria-label={cardEyebrow}
            /**
             * Materialize, don't fade: blur, scale and offset move together on
             * one critically-damped spring (`bounce: 0`, ~0.4s), so the glass
             * reads as a material coming into focus. It leaves the way it came,
             * toward the top-right where the Insights button sits
             * (`transformOrigin`), so button and card read as one object.
             */
            initial={
              reduceMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.96, y: -8, filter: "blur(12px)" }
            }
            animate={
              reduceMotion
                ? { opacity: 1 }
                : { opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }
            }
            exit={
              reduceMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.96, y: -8, filter: "blur(12px)" }
            }
            transition={
              reduceMotion
                ? { duration: 0.15 }
                : { type: "spring", bounce: 0, duration: 0.4 }
            }
            style={{ transformOrigin: "top right" }}
            className={INSPECTOR_PANEL_CLASS}
          >
            {cardHeader}
            {cardBody}
          </motion.aside>
        )}
      </AnimatePresence>

      {/* Below `md` the card is a bottom sheet. Non-modal, with outside taps
          ignored: the dot it is about stays visible and live above it, and a
          tap on the canvas follows the canvas's own rules. Pulling the grabber
          or header down closes the whole card; × and Esc close the top of its
          stack. The sheet's own × is hidden for the card's. */}
      {isPhone && (
        <Sheet
          open={cardOpen}
          onOpenChange={(open) => {
            if (!open) closeAllCards();
          }}
          modal={false}
        >
          <SheetContent
            ref={sheetSwipe.sheetRef}
            side="bottom"
            aria-describedby={undefined}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => event.preventDefault()}
            className="flex max-h-[70vh] flex-col overflow-hidden rounded-2xl bg-card p-0 [&>button]:hidden"
          >
            <SheetTitle className="sr-only">{cardEyebrow}</SheetTitle>
            <div
              data-testid="graph-sheet-handle"
              className="shrink-0 cursor-grab touch-none"
              {...sheetSwipe.handleProps}
            >
              <div className="mx-auto mt-2 h-1 w-9 rounded-full bg-neutral-300" />
              {cardHeader}
            </div>
            {cardBody}
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}
