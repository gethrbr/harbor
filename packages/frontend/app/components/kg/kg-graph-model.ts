// The graph view's nodes, islands and gestures, and the small helpers its panels use.
import {
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";

import { type KgAtom } from "@/lib/api/kg";
import { rulePath } from "@/lib/constants/routes";
import { STORED_FACT_ATOM_TYPE, STORED_FACT_ID_KEY } from "@/lib/stored-values";

import { type Bridge, type Island } from "./graph-islands";
import { type NodeType } from "./kg-graph-theme";

export interface GraphNode extends SimulationNodeDatum {
  id: string;
  atom: KgAtom | null;
  nodeType: NodeType;
  label: string;
  radius: number;
  /** Degree in the web ACTUALLY drawn - after collapse, dedupe and filtering. */
  degree: number;
  /**
   * Where this node sits in the graph's degree distribution, 0 → 1.
   *
   * Carried on the node so radius, depth alpha and label eligibility, which
   * all read it each frame, agree.
   */
  sizePct: number;
  fill: string;
  /**
   * Where the island layout put this node, in world units - the point it
   * springs back to after a drag.
   *
   * Absolute, not an offset from the viewport's centre. The archipelago
   * is laid out around the world origin and the camera frames it, so a window
   * resize moves the camera and never the islands.
   */
  homeX?: number;
  homeY?: number;
}

/**
 * An island as the canvas draws it: the layout's disc plus what it is called
 * and which colour it wears.
 */
export interface DrawnIsland extends Island {
  /** The brain map's label, or its most-connected person's title. */
  name: string;
  /** Position in the size-ordered cluster list, which picks its colour. */
  rank: number | undefined;
  /** Order it assembles in on load, 0 first. */
  order: number;
}

/** The islands as last laid out, and which island each node lives on. */
export interface Archipelago {
  islands: readonly DrawnIsland[];
  islandOf: ReadonlyMap<string, number>;
  bridges: readonly Bridge[];
}

export const NO_ARCHIPELAGO: Archipelago = {
  islands: [],
  islandOf: new Map(),
  bridges: [],
};

/** One press on the canvas, from pointer-down until it lifts. */
export interface Gesture {
  mode: "idle" | "pendingNode" | "dragNode" | "pan" | "pinch";
  node: GraphNode | null;
  startX: number;
  startY: number;
  moved: boolean;
  /** A finger, not a mouse or a pen. */
  touch: boolean;
  /** The node's centre minus the grab point, in world units. */
  grabX: number;
  grabY: number;
}

export const IDLE_GESTURE: Gesture = {
  mode: "idle",
  node: null,
  startX: 0,
  startY: 0,
  moved: false,
  touch: false,
  grabX: 0,
  grabY: 0,
};

/** Let go of a node mid-drag, so it springs home rather than staying pinned. */
export function releaseDraggedNode(
  gesture: Gesture,
  simulation: Simulation<GraphNode, GraphLink> | null,
): void {
  if (gesture.mode !== "dragNode" || !gesture.node) return;
  gesture.node.fx = null;
  gesture.node.fy = null;
  simulation?.alphaTarget(0);
}

/** The first two pointers down: how far apart, and their midpoint on the canvas. */
export function readPinch(
  pointers: ReadonlyMap<number, { x: number; y: number }>,
  rect: DOMRect,
): { distance: number; midX: number; midY: number } | null {
  const [a, b] = [...pointers.values()];
  if (!a || !b) return null;
  return {
    distance: Math.hypot(a.x - b.x, a.y - b.y),
    midX: (a.x + b.x) / 2 - rect.left,
    midY: (a.y + b.y) / 2 - rect.top,
  };
}

/**
 * How far a finger travels (squared, screen px) before a press is a drag
 * rather than a tap. A fingertip wobbles as it lifts, so it gets 8px where a
 * mouse gets the 4px in `DRAG_THRESHOLD_SQ`.
 */
export const TOUCH_SLOP_SQ = 64;
/** A fingertip's hit slop around a dot, in screen px. A mouse gets 7. */
export const TOUCH_HIT_SLOP = 12;
/**
 * The share of the canvas a phone's bottom sheet leaves visible above it. The
 * sheet rises up to 70vh, so a move made for a card frames into the top 40%.
 */
export const PHONE_VISIBLE_SHARE = 0.4;
/** The lights would run forever; a map nobody is using should cost nothing. */
export const LIGHTS_REST_AFTER_MS = 10_000;

/** Rows under "Clusters" in the panel, largest island first. */
export const PANEL_CLUSTER_ROWS = 8;
/** Rows under an island card's "Leans on"; its header line has the full count. */
export const ISLAND_CARD_LINK_ROWS = 6;

export interface GraphLink extends SimulationLinkDatum<GraphNode> {
  type: string;
  weight: number;
}

/**
 * Dot sizing comes from a scale over this graph's own degree distribution
 * (`createRadiusScale`), counting the degree of the web actually on screen.
 * Its ceiling is `radiusScale.max`, which shrinks as the graph grows; see
 * `graph-metrics.ts`. Only nodes above this size percentile are offered a label.
 */
export const MIN_LABELLED_PERCENTILE = 0.55;

export function parseExternalEdgeTarget(
  targetId: string,
): { type: "pr" | "figma"; label: string } | null {
  if (targetId.startsWith("pr:")) {
    const match = targetId.match(/pr:([^/]+)\/([^#]+)#(\d+)/);
    if (match) return { type: "pr", label: `${match[2]}#${match[3]}` };
    return { type: "pr", label: targetId.slice(3) };
  }
  if (targetId.startsWith("figma:")) {
    const parts = targetId.slice(6).split(":");
    return { type: "figma", label: parts[0]?.slice(0, 8) ?? "design" };
  }
  return null;
}

export function getExternalUrl(
  nodeId: string,
  nodeType: "pr" | "figma",
): string | null {
  if (nodeType === "pr") {
    const match = nodeId.match(/pr:([^/]+)\/([^#]+)#(\d+)/);
    if (match)
      return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`;
    return null;
  }
  if (nodeType === "figma") {
    const parts = nodeId.slice(6).split(":");
    const fileKey = parts[0];
    const nodeIdPart = parts[1];
    if (!fileKey) return null;
    if (nodeIdPart && nodeIdPart !== "null")
      return `https://www.figma.com/file/${fileKey}?node-id=${encodeURIComponent(nodeIdPart)}`;
    return `https://www.figma.com/file/${fileKey}`;
  }
  return null;
}

/** "3m ago" - the panel's freshness stamp. PG is the source of truth for the
 *  manifest, so this is the most-recent atom write, not a refresh time. */
export function formatRelative(iso: string | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown";
  const mins = Math.round((Date.now() - d.getTime()) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * The tags worth showing a person. A scope tag carries an opaque id (a cuid)
 * that this surface cannot resolve to a name, so it is dropped; `/knowledge`
 * shows scope resolved. Namespaced tags that carry a word (`kind:gotcha`)
 * stay.
 */
const OPAQUE_ID = /:[a-z0-9]{20,}$/i;

export function readableTags(tags: readonly string[]): string[] {
  return tags.filter((tag) => !OPAQUE_ID.test(tag));
}

export function truncateBody(text: string, max = 50): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}...`;
}

// Maps a Convention/Fact atom to Harbor's rules (`/library`) + `?edit=<id>`
// so the graph can deep-link the user straight into the detail drawer. Returns
// null for atom types without a kind-page surface (tasks, docs, run-outcomes,
// memory chunks, etc.).
export function getKindPageLink(
  atom: KgAtom,
): { to: string; label: string } | null {
  if (atom.type === "convention" && atom.conventionId)
    return {
      to: rulePath(atom.conventionId),
      label: "Open in Harbor's rules",
    };
  if (atom.type === STORED_FACT_ATOM_TYPE && atom[STORED_FACT_ID_KEY])
    return {
      to: rulePath(atom[STORED_FACT_ID_KEY]),
      label: "Open in Harbor's rules",
    };
  return null;
}
