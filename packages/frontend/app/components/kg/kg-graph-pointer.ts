// What a press, a drag and a pinch on the graph canvas do.
import { type RefObject, type Dispatch, type SetStateAction } from "react";

import { type Simulation } from "d3-force";

import { clamp } from "./graph-metrics";
import {
  type Gesture,
  type GraphNode,
  type GraphLink,
  readPinch,
  releaseDraggedNode,
  IDLE_GESTURE,
  TOUCH_HIT_SLOP,
  type DrawnIsland,
  TOUCH_SLOP_SQ,
} from "./kg-graph-model";

export interface PointerPressScene {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly pointersRef: RefObject<Map<number, { x: number; y: number }>>;
  readonly flightRef: RefObject<number>;
  readonly gestureRef: RefObject<Gesture>;
  readonly simulationRef: RefObject<Simulation<GraphNode, GraphLink> | null>;
  readonly pinchRef: RefObject<{
    distance: number;
    midX: number;
    midY: number;
    transform: { x: number; y: number; scale: number };
  } | null>;
  readonly transformRef: RefObject<{ x: number; y: number; scale: number }>;
  readonly findNodeAtPosition: (
    x: number,
    y: number,
    slopPx?: number,
  ) => GraphNode | null;
  readonly screenToWorld: (sx: number, sy: number) => { x: number; y: number };
  readonly lastMouseRef: RefObject<{ x: number; y: number }>;
}

export function pressPointer(
  scene: PointerPressScene,
  e: React.PointerEvent<HTMLCanvasElement>,
) {
  const {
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
  } = scene;
  const rect = canvasRef.current?.getBoundingClientRect();
  if (!rect) return;
  // Every move of this pointer comes here until it lifts, even off the
  // canvas or over the chrome floating on it.
  e.currentTarget.setPointerCapture(e.pointerId);
  // Only fingers pinch. A mouse or a pen is alone in its gesture, so a
  // touch whose lift was never delivered cannot turn a click into a pinch.
  if (e.pointerType !== "touch") pointersRef.current.clear();
  pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  // Grabbing the canvas takes the camera back from any flight in progress.
  cancelAnimationFrame(flightRef.current);

  // A second finger turns whatever the first was doing into a pinch: a
  // node it was dragging goes home, and nothing selects on release.
  if (pointersRef.current.size >= 2) {
    const pinch = readPinch(pointersRef.current, rect);
    releaseDraggedNode(gestureRef.current, simulationRef.current);
    gestureRef.current = {
      ...IDLE_GESTURE,
      mode: "pinch",
      moved: true,
      touch: true,
    };
    pinchRef.current = pinch
      ? { ...pinch, transform: transformRef.current }
      : null;
    return;
  }

  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const touch = e.pointerType === "touch";
  const node = findNodeAtPosition(x, y, touch ? TOUCH_HIT_SLOP : undefined);

  // Record the press but do not pin or reheat yet: it is a click or a
  // drag only once the pointer moves (or does not).
  if (node) {
    const wp = screenToWorld(x, y);
    gestureRef.current = {
      mode: "pendingNode",
      node,
      startX: x,
      startY: y,
      moved: false,
      touch,
      // A mouse drags the node by its centre.
      grabX: touch ? (node.x ?? wp.x) - wp.x : 0,
      grabY: touch ? (node.y ?? wp.y) - wp.y : 0,
    };
  } else {
    gestureRef.current = {
      ...IDLE_GESTURE,
      mode: "pan",
      startX: x,
      startY: y,
      touch,
    };
    lastMouseRef.current = { x: e.clientX, y: e.clientY };
    if (canvasRef.current) canvasRef.current.style.cursor = "grabbing";
  }
}

export interface PointerMoveScene {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly pointersRef: RefObject<Map<number, { x: number; y: number }>>;
  readonly gestureRef: RefObject<Gesture>;
  readonly pinchRef: RefObject<{
    distance: number;
    midX: number;
    midY: number;
    transform: { x: number; y: number; scale: number };
  } | null>;
  readonly setTransform: Dispatch<
    SetStateAction<{ x: number; y: number; scale: number }>
  >;
  readonly DRAG_THRESHOLD_SQ: 16;
  readonly simulationRef: RefObject<Simulation<GraphNode, GraphLink> | null>;
  readonly screenToWorld: (sx: number, sy: number) => { x: number; y: number };
  readonly lastMouseRef: RefObject<{ x: number; y: number }>;
  readonly findNodeAtPosition: (
    x: number,
    y: number,
    slopPx?: number,
  ) => GraphNode | null;
  readonly setHoveredNode: Dispatch<SetStateAction<GraphNode | null>>;
  readonly findIslandAtPosition: (x: number, y: number) => DrawnIsland | null;
  readonly setHoveredIsland: Dispatch<SetStateAction<number | null>>;
}

export function movePointer(
  scene: PointerMoveScene,
  e: React.PointerEvent<HTMLCanvasElement>,
) {
  const {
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
  } = scene;
  const rect = canvasRef.current?.getBoundingClientRect();
  if (!rect) return;
  if (pointersRef.current.has(e.pointerId)) {
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const g = gestureRef.current;

  // Two fingers: the zoom follows their spread and the map follows their
  // midpoint, both 1:1 from where the pinch began, so the point under
  // the fingers stays under them.
  if (g.mode === "pinch") {
    const start = pinchRef.current;
    const now = readPinch(pointersRef.current, rect);
    if (!start || !now) return;
    const scale = clamp(
      start.transform.scale * (now.distance / Math.max(1, start.distance)),
      0.1,
      4,
    );
    const wx = (start.midX - start.transform.x) / start.transform.scale;
    const wy = (start.midY - start.transform.y) / start.transform.scale;
    setTransform({
      x: now.midX - wx * scale,
      y: now.midY - wy * scale,
      scale,
    });
    return;
  }

  if (g.mode === "pendingNode" || g.mode === "dragNode") {
    // Promote a press to a drag only once it moves past the threshold, and
    // only then gently warm the sim so neighbours drift along.
    if (g.mode === "pendingNode") {
      const dx = x - g.startX;
      const dy = y - g.startY;
      if (dx * dx + dy * dy > (g.touch ? TOUCH_SLOP_SQ : DRAG_THRESHOLD_SQ)) {
        g.mode = "dragNode";
        g.moved = true;
        simulationRef.current?.alphaTarget(0.12).restart();
      }
    }
    if (g.mode === "dragNode" && g.node) {
      const wp = screenToWorld(x, y);
      g.node.fx = wp.x + g.grabX;
      g.node.fy = wp.y + g.grabY;
    }
    return;
  }

  if (g.mode === "pan") {
    // A mouse pan counts as moved on its first pixel. A finger counts
    // only past its slop, so a tap that wobbles is still a tap; the map
    // tracks it from the first pixel either way.
    if (!g.touch || (x - g.startX) ** 2 + (y - g.startY) ** 2 > TOUCH_SLOP_SQ) {
      g.moved = true;
    }
    const dx = e.clientX - lastMouseRef.current.x;
    const dy = e.clientY - lastMouseRef.current.y;
    lastMouseRef.current = { x: e.clientX, y: e.clientY };
    setTransform((t) => ({ ...t, x: t.x + dx, y: t.y + dy }));
    return;
  }

  // A finger has no hover: only a mouse or a pen lights what it is over.
  if (e.pointerType === "touch") return;
  const node = findNodeAtPosition(x, y);
  setHoveredNode(node);
  const island = node ? null : findIslandAtPosition(x, y);
  setHoveredIsland(island?.community ?? null);
  if (canvasRef.current)
    canvasRef.current.style.cursor = node || island ? "pointer" : "grab";
}
