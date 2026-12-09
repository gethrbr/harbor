import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const APP_CSS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "app.css",
);

/** `H S% L%` (and the `H S% L% / A` shape a few tokens use). */
type Hsl = { h: number; s: number; l: number };

function parseBlock(css: string, selector: string): Map<string, string> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = new RegExp(String.raw`^\s*${escaped}\s*\{`, "m").exec(stripped);
  if (!at) throw new Error(`no ${selector} block in app.css`);
  const open = stripped.indexOf("{", at.index);
  let depth = 0;
  let end = open;
  for (let i = open; i < stripped.length; i++) {
    if (stripped[i] === "{") depth++;
    else if (stripped[i] === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  const body = stripped.slice(open + 1, end);
  const out = new Map<string, string>();
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    out.set(m[1], m[2].trim());
  }
  return out;
}

function asHsl(value: string): Hsl | null {
  const m = value.match(
    /^(-?[\d.]+)\s+(-?[\d.]+)%\s+(-?[\d.]+)%(?:\s*\/\s*[\d.]+%?)?$/,
  );
  if (!m) return null;
  return { h: +m[1], s: +m[2] / 100, l: +m[3] / 100 };
}

function hslToRgb({ h, s, l }: Hsl): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const seg: [number, number, number][] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ];
  const [r, g, b] = seg[Math.floor((((h % 360) + 360) % 360) / 60)];
  return [r + m, g + m, b + m];
}

const toLinear = (c: number) =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;

function luminance(v: Hsl): number {
  const [r, g, b] = hslToRgb(v).map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Hsl, b: Hsl): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** OKLab, for the perceptual checks a contrast ratio cannot make. */
function oklab(v: Hsl): [number, number, number] {
  const [r, g, b] = hslToRgb(v).map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Perceptual separation, on the same 0-100 scale the app.css comments use. */
function separation(a: Hsl, b: Hsl): number {
  const [la, aa, ba] = oklab(a);
  const [lb, ab, bb] = oklab(b);
  return Math.hypot((la - lb) * 100, (aa - ab) * 100, (ba - bb) * 100);
}

function okHue(v: Hsl): number {
  const [, a, b] = oklab(v);
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
}

const css = readFileSync(APP_CSS, "utf8");
const light = parseBlock(css, ":root");
const dark = parseBlock(css, ".dark");

const need = (block: Map<string, string>, name: string, mode: string): Hsl => {
  const raw = block.get(name);
  expect(raw, `${name} missing from ${mode}`).toBeTruthy();
  const parsed = asHsl(raw!);
  expect(parsed, `${name} in ${mode} is not \`H S% L%\`: ${raw}`).toBeTruthy();
  return parsed!;
};

describe("theme contract", () => {
  it("parsed both blocks", () => {
    // Guards the parser itself: if app.css is restructured and these silently
    // come back empty, every assertion below would vacuously pass.
    expect(light.size).toBeGreaterThan(60);
    expect(dark.size).toBeGreaterThan(60);
  });

  it("every :root colour token has a .dark counterpart", () => {
    // Non-colour tokens legitimately live in one block only.
    const skip =
      /^--(radius|app-header-h|dur-|ease-|glass-shadow|glass-edge|primary-action|bar-list-item|canvas-bloom|canvas-vignette)/;
    const missing = [...light.keys()].filter(
      (k) => !skip.test(k) && asHsl(light.get(k)!) && !dark.has(k),
    );
    expect(
      missing,
      `defined in :root but not .dark: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("--primary-foreground on --primary clears AA in %s", (mode, block) => {
    expect(
      contrast(
        need(block, "--primary-foreground", mode),
        need(block, "--primary", mode),
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("the red fill's label clears AA in %s", (mode, block) => {
    // The stock shadcn destructive Button and Badge paint this pair.
    expect(
      contrast(
        need(block, "--destructive-foreground", mode),
        need(block, "--destructive", mode),
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("Night text is soft but never faint", () => {
    // Pure white on the near-black window (18.5:1) glared, and #959597 grey
    // (6.2:1) read faint at 12-13px: the "hard on the eyes" report of
    // 2026-12-07. Primary stays an off-white, the greys stay readable.
    const bg = need(dark, "--background", "dark");
    const popover = need(dark, "--popover", "dark");
    const primary = contrast(need(dark, "--foreground", "dark"), bg);
    expect(primary).toBeGreaterThanOrEqual(13);
    expect(primary).toBeLessThanOrEqual(15);
    for (const name of ["--muted-foreground", "--neutral-600"]) {
      expect(
        contrast(need(dark, name, "dark"), popover),
        `${name} on the popover`,
      ).toBeGreaterThanOrEqual(7);
    }
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("--sun stays clear of the amber warning band in %s", (mode, block) => {
    // The whole reason sun can coexist with the warning tokens. If a future
    // author "harmonises" sun toward amber, these two signals collapse into
    // one and ~200 warning-coloured elements start reading as on-brand.
    const sun = okHue(need(block, "--sun", mode));
    for (const amber of ["--status-warning", "--chart-4"]) {
      const gap = Math.abs(sun - okHue(need(block, amber, mode)));
      expect(
        gap,
        `--sun is only ${gap.toFixed(1)} OKhue from ${amber}`,
      ).toBeGreaterThan(25);
    }
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("--sun-text is the text-safe sun in %s", (mode, block) => {
    const bg = need(block, "--background", mode);
    // The dot/icon value only owes 3:1 (it renders as a 2x2 dot).
    expect(contrast(need(block, "--sun", mode), bg)).toBeGreaterThanOrEqual(3);
    expect(
      contrast(need(block, "--sun-text", mode), bg),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it.each([
    ["light", light],
    ["dark", dark],
  ])("--flagged-bg stays perceptibly off the canvas in %s", (mode, block) => {
    // The check that a contrast ratio cannot make. See the header.
    const gap = separation(
      need(block, "--flagged-bg", mode),
      need(block, "--background", mode),
    );
    expect(
      gap,
      `--flagged-bg is only ${gap.toFixed(2)} from the canvas`,
    ).toBeGreaterThan(3.5);
  });

  it("ground tint stays a temperature, not a colour", () => {
    const GROUNDS = [
      "--background",
      "--muted",
      "--sidebar-background",
      "--canvas-field",
    ];
    for (const [mode, block, ceiling] of [
      ["light", light, 0.008],
      ["dark", dark, 0.013],
    ] as const) {
      for (const name of GROUNDS) {
        const [, a, b] = oklab(need(block, name, mode));
        const chroma = Math.hypot(a, b);
        expect(
          chroma,
          `${name} (${mode}) chroma ${chroma.toFixed(4)}: re-saturating the ` +
            `grounds toward the book is the change that was already rejected`,
        ).toBeLessThan(ceiling);
        // Night copies Linear's measured grounds, and Linear's #1B1B1B is
        // flat neutral, so the floor holds only for light (see below).
        if (mode === "dark") continue;
        expect(
          chroma,
          `${name} (${mode}) chroma ${chroma.toFixed(4)} is flat neutral`,
        ).toBeGreaterThan(0.002);
      }
    }
  });

  // Light only. Night's grounds are Linear's own values, read off linear.app
  // (docs: KM_LOOK_SPEC), and Linear mixes hues at near-black: a green-tinted
  // window (#121312), a neutral #1B1B1B and a blue-tinted rail (#08080A). At
  // those lightnesses the hue cannot be seen, so the check would only fight
  // the copied tokens.
  it("every light ground is the same temperature", () => {
    const GROUNDS = [
      "--background",
      "--muted",
      "--sidebar-background",
      "--canvas-field",
    ];
    for (const [mode, block] of [["light", light]] as const) {
      const base = okHue(need(block, "--background", mode));
      for (const name of GROUNDS) {
        const hue = okHue(need(block, name, mode));
        const delta = Math.abs(((hue - base + 180) % 360) - 180);
        expect(
          delta,
          `${name} (${mode}) is ${delta.toFixed(1)}° off --background's OKhue ` +
            `${base.toFixed(1)}: a ground left behind by a re-hue`,
        ).toBeLessThan(8);
      }
    }
  });

  it("text tokens keep the ink chroma floor, and no more", () => {
    // app.css rule 1: tint lives in the paper, not the ink. Too much chroma
    // here and body copy reads blue-violet (the pre-2026-08 bug); zero chroma
    // and the ink goes flat neutral grey, which the brand pass rejected.
    for (const [mode, block] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      for (const name of ["--foreground", "--muted-foreground"]) {
        const [, a, b] = oklab(need(block, name, mode));
        const chroma = Math.hypot(a, b);
        expect(
          chroma,
          `${name} (${mode}) chroma ${chroma.toFixed(4)}`,
        ).toBeLessThan(0.02);
      }
    }
  });
});
