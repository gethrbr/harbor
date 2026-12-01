// Draws one frame of the graph on its canvas. Returns true while something still moves.
import { type RefObject, type Dispatch, type SetStateAction } from "react";

import { type AliveClock } from "./draw-scheduler";
import { type Bridge, bridgeCurve, bridgePoint } from "./graph-islands";
import {
  clamp,
  edgeCurveSign,
  edgeInkBudget,
  edgeDensityAlpha,
  edgeCurveOffset,
  radiusZoomDamping,
  createLabelReserver,
  labelBudget,
} from "./graph-metrics";
import {
  type DrawnIsland,
  type GraphNode,
  type GraphLink,
  LIGHTS_REST_AFTER_MS,
  MIN_LABELLED_PERCENTILE,
} from "./kg-graph-model";
import {
  type CanvasTheme,
  communityColor,
  hexAlpha,
  SURPRISE_EDGE,
  SURPRISE_EDGE_LIGHT,
  TOP_FADE_MAX_PX,
  TOP_FADE_STOPS,
} from "./kg-graph-theme";

export interface GraphFrameScene {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly dimensions: { width: number; height: number };
  readonly transform: { x: number; y: number; scale: number };
  readonly backingRef: RefObject<{
    width: number;
    height: number;
    dpr: number;
  }>;
  readonly canvas: CanvasTheme;
  readonly islandsRef: RefObject<DrawnIsland[]>;
  readonly islandOfRef: RefObject<Map<string, number>>;
  readonly islandByCommunityRef: RefObject<Map<number, DrawnIsland>>;
  readonly assembleStartRef: RefObject<number>;
  readonly nodesRef: RefObject<GraphNode[]>;
  readonly hoveredNode: GraphNode | null;
  readonly selectedNode: GraphNode | null;
  readonly adjacency: Map<string, Set<string>>;
  readonly searchQuery: string;
  readonly hoveredIsland: number | null;
  readonly selectedIsland: number | null;
  readonly bridgesRef: RefObject<Bridge[]>;
  readonly reduceMotion: boolean | null;
  readonly lastInputRef: RefObject<number>;
  readonly lightsClock: AliveClock;
  readonly linksRef: RefObject<GraphLink[]>;
  readonly linksByStrength: number[];
  readonly surpriseEdgeKeys: Set<string>;
  readonly filteredAtomIds: Set<string>;
  readonly communityMode: boolean;
  readonly labelOrderRef: RefObject<GraphNode[]>;
  readonly nodeById: Map<string, GraphNode>;
  readonly firstFrameRef: RefObject<boolean>;
  readonly setHasFirstFrame: Dispatch<SetStateAction<boolean>>;
}

export function drawGraphFrame(scene: GraphFrameScene): boolean {
  const {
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
  } = scene;
  const cvs = canvasRef.current;
  const ctx = cvs?.getContext("2d");
  if (!cvs || !ctx) return false;

  const { width, height } = dimensions;
  const { x: tx, y: ty, scale } = transform;
  const dpr = window.devicePixelRatio || 1;

  // Only when the size or the pixel ratio changed: setting `cvs.width`
  // reallocates the backing store.
  const backing = backingRef.current;
  if (
    backing.width !== width ||
    backing.height !== height ||
    backing.dpr !== dpr
  ) {
    cvs.width = width * dpr;
    cvs.height = height * dpr;
    backingRef.current = { width, height, dpr };
  }
  // The reallocation also handed every frame a cleared bitmap and a fresh
  // context; the clear and this save, popped at the end, still do.
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  // Atmosphere, painted in screen space (before the pan/zoom transform) so it
  // stays anchored to the viewport rather than drifting with the graph.

  // 1. Flat base.
  ctx.fillStyle = canvas.background;
  ctx.fillRect(0, 0, width, height);

  // 2. Soft "light from above" bloom, anchored just above the top edge so it
  //    reads as a light source overhead and falls off down the canvas.
  const topGlow = ctx.createRadialGradient(
    width / 2,
    height * -0.08,
    0,
    width / 2,
    height * -0.08,
    Math.max(width, height) * 0.75,
  );
  topGlow.addColorStop(0, canvas.topGlow);
  topGlow.addColorStop(1, canvas.topGlowEdge);
  ctx.fillStyle = topGlow;
  ctx.fillRect(0, 0, width, height);

  // 3. Radial vignette - clean centre, deepened corners.
  const vignette = ctx.createRadialGradient(
    width / 2,
    height * 0.42,
    Math.min(width, height) * 0.28,
    width / 2,
    height * 0.42,
    Math.hypot(width, height) * 0.62,
  );
  vignette.addColorStop(0, canvas.vignetteInner);
  vignette.addColorStop(1, canvas.vignetteOuter);
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.translate(tx, ty);
  ctx.scale(scale, scale);

  const now = performance.now();
  const islands = islandsRef.current;
  const islandOf = islandOfRef.current;
  const islandByCommunity = islandByCommunityRef.current;
  // The assemble clock starts on the first frame that has islands to draw.
  if (assembleStartRef.current === 0 && nodesRef.current.length > 0) {
    assembleStartRef.current = now;
  }
  const sinceLayout = now - assembleStartRef.current;

  const highlightedIds = new Set<string>();
  const focusNode = hoveredNode ?? selectedNode;
  if (focusNode) {
    highlightedIds.add(focusNode.id);
    for (const id of adjacency.get(focusNode.id) ?? []) highlightedIds.add(id);
  }

  /**
   * The spotlight: one island lit, the rest of the map stepped back.
   * Pointing at an island (or its row in the panel) is asking "what is this
   * topic and what does it lean on", so the island and the islands its
   * bridges reach stay at full strength and everything else recedes.
   */
  const spotlight =
    !focusNode && searchQuery.length === 0
      ? (hoveredIsland ?? selectedIsland)
      : null;
  const spotlitNeighbours = new Set<number>();
  if (spotlight != null) {
    spotlitNeighbours.add(spotlight);
    for (const bridge of bridgesRef.current) {
      if (bridge.a === spotlight) spotlitNeighbours.add(bridge.b);
      if (bridge.b === spotlight) spotlitNeighbours.add(bridge.a);
    }
  }
  const islandDim = (community: number | undefined): number =>
    spotlight == null || (community != null && spotlitNeighbours.has(community))
      ? 1
      : 0.28;
  const islandColour = (island: DrawnIsland | undefined): string =>
    communityColor(island?.rank, canvas.isDark);

  /**
   * The assemble-in: each island blooms out of its own centre, largest
   * first, with the dots rippling outward from its core. A little overshoot
   * (`easeOutBack`) keeps it springy; the bridges and their lights arrive
   * once the land has.
   *
   * Positions are drawn scaled toward the island centre, never written back
   * to the nodes, so a click during the bloom lands on the dot's real home.
   */
  const ISLAND_STAGGER_MS = 55;
  const RIPPLE_MS = 280;
  const BLOOM_MS = 640;
  const assembleEnd =
    Math.min(islands.length * ISLAND_STAGGER_MS, 700) + RIPPLE_MS + BLOOM_MS;
  const assembling = !reduceMotion && sinceLayout < assembleEnd;
  const easeOutBack = (t: number): number => {
    const c1 = 1.3;
    return 1 + (c1 + 1) * (t - 1) ** 3 + c1 * (t - 1) ** 2;
  };
  const islandFor = (id: string): DrawnIsland | undefined => {
    const community = islandOf.get(id);
    return community == null ? undefined : islandByCommunity.get(community);
  };
  const islandBloom = (island: DrawnIsland): number =>
    reduceMotion
      ? 1
      : clamp(
          (sinceLayout - Math.min(island.order * ISLAND_STAGGER_MS, 700)) /
            (RIPPLE_MS + BLOOM_MS),
          0,
          1,
        );
  // Reduced motion keeps the arrival as a short cross-fade with no travel.
  const entrance = reduceMotion ? clamp(sinceLayout / 260, 0, 1) : 1;
  const drawnPos = new Map<string, { x: number; y: number; a: number }>();
  if (assembling) {
    for (const node of nodesRef.current) {
      if (node.x == null || node.y == null) continue;
      const island = islandFor(node.id);
      if (!island) {
        // Loose dust settles in after the land.
        const a = clamp((sinceLayout - assembleEnd * 0.6) / 300, 0, 1);
        drawnPos.set(node.id, { x: node.x, y: node.y, a });
        continue;
      }
      const reach =
        Math.hypot(node.x - island.x, node.y - island.y) /
        Math.max(1, island.radius);
      const local = clamp(
        (sinceLayout -
          Math.min(island.order * ISLAND_STAGGER_MS, 700) -
          reach * RIPPLE_MS) /
          BLOOM_MS,
        0,
        1,
      );
      const k = easeOutBack(local);
      drawnPos.set(node.id, {
        x: island.x + (node.x - island.x) * k,
        y: island.y + (node.y - island.y) * k,
        a: clamp(local * 2.4, 0, 1),
      });
    }
  }
  const posOf = (node: GraphNode): { x: number; y: number; a: number } =>
    drawnPos.get(node.id) ?? {
      x: node.x ?? 0,
      y: node.y ?? 0,
      a: entrance,
    };

  /**
   * The viewport in world coordinates. Anything wholly off screen is skipped,
   * with a margin so a bowed line whose ends are both off screen still draws
   * the part that is on.
   */
  const viewMargin = 120 / scale;
  const viewMinX = -tx / scale - viewMargin;
  const viewMaxX = (width - tx) / scale + viewMargin;
  const viewMinY = -ty / scale - viewMargin;
  const viewMaxY = (height - ty) / scale + viewMargin;
  const onScreen = (x: number, y: number, pad: number) =>
    x + pad >= viewMinX &&
    x - pad <= viewMaxX &&
    y + pad >= viewMinY &&
    y - pad <= viewMaxY;

  /**
   * Island ground: a wash of the island's hue, strongest at its core and
   * gone past its rim, so the map reads as regions before any dot. It is
   * deliberately faint (a few percent) so it does not read as a shadow; the
   * spotlit island doubles it so a hover still shows.
   */
  for (const island of islands) {
    if (!onScreen(island.x, island.y, island.radius * 1.3)) continue;
    const bloom = islandBloom(island) * entrance;
    if (bloom <= 0) continue;
    const lit = spotlight === island.community;
    const base = canvas.isDark ? 0.05 : 0.038;
    const strength = clamp(
      (lit ? base * 2.2 : base) * islandDim(island.community) * bloom,
      0,
      1,
    );
    const r = island.radius * (1.22 - 0.3 * (1 - bloom));
    const colour = islandColour(island);
    const ground = ctx.createRadialGradient(
      island.x,
      island.y,
      0,
      island.x,
      island.y,
      r,
    );
    ground.addColorStop(0, hexAlpha(colour, strength));
    ground.addColorStop(0.55, hexAlpha(colour, strength * 0.6));
    ground.addColorStop(1, hexAlpha(colour, 0));
    ctx.fillStyle = ground;
    ctx.beginPath();
    ctx.arc(island.x, island.y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  /**
   * Bridges: one arc per pair of related islands, standing in for every link
   * between them. Thickness is the count, the colour runs from one island's
   * hue to the other's, and a few points of light travel along each one so
   * the map is visibly alive without anything on it jumping.
   */
  const bridges = bridgesRef.current;
  const strongestBridge = bridges.reduce((m, b) => Math.max(m, b.links), 1);
  const bridgesIn = reduceMotion
    ? entrance
    : clamp((sinceLayout - assembleEnd * 0.7) / 600, 0, 1);
  const lightsOn = !reduceMotion && sinceLayout > assembleEnd * 0.9;
  // The assemble-in is still running: the bridges are the last to land,
  // after `assembleEnd`.
  const settling = assembling || entrance < 1 || bridgesIn < 1;
  // The load counts as input, so a fresh map shows its lights for the whole
  // window after it settles.
  if (settling) lastInputRef.current = now;
  const lightsAwake = now - lastInputRef.current < LIGHTS_REST_AFTER_MS;
  const lightsTime = lightsClock.read(now, lightsAwake);
  /**
   * The one effect with no end of its own. While a light is drawn on
   * screen and the reader is about, the frames keep coming; it is not drawn
   * under a focused dot, on a bridge the spotlight dims, under reduced
   * motion, or off screen. At rest the lights hold still on `lightsTime`.
   */
  let drewLights = false;
  if (bridgesIn > 0) {
    for (const bridge of bridges) {
      const from = islandByCommunity.get(bridge.a);
      const to = islandByCommunity.get(bridge.b);
      if (!from || !to) continue;
      const strength = Math.sqrt(bridge.links / strongestBridge);
      const lit =
        spotlight != null && (bridge.a === spotlight || bridge.b === spotlight);
      const fade = focusNode ? 0.25 : spotlight != null && !lit ? 0.18 : 1;
      const bow = 0.14 * edgeCurveSign(String(bridge.a), String(bridge.b));
      const { start, control, end } = bridgeCurve(from, to, bow);
      if (
        !onScreen(start.x, start.y, 0) &&
        !onScreen(end.x, end.y, 0) &&
        !onScreen(control.x, control.y, 0)
      )
        continue;
      const fromColour = islandColour(from);
      const toColour = islandColour(to);
      const alpha = clamp(
        (lit ? 0.8 : 0.26 + 0.3 * strength) * fade * bridgesIn,
        0,
        1,
      );
      const stroke = ctx.createLinearGradient(start.x, start.y, end.x, end.y);
      stroke.addColorStop(0, hexAlpha(fromColour, alpha));
      stroke.addColorStop(1, hexAlpha(toColour, alpha));
      ctx.strokeStyle = stroke;
      // Screen-constant weight: a bridge is a mark on the map, and it
      // should not turn into a pipe as you zoom in. Hairline to 1.5px.
      ctx.lineWidth = ((lit ? 1 : 0.6) + 0.9 * strength) / scale;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
      ctx.stroke();

      if (!lightsOn || fade < 1) continue;
      drewLights = true;
      // 1–3 lights by strength, evenly spaced, a pair's direction fixed by
      // its hash so the traffic pattern is the same every visit.
      const lights = 1 + Math.round(strength * 2);
      const period = 9000 - 3500 * strength;
      const direction = edgeCurveSign(String(bridge.b), String(bridge.a));
      const phase = ((bridge.a * 7919 + bridge.b * 104729) % 1000) / 1000;
      for (let i = 0; i < lights; i++) {
        const t = (lightsTime / period + i / lights + phase) % 1;
        const along = direction > 0 ? t : 1 - t;
        const point = bridgePoint(from, to, along, bow);
        const ends = Math.sin(Math.PI * t);
        ctx.beginPath();
        ctx.fillStyle = hexAlpha(
          along < 0.5 ? fromColour : toColour,
          clamp(0.95 * ends * bridgesIn, 0, 1),
        );
        ctx.arc(
          point.x,
          point.y,
          ((lit ? 2 : 1.5) + 0.6 * strength) / scale,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
    }
  }

  /**
   * ── Links inside the islands ─────────────────────────────────────────────
   *
   * Choose the edges first, then decide how hard to draw them: strongest
   * first, at least one END on screen, stop at the viewport's ink budget.
   * Between-island links are not drawn one by one at rest - the bridges
   * above carry them - except the bounded "surprising" pairs the brain map
   * flags, and every link of the node you are pointing at, because "what is
   * this connected to" is then the entire question.
   */
  const edgeBudget = focusNode
    ? linksRef.current.length
    : edgeInkBudget(width, height);
  const chosen: GraphLink[] = [];
  for (const index of linksByStrength) {
    if (chosen.length >= edgeBudget) break;
    const link = linksRef.current[index];
    if (!link) continue;
    const source = link.source as GraphNode;
    const target = link.target as GraphNode;
    if (
      source?.x == null ||
      source.y == null ||
      target?.x == null ||
      target.y == null
    )
      continue;
    const sourceIsland = islandOf.get(source.id);
    const sameIsland =
      sourceIsland != null && sourceIsland === islandOf.get(target.id);
    if (!sameIsland) {
      const ownLink =
        focusNode != null &&
        (source.id === focusNode.id || target.id === focusNode.id);
      const key =
        source.id < target.id
          ? `${source.id}|${target.id}`
          : `${target.id}|${source.id}`;
      if (!ownLink && !(focusNode == null && surpriseEdgeKeys.has(key)))
        continue;
    }
    if (!onScreen(source.x, source.y, 0) && !onScreen(target.x, target.y, 0))
      continue;
    chosen.push(link);
  }

  // Keyed to what will actually be DRAWN, not to what exists - otherwise
  // the budget and the alpha each thin the field independently.
  const edgeAlpha = edgeDensityAlpha(chosen.length);

  for (const link of chosen) {
    const source = link.source as GraphNode;
    const target = link.target as GraphNode;
    const s = posOf(source);
    const t = posOf(target);
    const appear = Math.min(s.a, t.a) ** 2;
    if (appear <= 0.01) continue;

    const bothHit =
      highlightedIds.size > 0 &&
      highlightedIds.has(source.id) &&
      highlightedIds.has(target.id);
    const key =
      source.id < target.id
        ? `${source.id}|${target.id}`
        : `${target.id}|${source.id}`;
    const isSurprise = highlightedIds.size === 0 && surpriseEdgeKeys.has(key);
    const island = islandFor(source.id);

    // The focus highlight is capped too: pointing at a hub with sixty
    // links must not turn the middle of the canvas solid.
    ctx.globalAlpha =
      (bothHit ? 0.75 : isSurprise ? 0.85 : edgeAlpha) *
      appear *
      islandDim(islandOf.get(source.id));
    ctx.strokeStyle = bothHit
      ? canvas.edgeHighlight
      : highlightedIds.size > 0
        ? canvas.edgeDim
        : isSurprise
          ? canvas.isDark
            ? SURPRISE_EDGE
            : SURPRISE_EDGE_LIGHT
          : island
            ? // An island's own web wears its hue, faintly, so each
              // island reads as one object rather than dots on grey string.
              hexAlpha(islandColour(island), canvas.isDark ? 0.34 : 0.42)
            : canvas.edgeDefault;
    ctx.lineWidth = bothHit
      ? 1.1
      : isSurprise
        ? 1
        : clamp(0.4 + link.weight * 0.4, 0.4, 1.1);

    // A slight, stable bow: straight chords between two dense regions stack
    // into moiré bands; bowed ones stay individually legible.
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const length = Math.hypot(dx, dy);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    if (length > 1) {
      const bow = edgeCurveOffset(length) * edgeCurveSign(source.id, target.id);
      ctx.quadraticCurveTo(
        (s.x + t.x) / 2 - (dy / length) * bow,
        (s.y + t.y) / 2 + (dx / length) * bow,
        t.x,
        t.y,
      );
    } else {
      ctx.lineTo(t.x, t.y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Dots stop growing past ~125% zoom - see `radiusZoomDamping`. Applied to
  // the WORLD radius here, and to the hit target in `findNodeAtPosition`, off
  // the same helper so the two cannot drift.
  const radiusDamping = radiusZoomDamping(scale);

  for (const node of nodesRef.current) {
    if (node.x == null || node.y == null) continue;
    const pos = posOf(node);
    if (pos.a <= 0.01) continue;
    if (!onScreen(pos.x, pos.y, node.radius * radiusDamping + 40)) continue;

    const isHovered = hoveredNode?.id === node.id;
    const isSelected = selectedNode?.id === node.id;
    const isHighlighted = highlightedIds.has(node.id);
    const isSearchMatch =
      searchQuery.length > 0 && filteredAtomIds.has(node.id);
    const isDimmed =
      (highlightedIds.size > 0 && !isHighlighted) ||
      (searchQuery.length > 0 && !isSearchMatch);

    const focus = isHovered || isSelected || isSearchMatch;
    const drawn = node.radius * radiusDamping;
    const r = isHovered || isSelected ? drawn + 1.5 / scale : drawn;

    // Depth off `sizePct`, the node's rank in the degree distribution -
    // the hubs at full strength, the long tail a step back.
    const depthAlpha =
      canvas.depthFloor + node.sizePct * (1 - canvas.depthFloor);
    // An atom wears its ISLAND's hue, so where a dot sits and what colour
    // it is can never disagree. A linked PR or Figma node is not an atom and
    // stays neutral wherever its links place it.
    const island = node.atom ? islandFor(node.id) : undefined;
    const baseColor = communityMode
      ? island
        ? islandColour(island)
        : communityColor(undefined, canvas.isDark)
      : (canvas.nodePalette[node.nodeType] ?? node.fill);
    const fill = isDimmed
      ? hexAlpha(canvas.nodeMuted, 0.12)
      : focus
        ? baseColor
        : hexAlpha(baseColor, depthAlpha);

    // A dot on paper is ink, and ink does not glow: nothing is drawn under a
    // node (the shadow behind them was rejected).
    ctx.globalAlpha = pos.a * islandDim(islandOf.get(node.id));
    ctx.beginPath();
    ctx.fillStyle = fill;
    ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
    ctx.fill();

    if (canvas.nodeHalo && !isDimmed) {
      ctx.beginPath();
      ctx.strokeStyle = canvas.nodeHalo;
      ctx.lineWidth = 1;
      ctx.arc(pos.x, pos.y, r + 0.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (focus) {
      ctx.beginPath();
      ctx.strokeStyle = hexAlpha(baseColor, 0.25);
      ctx.lineWidth = 2;
      ctx.arc(pos.x, pos.y, r + 3, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.strokeStyle = canvas.ring;
      ctx.lineWidth = 1;
      ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  /**
   * The label pass. Semantic zoom: the map names its islands, and the
   * islands name their atoms only once you are close enough to read them
   * (hubs first). Every label claims its rectangle of screen space, and
   * anything that would overlap a claim is skipped. Order is the design:
   * island names, then focus, then hubs.
   */
  const reserver = createLabelReserver();

  const ISLAND_FONT_PX = 12;
  const ISLAND_LINE_PX = 16;
  for (const island of islands) {
    if (island.nodeIds.length < 3 || !island.name) continue;
    const appear = clamp((islandBloom(island) - 0.55) / 0.45, 0, 1);
    if (appear <= 0.02) continue;
    const lit = spotlight === island.community;
    const anchorY = island.y - island.radius - 8 / scale;
    if (!onScreen(island.x, anchorY, 200 / scale)) continue;

    ctx.font = `600 ${ISLAND_FONT_PX / scale}px Inter, system-ui, sans-serif`;
    const nameWidth = ctx.measureText(island.name).width;
    const count = island.nodeIds.length.toLocaleString();
    ctx.font = `500 ${(ISLAND_FONT_PX - 1) / scale}px Inter, system-ui, sans-serif`;
    const countWidth = ctx.measureText(count).width;
    const dot = 3.5 / scale;
    const gap = 6 / scale;
    const total = dot * 2 + gap + nameWidth + gap + countWidth;
    const left = island.x - total / 2;

    const reserved = reserver.tryReserve({
      x: left * scale + tx - 4,
      y: (anchorY - ISLAND_LINE_PX / scale) * scale + ty,
      width: total * scale + 8,
      height: ISLAND_LINE_PX + 2,
    });
    if (!reserved) continue;

    ctx.globalAlpha = appear * (lit ? 1 : islandDim(island.community));
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.beginPath();
    ctx.fillStyle = islandColour(island);
    ctx.arc(left + dot, anchorY - 4.5 / scale, dot, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = `600 ${ISLAND_FONT_PX / scale}px Inter, system-ui, sans-serif`;
    ctx.lineWidth = 3 / scale;
    ctx.lineJoin = "round";
    ctx.strokeStyle = canvas.background;
    const nameX = left + dot * 2 + gap;
    ctx.strokeText(island.name, nameX, anchorY);
    ctx.fillStyle = canvas.islandLabel;
    ctx.fillText(island.name, nameX, anchorY);

    ctx.font = `500 ${(ISLAND_FONT_PX - 1) / scale}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = canvas.textLabel;
    ctx.fillText(count, nameX + nameWidth + gap, anchorY);
  }
  ctx.globalAlpha = 1;

  const LABEL_FONT_PX = 10.5;
  const LABEL_LINE_PX = 13;
  ctx.font = `${LABEL_FONT_PX / scale}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const budget = labelBudget(width, height);

  const drawLabel = (node: GraphNode, opacity: number): void => {
    if (node.x == null || node.y == null || !node.label) return;
    const pos = posOf(node);
    const gap = node.radius * radiusDamping + 5 / scale;
    // Measured in world units (the font is scaled), reserved in screen units
    // collision is about pixels the reader sees, not about world geometry.
    const worldWidth = ctx.measureText(node.label).width;
    const reserved = reserver.tryReserve({
      x: (pos.x - worldWidth / 2) * scale + tx - 2,
      y: (pos.y + gap) * scale + ty,
      width: worldWidth * scale + 4,
      height: LABEL_LINE_PX,
    });
    if (!reserved) return;

    ctx.globalAlpha = opacity * pos.a;
    // A halo of the field's own colour, so a label crossing a link stays
    // crisp without a plate drawn behind it.
    ctx.lineWidth = 3 / scale;
    ctx.strokeStyle = canvas.background;
    ctx.lineJoin = "round";
    ctx.strokeText(node.label, pos.x, pos.y + gap);
    ctx.fillStyle = canvas.textLabel;
    ctx.fillText(node.label, pos.x, pos.y + gap);
    ctx.globalAlpha = 1;
  };

  if (focusNode) drawLabel(focusNode, 1);
  if (searchQuery.length > 0) {
    for (const node of labelOrderRef.current) {
      if (filteredAtomIds.has(node.id)) drawLabel(node, 1);
    }
  }

  // A lit island names its top few atoms at any zoom - the answer to
  // "what is in here" should not need a scroll wheel.
  if (spotlight != null) {
    const island = islandByCommunity.get(spotlight);
    for (const id of island?.nodeIds.slice(0, 5) ?? []) {
      const node = nodeById.get(id);
      const live = nodesRef.current.find((n) => n.id === node?.id);
      if (live) drawLabel(live, 1);
    }
  }

  if (highlightedIds.size === 0 && searchQuery.length === 0) {
    for (const node of labelOrderRef.current) {
      if (reserver.count >= budget) break;
      if (node.sizePct < MIN_LABELLED_PERCENTILE) break;
      // Hubs appear from ~90% zoom and the middle from ~140%: at the opening
      // zoom the island names carry the map.
      const appearAt = 1.95 - node.sizePct * 1.05;
      const opacity = clamp((scale - appearAt) / 0.35, 0, 1);
      if (opacity <= 0.02) continue;
      drawLabel(node, opacity * islandDim(islandOf.get(node.id)));
    }
  }

  ctx.restore();

  // 4. The top edge, dissolved into the breadcrumb bar - back in screen space
  //    (`restore()` returns us to the DPR scale, not to raw device pixels), so
  //    the band stays pinned to the viewport while the graph pans under it.
  const fadeHeight = Math.min(TOP_FADE_MAX_PX, height * 0.24);
  const topFade = ctx.createLinearGradient(0, 0, 0, fadeHeight);
  for (const [stop, alpha] of TOP_FADE_STOPS) {
    topFade.addColorStop(stop, hexAlpha(canvas.chrome, alpha));
  }
  ctx.fillStyle = topFade;
  ctx.fillRect(0, 0, width, fadeHeight);
  ctx.restore();

  // Something is now on the canvas - see `hasFirstFrame` above. Guarded by a
  // ref so this is one state write on the first frame, not one per frame.
  if (!firstFrameRef.current) {
    firstFrameRef.current = true;
    setHasFirstFrame(true);
  }

  // A hidden tab gets no frames anyway; this stops the lights from booking
  // one, and `visibilitychange` below books it again on the way back.
  return (
    settling ||
    (drewLights && lightsAwake && document.visibilityState === "visible")
  );
}
