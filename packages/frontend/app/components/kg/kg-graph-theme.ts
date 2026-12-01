// The graph view's colours: node fills, island rings, and the canvas theme read from CSS.
import { useEffect, useState } from "react";

import { FACT_LABEL } from "@/lib/edition-copy";
import { STORED_FACT_ATOM_TYPE } from "@/lib/stored-values";

import { clamp } from "./graph-metrics";

/**
 * The kinds the graph draws. An atom whose type is not listed here (a kind
 * retired after it was stored) is drawn as a task, so the lookups below never
 * miss.
 */
export type NodeType =
  | "task"
  | "doc"
  | "user-activity"
  | "convention"
  | typeof STORED_FACT_ATOM_TYPE
  | "memory-chunk"
  | "run-outcome"
  | "pr"
  | "figma";

/**
 * A dot wears its kind's colour from app.css, and only a kind gets a hue.
 * The kinds the graph can tell apart read `--atom-*-text` live (`KIND_VAR`),
 * so a Rule is the same azure here, on /knowledge and on an Ask citation.
 * Everything else is grey. The fills below are the dark tokens by hand, for
 * the frame before the stylesheet parses.
 */
const NON_KIND_DARK = "#6E747C";
const NON_KIND_LIGHT = "#A3A9B0";

export const NODE_STYLES: Record<NodeType, { fill: string; label: string }> = {
  task: { fill: NON_KIND_DARK, label: "Task" },
  doc: { fill: NON_KIND_DARK, label: "Document" },
  "user-activity": { fill: NON_KIND_DARK, label: "Activity" },
  convention: { fill: "#A1BDF9", label: "Rule" },
  [STORED_FACT_ATOM_TYPE]: { fill: "#84C8EB", label: FACT_LABEL },
  "memory-chunk": { fill: "#B3B8BE", label: "Source" },
  "run-outcome": { fill: NON_KIND_DARK, label: "Run outcome" },
  pr: { fill: NON_KIND_DARK, label: "Pull request" },
  figma: { fill: NON_KIND_DARK, label: "Figma" },
};

/** The app.css token each kind's dot reads, light or dark. */
const KIND_VAR: Partial<Record<NodeType, string>> = {
  convention: "--atom-rule-text",
  [STORED_FACT_ATOM_TYPE]: "--atom-memory-text",
  "memory-chunk": "--atom-source-text",
};

/**
 * The same hues, deeper, for paper: a mid-tone dot that glows on a near-black
 * field turns pastel on white and the depth fade would take it to invisible.
 * These are the light `--atom-*-text` tokens by hand.
 */
const NODE_FILLS_LIGHT: Record<NodeType, string> = {
  task: NON_KIND_LIGHT,
  doc: NON_KIND_LIGHT,
  "user-activity": NON_KIND_LIGHT,
  convention: "#415C9A",
  [STORED_FACT_ATOM_TYPE]: "#206787",
  "memory-chunk": "#5D646B",
  "run-outcome": NON_KIND_LIGHT,
  pr: NON_KIND_LIGHT,
  figma: NON_KIND_LIGHT,
};

/** `base` with every kind's dot read live from its app.css token. */
function readKindPalette(
  base: Record<NodeType, string>,
): Record<NodeType, string> {
  const palette = { ...base };
  for (const [type, cssVar] of Object.entries(KIND_VAR) as [
    NodeType,
    string,
  ][]) {
    palette[type] = readVarHex(cssVar, base[type]);
  }
  return palette;
}

export function getNodeFill(type: NodeType | undefined): string {
  return NODE_STYLES[type ?? "task"]?.fill ?? NODE_STYLES.task.fill;
}

/** `#rrggbb` plus an alpha, clamped so an over-1 strength cannot overflow. */
export function hexAlpha(hex: string, alpha: number): string {
  return `${hex}${Math.round(clamp(alpha, 0, 1) * 255)
    .toString(16)
    .padStart(2, "0")}`;
}

// Brain-map "Community" lens - a stable, distinct colour per Louvain community.
// Golden-angle hue rotation keeps adjacent community indices visually far apart;
// unassigned / isolated atoms (no community) fall back to a neutral slate.
const COMMUNITY_UNASSIGNED = "#94A3B8";
// Lighter than the dark value: unassigned atoms are the long tail, and on
// paper the tail has to recede.
const COMMUNITY_UNASSIGNED_LIGHT = "#A9B4C4";
// Cross-cluster "surprise" edges are drawn in this accent so the non-obvious
// links between communities pop out of the field.
export const SURPRISE_EDGE = "rgba(245,158,11,0.6)";
// Amber-600: amber-700 reads brown on white.
export const SURPRISE_EDGE_LIGHT = "rgba(217,119,6,0.55)";

/**
 * Cluster colours: colour is a spotlight, not a label. Fourteen curated hues
 * go to clusters by size rank, so colours are stable between renders.
 *
 * Every hue is generated at one OKLCH lightness and chroma (`L 0.74 / C 0.125`
 * on paper, `L 0.80 / C 0.115` on dark) so they read as one family, with
 * chroma capped at 82% of the sRGB maximum so none goes neon.
 *
 * The ring is not in wheel order: rank n takes position `(n * 5) mod 14`, so
 * the largest clusters get hues far apart. 5 and 14 are coprime.
 */
// Hue order: blue, coral, emerald, indigo, amber, cyan, violet, gold, sky,
// magenta, lime, azure, rose, green.
const CLUSTER_RING_LIGHT = [
  "#85ABF0",
  "#EF8C78",
  "#4EC497",
  "#A5A0F0",
  "#E79459",
  "#4BBFBF",
  "#C394E6",
  "#D4A143",
  "#4ABBDB",
  "#DF8AC4",
  "#A1B656",
  "#5FB3F0",
  "#EE8899",
  "#76C078",
];
// Hue order: blue, coral, emerald, indigo, amber, cyan, violet, gold, sky,
// magenta, lime, azure, rose, green.
const CLUSTER_RING_DARK = [
  "#A1BEF3",
  "#F4A798",
  "#6ED5AB",
  "#B8B6F3",
  "#F4AB79",
  "#54D4D4",
  "#D4AAF4",
  "#E5B562",
  "#59CFF1",
  "#F0A0D5",
  "#B4C972",
  "#89C5F3",
  "#F4A4B0",
  "#8ED28F",
];

/**
 * Rank → colour. Every cluster gets one: the ring wraps, so hues repeat past
 * rank 14, on the smallest clusters where a collision costs nothing.
 *
 * `rank` is the cluster's position in the size-ordered list; `undefined` means
 * an atom with no community at all, which stays neutral.
 */
export function communityColor(
  rank: number | undefined,
  isDark: boolean,
): string {
  const ring = isDark ? CLUSTER_RING_DARK : CLUSTER_RING_LIGHT;
  if (rank == null || rank < 0)
    return isDark ? COMMUNITY_UNASSIGNED : COMMUNITY_UNASSIGNED_LIGHT;
  return ring[rank % ring.length];
}

function hslToHex(h: number, s: number, l: number): string {
  const sN = s / 100;
  const lN = l / 100;
  const c = (1 - Math.abs(2 * lN - 1)) * sN;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lN - c / 2;
  let r = 0,
    g = 0,
    b = 0;
  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const toHex = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * The top edge, dissolved. The canvas field is deliberately a shade off the
 * page token, so a hard seam would show under the breadcrumb bar. This ramp
 * paints the bar's own colour back over the finished frame: opaque where they
 * touch, gone about a header and a half down.
 *
 * Seven stops, not two: the alpha leaves 1 fast and approaches 0 slowly (an
 * ease-out), so the fade has no locatable end. It is painted after the graph
 * so dots and links dissolve with the field.
 */
export const TOP_FADE_STOPS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [0.14, 0.9],
  [0.32, 0.62],
  [0.52, 0.34],
  [0.72, 0.14],
  [0.88, 0.04],
  [1, 0],
];
/** …capped so a short viewport doesn't spend a quarter of itself on the fade. */
export const TOP_FADE_MAX_PX = 168;

export interface CanvasTheme {
  /** Which side of the theme we are on - the palette switch reads this. */
  isDark: boolean;
  background: string;
  // Atmosphere is layered over the flat `background`: a soft "light from
  // above" bloom at the top edge (`topGlow`→`topGlowEdge`) and a radial
  // vignette that keeps the centre clean and deepens the edges
  // (`vignetteInner` transparent → `vignetteOuter`). Dark reads as deep space
  // lit from above; light is lit paper, with the base a touch under white so
  // the bloom has somewhere to go.
  topGlow: string;
  topGlowEdge: string;
  vignetteInner: string;
  vignetteOuter: string;
  /**
   * The app chrome's own background (`--background`, untouched), painted as a
   * top-edge fade over the finished frame so the canvas emerges from the
   * breadcrumb bar (see `TOP_FADE_STOPS`). Unlike `background`, it matches the
   * bar exactly at y=0.
   */
  chrome: string;
  /** Per-type dot colours for THIS theme - see `NODE_FILLS_LIGHT`. */
  nodePalette: Record<NodeType, string>;
  /**
   * Alpha the smallest (least connected) dots fade to, hubs staying at 1.
   * Higher on paper: the fade is a depth cue on a dark field, but on white it
   * would erase the long tail.
   */
  depthFloor: number;
  /**
   * A paper-coloured ring drawn around every dot (light mode only, `null` in
   * dark). It is what makes 550 dots read as objects lying ON the sheet rather
   * than stains in it: overlapping nodes separate, and links visually stop at
   * the dot instead of running under it. Dark mode needs no such thing - the
   * field is darker than every node, so the contrast does the same job.
   */
  nodeHalo: string | null;
  // Default node colour - a muted monochrome tone (light grey in dark mode,
  // dark grey in light mode). Nodes stay monochromatic; identity is read from
  // size + label, not hue (Obsidian-style).
  nodeMuted: string;
  // Accent applied only to a hovered / selected / searched node, so colour
  // appears on focus rather than at rest. Derived from the `--primary` token.
  node: string;
  edgeDefault: string;
  edgeHighlight: string;
  edgeDim: string;
  ring: string;
  textLabel: string;
  /** An island's name: the strongest text on the canvas, still not black. */
  islandLabel: string;
}

function readVarHex(name: string, fallback: string): string {
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  if (!raw) return fallback;
  const [h, s, l] = raw.split(/\s+/).map((v) => parseFloat(v));
  if ([h, s, l].some((v) => Number.isNaN(v))) return fallback;
  return hslToHex(h, s, l);
}

export function useCanvasTheme(): CanvasTheme {
  const [theme, setTheme] = useState<CanvasTheme>({
    isDark: true,
    background: "#0C0E13",
    topGlow: "rgba(150,165,210,0.06)",
    topGlowEdge: "rgba(150,165,210,0)",
    vignetteInner: "rgba(0,0,0,0)",
    vignetteOuter: "rgba(0,0,0,0.35)",
    chrome: "#0D1115",
    nodePalette: Object.fromEntries(
      Object.entries(NODE_STYLES).map(([type, s]) => [type, s.fill]),
    ) as Record<NodeType, string>,
    depthFloor: 0.7,
    nodeHalo: null,
    nodeMuted: "#DFE2E8",
    node: "#8B7CF6",
    edgeDefault: "rgba(255,255,255,0.14)",
    edgeHighlight: "rgba(255,255,255,0.4)",
    edgeDim: "rgba(255,255,255,0.03)",
    ring: "rgba(255,255,255,0.7)",
    textLabel: "rgba(255,255,255,0.55)",
    islandLabel: "rgba(255,255,255,0.88)",
  });

  useEffect(() => {
    const update = () => {
      const bgHsl = getComputedStyle(document.documentElement)
        .getPropertyValue("--background")
        .trim();
      if (!bgHsl) return;

      const [h, s, l] = bgHsl.split(/\s+/).map((v) => parseFloat(v));
      const isDark = (l ?? 8) < 50;
      const bh = h ?? 220;
      const bs = s ?? 4;
      const bl = l ?? 8;
      // `--primary`, read live: Ink on Paper, its near-white inversion in
      // Night. The literals only stand in before the stylesheet has parsed and
      // match app.css by hand.
      const node = readVarHex("--primary", isDark ? "#F7F8F8" : "#2B2825");

      const clampL = (v: number) => Math.max(0, Math.min(100, v));
      // The page token, verbatim: the colour the breadcrumb bar is painted in,
      // so the top fade lands on it without a seam.
      const chrome = hslToHex(bh, bs, bl);

      const darkPalette = readKindPalette(
        Object.fromEntries(
          Object.entries(NODE_STYLES).map(([type, style]) => [
            type,
            style.fill,
          ]),
        ) as Record<NodeType, string>,
      );

      setTheme(
        isDark
          ? {
              isDark,
              nodePalette: darkPalette,
              depthFloor: 0.7,
              nodeHalo: null,
              // Deep, near-black base (a touch under the token) for a rich
              // backdrop the glow + nodes can sit on.
              background: hslToHex(bh, bs, clampL(bl - 2)),
              // Cool light bloom anchored to the top edge - the "light source".
              // Kept faint so it never lightens the central field enough to wash
              // out the (light-grey) dots sitting on it.
              topGlow: "rgba(150,165,210,0.06)",
              topGlowEdge: "rgba(150,165,210,0)",
              // Deepen the corners so the field recedes at the edges - light
              // enough that edge nodes stay legible.
              vignetteInner: "rgba(0,0,0,0)",
              vignetteOuter: "rgba(0,0,0,0.35)",
              chrome,
              nodeMuted: "#DFE2E8",
              node,
              edgeDefault: "rgba(255,255,255,0.13)",
              edgeHighlight: "rgba(255,255,255,0.38)",
              edgeDim: "rgba(255,255,255,0.03)",
              ring: "rgba(255,255,255,0.7)",
              textLabel: "rgba(255,255,255,0.55)",
              islandLabel: "rgba(255,255,255,0.88)",
            }
          : {
              isDark,
              nodePalette: readKindPalette(NODE_FILLS_LIGHT),
              // Paper erases what it fades; see `depthFloor`.
              depthFloor: 0.86,
              // No halo: with light edge strokes and cluster-hued dots, the
              // dots separate on colour alone.
              nodeHalo: null,
              // Lit paper, not a white slab: the base sits ~1.5 OKL below the
              // page token so the bloom has somewhere to go.
              background: hslToHex(bh, bs, clampL(bl - 0.9)),
              // The sheet is lit from above: true white at the top-centre,
              // falling off down the field.
              topGlow: "rgba(255,255,255,0.95)",
              topGlowEdge: "rgba(255,255,255,0)",
              // …and bowled at the corners with a cool slate, so the field has
              // a centre. Slate, not black: grey corners on a blue-white
              // page read as dirt, a cool falloff reads as shade.
              vignetteInner: "rgba(148,163,184,0)",
              vignetteOuter: "rgba(148,163,184,0.11)",
              chrome,
              nodeMuted: "#3F4654",
              node,
              // Cool slate links, strong enough to read as connective tissue on
              // white.
              edgeDefault: "rgba(71,85,105,0.16)",
              edgeHighlight: "rgba(15,23,42,0.34)",
              edgeDim: "rgba(71,85,105,0.05)",
              ring: "rgba(15,23,42,0.45)",
              textLabel: "rgba(15,23,42,0.62)",
              islandLabel: "rgba(15,23,42,0.84)",
            },
      );
    };

    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
}
