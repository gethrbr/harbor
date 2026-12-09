// The Graph, drawn the way Obsidian's graph view looks: thousands of tiny dots
// in organic clumps, hairline lines, the whole thing filling the canvas. The
// layout settles offscreen, a slice of ticks per frame, then stands still, so a
// click lands where you aimed; dragging a dot moves that dot only. Pan and zoom
// glide; hover lights a dot and its neighbours; names show as you zoom in.
// The model is `rule-graph.ts`; this file only draws it and reports clicks.

import { useEffect, useRef } from "react";

import {
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";

import { EVERYWHERE_PLACE } from "./copies";
import type {
  GraphLink,
  GraphNode,
  GraphNodeKind,
  RuleGraph,
} from "./rule-graph";

/**
 * Each project's colour, by its place in the legend (Obsidian's groups). No
 * amber, orange, yellow or red: amber says two rules disagree, red deletes.
 */
export const GROUP_HUES = [
  "hsl(210 80% 66%)",
  "hsl(152 52% 56%)",
  "hsl(280 55% 72%)",
  "hsl(340 62% 72%)",
  "hsl(186 60% 56%)",
  "hsl(240 60% 74%)",
  "hsl(100 45% 58%)",
  "hsl(310 45% 66%)",
  "hsl(170 40% 70%)",
  "hsl(225 35% 80%)",
] as const;
/** What every project gets is neutral. */
export const EVERYWHERE_COLOUR = "hsl(0 0% 78%)";
/** Notes from folders that are none of your projects: a quieter grey. */
export const ELSEWHERE_COLOUR = "hsl(0 0% 52%)";

export function groupColour(hue: number): string {
  if (hue === -2) return ELSEWHERE_COLOUR;
  return hue < 0 ? EVERYWHERE_COLOUR : GROUP_HUES[hue % GROUP_HUES.length]!;
}

interface SimNode extends SimulationNodeDatum {
  node: GraphNode;
  r: number;
  colour: string;
}
interface SimLink extends SimulationLinkDatum<SimNode> {
  link: GraphLink;
  source: SimNode;
  target: SimNode;
}

export interface RuleGraphCanvasProps {
  graph: RuleGraph;
  /** The dot the rule pane is open on. */
  selected: string | null;
  /** Dots to light, from the search; empty lights them all. */
  matches: ReadonlySet<string>;
  /** 0 to 1: how hard lines pull. */
  linkStrength?: number;
  onPickNode: (node: GraphNode | null) => void;
  /** A line between two places was clicked. */
  onPickLink?: (link: GraphLink) => void;
  /** The small graph in the rule pane: names always on. */
  compact?: boolean;
  /** Colour each dot by its project. Off, every dot is one grey, as Obsidian draws a vault. */
  colourByProject?: boolean;
  /** For tests and the screen reader: what the drawing shows. */
  label: string;
}

/** Holders: a file, a MEMORY.md, a plugin. They sit a little larger, as rings. */
const HOLDER: ReadonlySet<GraphNodeKind> = new Set(["file", "index", "plugin"]);

/** Tiny dots that grow a little with their lines, as Obsidian's do. */
export function radiusOf(node: GraphNode): number {
  const grow = Math.sqrt(node.degree);
  if (node.kind === "project") return Math.min(7, 4 + grow * 0.15);
  if (HOLDER.has(node.kind)) return Math.min(5, 2.5 + grow * 0.15);
  return Math.min(3, 1.6 + grow * 0.4);
}

/** Obsidian's one dot colour, and the brighter one for a project. */
const DOT_GREY = "hsl(0 0% 62%)";
const HUB_GREY = "hsl(0 0% 86%)";

/** About how wide a group of this many tiny dots packs. */
const spreadOf = (size: number): number => 10 + Math.sqrt(size) * 4.2;

interface Anchor {
  x: number;
  y: number;
  /** How far its dots spread from it. */
  spread: number;
}

/**
 * Where each group gathers: All projects in the middle, projects on a ring
 * round it. Each project gets an arc as wide as its group, so two groups sit
 * close but never on each other.
 */
export function anchors(graph: RuleGraph): Map<string, Anchor> {
  const projects = graph.groups.filter((g) => g.id !== EVERYWHERE_PLACE);
  const middle = graph.groups.find((g) => g.id === EVERYWHERE_PLACE);
  const centre = middle ? spreadOf(middle.size) : 0;
  const out = new Map<string, Anchor>();
  out.set(EVERYWHERE_PLACE, { x: 0, y: 0, spread: centre });
  if (projects.length === 0) return out;
  const gap = 16;
  const widths = projects.map((g) => spreadOf(g.size) * 2 + gap);
  const around = widths.reduce((sum, w) => sum + w, 0);
  const widest = Math.max(...projects.map((g) => spreadOf(g.size)));
  const ring =
    projects.length === 1
      ? centre > 0
        ? centre + widest + gap
        : 0
      : Math.max(centre + widest + gap, around / (Math.PI * 2));
  let angle = -Math.PI / 2;
  projects.forEach((group, at) => {
    const half = (widths[at] / around) * Math.PI;
    angle += half;
    out.set(group.id, {
      x: Math.cos(angle) * ring,
      y: Math.sin(angle) * ring,
      spread: spreadOf(group.size),
    });
    angle += half;
  });
  return out;
}

/** Ms of layout per frame while it settles, so the page never locks up. */
const TICK_BUDGET_MS = 12;
/** Below this many dots the layout settles at once, before the first frame. */
const SETTLE_AT_ONCE = 300;
/** How far in to zoom before every dot shows its name. */
const ZOOM_FOR_NAMES = 2.2;
/** At most this many names a frame, so a zoomed-in vault stays quick. */
const MAX_NAMES = 400;
/** A file or MEMORY.md holding this many dots is named at any zoom. */
const BIG_HOLDER = 40;
const NAME_FONT = "11px Inter, ui-sans-serif, system-ui, sans-serif";
const PROJECT_FONT = "600 12px Inter, ui-sans-serif, system-ui, sans-serif";

const clip = (words: string): string =>
  words.length > 32 ? `${words.slice(0, 31)}…` : words;

interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const overlaps = (a: LabelBox, b: LabelBox): boolean =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** A steady number from 0 to 1 for an id, so the same graph lays out the same way. */
function jitter(id: string): number {
  let h = 2166136261;
  for (let at = 0; at < id.length; at++) {
    h ^= id.charCodeAt(at);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * How long a line wants to be: short inside a clump, long between projects. A
 * holder's lines vary a little, so hundreds of notes round one MEMORY.md make a
 * soft cloud, not a packed disc.
 */
function lengthOf(l: SimLink): number {
  if (l.link.places) return 120;
  if (l.link.kind !== "part") return 30;
  const hub =
    l.target.node.kind === "project" || l.source.node.kind === "project";
  const holder = l.target.node.kind === "project" ? l.source : l.target;
  if (hub && HOLDER.has(holder.node.kind))
    return 40 + Math.sqrt(holder.node.degree) * 3;
  // A little give per line, so a big star is a soft cloud, never a ring.
  return (hub ? 26 : 18) + jitter(l.link.id) * 14;
}

/** A token as a canvas colour. */
function token(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return value ? `hsl(${value})` : fallback;
}

export function RuleGraphCanvas({
  graph,
  selected,
  matches,
  linkStrength = 0.5,
  onPickNode,
  onPickLink,
  compact = false,
  colourByProject = false,
  label,
}: RuleGraphCanvasProps): React.ReactElement {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // Everything the frame reads lives in one ref, so a re-render never restarts the layout.
  const live = useRef({
    selected,
    matches,
    onPickNode,
    onPickLink,
    hover: null as SimNode | null,
    /** A file, MEMORY.md or plugin clicked: it and what it holds stay lit. */
    pinned: null as SimNode | null,
    requestDraw: () => {},
  });
  live.current.selected = selected;
  live.current.matches = matches;
  live.current.onPickNode = onPickNode;
  live.current.onPickLink = onPickLink;

  useEffect(() => {
    live.current.requestDraw();
  }, [selected, matches]);

  useEffect(() => {
    const state = live.current;
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const colours = {
      line: token("--text-tertiary", "hsl(0 0% 55%)"),
      text: token("--text-secondary", "hsl(0 0% 75%)"),
      ring: token("--text-primary", "hsl(0 0% 95%)"),
      warn: token("--status-warning", "hsl(38 92% 55%)"),
      ground: token("--background", "hsl(0 0% 7%)"),
    };
    const hues = new Map(graph.groups.map((g) => [g.id, groupColour(g.hue)]));
    const nodes: SimNode[] = graph.nodes.map((node) => ({
      node,
      r: radiusOf(node),
      colour: colourByProject
        ? (hues.get(node.group) ?? EVERYWHERE_COLOUR)
        : node.kind === "project"
          ? HUB_GREY
          : DOT_GREY,
    }));
    const byId = new Map(nodes.map((n) => [n.node.id, n]));
    const links: SimLink[] = graph.links.flatMap((link) => {
      const source = byId.get(link.source);
      const target = byId.get(link.target);
      return source && target ? [{ link, source, target }] : [];
    });
    const neighbours = new Map<string, Set<string>>();
    for (const { source, target } of links) {
      neighbours.set(
        source.node.id,
        (neighbours.get(source.node.id) ?? new Set()).add(target.node.id),
      );
      neighbours.set(
        target.node.id,
        (neighbours.get(target.node.id) ?? new Set()).add(source.node.id),
      );
    }
    const degreeOf = (n: SimNode): number =>
      Math.max(1, neighbours.get(n.node.id)?.size ?? 0);

    // Start each dot scattered in a disc round its group's place, so nothing starts in a row.
    const at = anchors(graph);
    const homeOf = (n: SimNode): Anchor =>
      at.get(n.node.group) ?? { x: 0, y: 0, spread: 0 };
    for (const n of nodes) {
      const home = homeOf(n);
      const turn = Math.random() * Math.PI * 2;
      const out = Math.sqrt(Math.random()) * Math.max(12, home.spread);
      n.x = home.x + Math.cos(turn) * out;
      n.y = home.y + Math.sin(turn) * out;
    }
    // Hubs hold their place on the ring; the rest follow their lines into clumps.
    // A dot with no lines stays by its project.
    const pullOf = (n: SimNode): number => {
      if (compact) return 0.02;
      if (n.node.kind === "project") return 0.08;
      // A dot with no lines floats near the edge, as Obsidian's orphans do.
      if ((neighbours.get(n.node.id)?.size ?? 0) === 0) return 0.12;
      return 0.05;
    };
    const pullOfLink = (l: SimLink): number => {
      if (l.link.places) return 0.0005 + linkStrength * 0.002;
      // d3's own: a dot with many lines is pulled less by each, so hubs stay put.
      const base = 1 / Math.min(degreeOf(l.source), degreeOf(l.target));
      return base * (0.4 + linkStrength * 1.2);
    };
    // Obsidian's forces: every dot pushes the others away, every line pulls its
    // two ends together, and a soft pull to the middle keeps the vault in one
    // piece. No rings, no packing: the clumps come from the lines alone.
    const sim = forceSimulation<SimNode, SimLink>(nodes)
      .force(
        "link",
        forceLink<SimNode, SimLink>(links)
          .distance(lengthOf)
          .strength(pullOfLink),
      )
      .force(
        "charge",
        forceManyBody<SimNode>()
          .strength((n) =>
            n.node.kind === "project"
              ? -120
              : HOLDER.has(n.node.kind)
                ? -40
                : -14,
          )
          .distanceMax(260)
          .theta(0.9),
      )
      .force(
        "x",
        forceX<SimNode>(0).strength((n) => (compact ? 0.02 : pullOf(n) * 0.4)),
      )
      .force(
        "y",
        forceY<SimNode>(0).strength((n) => (compact ? 0.02 : pullOf(n) * 0.4)),
      )
      .alphaDecay(0.03)
      .stop();

    const view = { x: 0, y: 0, k: 1 };
    const glide = { vx: 0, vy: 0 };
    let width = 0;
    let height = 0;
    let frame = 0;
    let settleFrame = 0;
    let settled = false;
    // Once the person pans or zooms, a resize keeps their view.
    let touched = false;

    const fit = (): void => {
      if (nodes.length === 0 || width === 0) return;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const n of nodes) {
        minX = Math.min(minX, (n.x ?? 0) - n.r);
        minY = Math.min(minY, (n.y ?? 0) - n.r);
        maxX = Math.max(maxX, (n.x ?? 0) + n.r);
        maxY = Math.max(maxY, (n.y ?? 0) + n.r);
      }
      const pad = compact ? 16 : 24;
      const k = Math.min(
        (width - pad * 2) / Math.max(1, maxX - minX),
        (height - pad * 2) / Math.max(1, maxY - minY),
        compact ? 2 : 4,
      );
      view.k = Math.max(0.05, k);
      view.x = width / 2 - ((minX + maxX) / 2) * view.k;
      view.y = height / 2 - ((minY + maxY) / 2) * view.k;
    };

    const draw = (): void => {
      frame = 0;
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      // While it settles the vault unfolds on screen, as Obsidian's does, and
      // every dot can already be clicked.
      if (!settled && !touched) fit();
      ctx.translate(view.x, view.y);
      ctx.scale(view.k, view.k);
      const { hover, pinned, selected: picked, matches: found } = live.current;
      const focus = hover?.node.id ?? pinned?.node.id ?? null;
      const near = focus ? (neighbours.get(focus) ?? new Set<string>()) : null;
      const lit = (id: string): boolean => {
        if (focus) return id === focus || (near?.has(id) ?? false);
        if (found.size > 0) return found.has(id);
        return true;
      };
      const dimming = focus !== null || found.size > 0;
      const hair = 0.5 / view.k;

      // Lines, a few strokes in all: one path per look. A holder's line is the
      // quietest; it fades out when zoomed far out, where it would only be grain.
      const partAlpha = Math.min(0.3, 0.14 + view.k * 0.06);
      const strokes = new Map<
        string,
        {
          path: Path2D;
          colour: string;
          alpha: number;
          width: number;
          dash: boolean;
        }
      >();
      const stroke = (
        key: string,
        colour: string,
        alpha: number,
        width: number,
        dash = false,
      ): Path2D => {
        let entry = strokes.get(key);
        if (!entry) {
          entry = { path: new Path2D(), colour, alpha, width, dash };
          strokes.set(key, entry);
        }
        return entry.path;
      };
      for (const { link, source, target } of links) {
        const on = lit(source.node.id) && lit(target.node.id);
        const touching =
          focus !== null &&
          (source.node.id === focus || target.node.id === focus);
        if (!on && link.kind === "part" && view.k < 0.4) continue;
        const alpha = touching
          ? 0.85
          : !on
            ? 0.04
            : link.kind === "part"
              ? dimming
                ? 0.35
                : partAlpha
              : link.places
                ? dimming
                  ? 0.3
                  : 0.12
                : dimming
                  ? 0.6
                  : 0.3;
        const colour =
          link.kind === "disagree"
            ? colours.warn
            : touching
              ? colours.ring
              : colours.line;
        const width = (link.kind === "disagree" ? 2 : 1) * hair;
        const dash = link.kind === "import";
        const path = stroke(
          `${colour}|${alpha}|${width}|${dash}`,
          colour,
          alpha,
          width,
          dash,
        );
        path.moveTo(source.x ?? 0, source.y ?? 0);
        path.lineTo(target.x ?? 0, target.y ?? 0);
      }
      for (const entry of strokes.values()) {
        ctx.globalAlpha = entry.alpha;
        ctx.strokeStyle = entry.colour;
        ctx.lineWidth = entry.width;
        ctx.setLineDash(entry.dash ? [4 * hair * 2, 3 * hair * 2] : []);
        ctx.stroke(entry.path);
      }
      ctx.setLineDash([]);

      // Dots, one path per colour and look. A rule is a dot; a note a dimmer one;
      // a skill a small diamond; a file, MEMORY.md or plugin a ring.
      const fills = new Map<
        string,
        { path: Path2D; colour: string; alpha: number; ring: boolean }
      >();
      for (const n of nodes) {
        const on = lit(n.node.id);
        // Every dot is a plain filled circle, as in Obsidian.
        const ring = false;
        const alpha = !on ? 0.12 : 1;
        const key = `${n.colour}|${alpha}|${ring}`;
        let entry = fills.get(key);
        if (!entry) {
          entry = { path: new Path2D(), colour: n.colour, alpha, ring };
          fills.set(key, entry);
        }
        const x = n.x ?? 0;
        const y = n.y ?? 0;
        entry.path.moveTo(x + n.r, y);
        entry.path.arc(x, y, n.r, 0, Math.PI * 2);
      }
      for (const entry of fills.values()) {
        ctx.globalAlpha = entry.alpha;
        if (entry.ring) {
          ctx.fillStyle = colours.ground;
          ctx.fill(entry.path);
          ctx.strokeStyle = entry.colour;
          ctx.lineWidth = 1.4 / Math.max(1, view.k * 0.6);
          ctx.stroke(entry.path);
        } else {
          ctx.fillStyle = entry.colour;
          ctx.fill(entry.path);
        }
      }
      for (const id of [picked, focus]) {
        const n = id ? byId.get(id) : undefined;
        if (!n) continue;
        ctx.globalAlpha = 1;
        ctx.strokeStyle = colours.ring;
        ctx.lineWidth = 1.5 / view.k;
        ctx.beginPath();
        ctx.arc(n.x ?? 0, n.y ?? 0, n.r + 3 / view.k, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Names, drawn in screen space at one size. Project names always; a dot's short name
      // on hover (with its neighbours') or once zoomed in. A name that would cover one
      // already drawn is skipped.
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const zoomed = compact || view.k >= ZOOM_FOR_NAMES;
      const onScreen = (n: SimNode): boolean => {
        const sx = view.x + (n.x ?? 0) * view.k;
        const sy = view.y + (n.y ?? 0) * view.k;
        return sx > -40 && sx < width + 40 && sy > -20 && sy < height + 20;
      };
      const placed: LabelBox[] = [];
      const order = nodes
        .flatMap((n) => {
          const id = n.node.id;
          const own = id === focus || id === picked;
          const neighbour = near?.has(id) ?? false;
          const project = n.node.kind === "project";
          let rank = -1;
          if (own) rank = 5;
          else if (project) rank = 4;
          else if (neighbour) rank = 3;
          // A big cluster is named even zoomed out: a file or MEMORY.md
          // holding many dots is a shape people ask about.
          else if (
            !focus &&
            HOLDER.has(n.node.kind) &&
            n.node.degree >= BIG_HOLDER &&
            lit(id)
          )
            rank = 2.5;
          else if (zoomed && !focus && lit(id))
            rank = HOLDER.has(n.node.kind) ? 2 : 1;
          if (rank < 0 || !onScreen(n)) return [];
          return [
            { n, rank, project, faded: focus !== null && !own && !neighbour },
          ];
        })
        .sort((a, b) => b.rank - a.rank || b.n.node.degree - a.n.node.degree)
        .slice(0, MAX_NAMES);
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const { n, project, faded } of order) {
        const words = clip(n.node.short);
        ctx.font = project ? PROJECT_FONT : NAME_FONT;
        const w = ctx.measureText(words).width;
        const sx = view.x + (n.x ?? 0) * view.k;
        const sy = view.y + ((n.y ?? 0) + n.r) * view.k + 3;
        const box = {
          x0: sx - w / 2 - 2,
          y0: sy - 1,
          x1: sx + w / 2 + 2,
          y1: sy + 14,
        };
        if (placed.some((other) => overlaps(other, box))) continue;
        placed.push(box);
        ctx.globalAlpha = faded ? 0.25 : 1;
        // A dark halo, so a name stays readable over the dots under it.
        ctx.lineJoin = "round";
        ctx.lineWidth = 3;
        ctx.strokeStyle = colours.ground;
        ctx.strokeText(words, sx, sy);
        ctx.fillStyle = project ? colours.ring : colours.text;
        ctx.fillText(words, sx, sy);
      }
      ctx.globalAlpha = 1;

      // Only the view moves on its own, while a pan still glides.
      const gliding = Math.abs(glide.vx) + Math.abs(glide.vy) > 0.05;
      if (gliding) {
        view.x += glide.vx;
        view.y += glide.vy;
        glide.vx *= 0.92;
        glide.vy *= 0.92;
        requestDraw();
      }
    };
    const requestDraw = (): void => {
      if (frame === 0) frame = requestAnimationFrame(draw);
    };
    live.current.requestDraw = requestDraw;

    const finish = (): void => {
      settled = true;
      settleFrame = 0;
      if (!touched) fit();
      requestDraw();
    };
    // Settle a slice of ticks per frame, then stand still for good.
    const settle = (): void => {
      settled = false;
      sim.alpha(1);
      if (nodes.length <= SETTLE_AT_ONCE) {
        while (sim.alpha() > sim.alphaMin()) sim.tick();
        finish();
        return;
      }
      const step = (): void => {
        const until = performance.now() + TICK_BUDGET_MS;
        while (sim.alpha() > sim.alphaMin() && performance.now() < until)
          sim.tick();
        if (sim.alpha() > sim.alphaMin()) {
          requestDraw();
          settleFrame = requestAnimationFrame(step);
          return;
        }
        finish();
      };
      requestDraw();
      settleFrame = requestAnimationFrame(step);
    };
    settle();

    const resize = (): void => {
      const box = wrap.getBoundingClientRect();
      width = box.width;
      height = box.height;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      if (settled && !touched) fit();
      requestDraw();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    resize();

    const world = (event: {
      clientX: number;
      clientY: number;
    }): { x: number; y: number } => {
      const box = canvas.getBoundingClientRect();
      return {
        x: (event.clientX - box.left - view.x) / view.k,
        y: (event.clientY - box.top - view.y) / view.k,
      };
    };
    const nodeAt = (p: { x: number; y: number }): SimNode | null => {
      let best: SimNode | null = null;
      let bestD = Infinity;
      const slack = 4 / view.k;
      for (const n of nodes) {
        const d = Math.hypot((n.x ?? 0) - p.x, (n.y ?? 0) - p.y);
        if (d < n.r + slack && d < bestD) {
          best = n;
          bestD = d;
        }
      }
      return best;
    };
    const linkAt = (p: { x: number; y: number }): SimLink | null => {
      for (const l of links) {
        if (!l.link.places) continue;
        const ax = l.source.x ?? 0;
        const ay = l.source.y ?? 0;
        const bx = l.target.x ?? 0;
        const by = l.target.y ?? 0;
        const len = (bx - ax) ** 2 + (by - ay) ** 2;
        const t =
          len === 0
            ? 0
            : Math.max(
                0,
                Math.min(
                  1,
                  ((p.x - ax) * (bx - ax) + (p.y - ay) * (by - ay)) / len,
                ),
              );
        if (
          Math.hypot(p.x - (ax + t * (bx - ax)), p.y - (ay + t * (by - ay))) <
          4 / view.k
        )
          return l;
      }
      return null;
    };

    let press: {
      x: number;
      y: number;
      node: SimNode | null;
      moved: boolean;
      vx: number;
      vy: number;
    } | null = null;
    const down = (event: PointerEvent): void => {
      canvas.setPointerCapture(event.pointerId);
      press = {
        x: event.clientX,
        y: event.clientY,
        node: nodeAt(world(event)),
        moved: false,
        vx: 0,
        vy: 0,
      };
      glide.vx = 0;
      glide.vy = 0;
    };
    const move = (event: PointerEvent): void => {
      if (!press) {
        const hit = nodeAt(world(event));
        if (hit !== live.current.hover) {
          live.current.hover = hit;
          requestDraw();
        }
        canvas.style.cursor = hit || linkAt(world(event)) ? "pointer" : "grab";
        return;
      }
      const dx = event.clientX - press.x;
      const dy = event.clientY - press.y;
      if (Math.hypot(dx, dy) > 3) press.moved = true;
      if (!press.moved) return;
      if (press.node) {
        // The dot goes where it is dragged; nothing else moves.
        const p = world(event);
        press.node.x = p.x;
        press.node.y = p.y;
        press.node.fx = p.x;
        press.node.fy = p.y;
        live.current.hover = press.node;
      } else {
        touched = true;
        view.x += event.movementX;
        view.y += event.movementY;
        press.vx = event.movementX;
        press.vy = event.movementY;
        canvas.style.cursor = "grabbing";
      }
      requestDraw();
    };
    const up = (event: PointerEvent): void => {
      if (!press) return;
      const { node, moved, vx, vy } = press;
      press = null;
      canvas.style.cursor = "grab";
      if (node) {
        node.fx = null;
        node.fy = null;
      }
      if (moved) {
        // Let go while panning: the view glides on and slows, as Obsidian's does.
        if (!node && !compact) {
          glide.vx = vx;
          glide.vy = vy;
          requestDraw();
        }
        return;
      }
      glide.vx = 0;
      glide.vy = 0;
      if (node) {
        // A holder (a file, MEMORY.md, a plugin, or a plugin's skill) is no
        // rule to open: it lights what it holds until the next click.
        const kind = node.node.kind;
        const holder = HOLDER.has(kind) || node.node.id.startsWith("plugin:");
        if (holder && !compact) {
          live.current.pinned = live.current.pinned === node ? null : node;
          requestDraw();
          return;
        }
        live.current.pinned = null;
        live.current.onPickNode(node.node);
        return;
      }
      live.current.pinned = null;
      requestDraw();
      const link = linkAt(world(event));
      if (link && live.current.onPickLink) live.current.onPickLink(link.link);
      else live.current.onPickNode(null);
    };
    const leave = (): void => {
      if (press) return;
      live.current.hover = null;
      requestDraw();
    };
    const wheel = (event: WheelEvent): void => {
      event.preventDefault();
      touched = true;
      const box = canvas.getBoundingClientRect();
      const mx = event.clientX - box.left;
      const my = event.clientY - box.top;
      const k = Math.min(
        12,
        Math.max(0.05, view.k * Math.exp(-event.deltaY * 0.0018)),
      );
      view.x = mx - ((mx - view.x) * k) / view.k;
      view.y = my - ((my - view.y) * k) / view.k;
      view.k = k;
      requestDraw();
    };
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("wheel", wheel, { passive: false });

    return () => {
      sim.stop();
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      if (settleFrame !== 0) cancelAnimationFrame(settleFrame);
      state.requestDraw = () => {};
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("wheel", wheel);
    };
    // A new graph, or a new pull on the lines, is a new layout.
  }, [graph, compact, linkStrength, colourByProject]);

  return (
    <div ref={wrapRef} className="relative h-full w-full overflow-hidden">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={label}
        className="absolute inset-0 touch-none"
        style={{ cursor: "grab" }}
      />
    </div>
  );
}
