import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const PALETTE =
  "slate|gray|zinc|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const UTILITY =
  "bg|text|border(?:-[trblxy])?|ring(?:-offset)?|from|via|to|fill|stroke|divide|outline|decoration|accent|caret|placeholder|shadow";
const RAW_PALETTE = new RegExp(
  String.raw`\b(?:${UTILITY})-(?:${PALETTE})-(?:50|[1-9]00|950)\b`,
  "g",
);

/** Block and line comments out; `https://` and `"//cdn"` strings survive. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(tsx?|css)$/.test(file))
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .map((file) => path.join(dir, file));
}

function rawPaletteHits(source: string): string[] {
  return source.match(RAW_PALETTE) ?? [];
}

describe("raw palette guard", () => {
  it("the pattern catches the shapes it exists for, and nothing tokenised", () => {
    // Guards the regex itself: a pattern that matches nothing passes the
    // sweep below vacuously.
    expect(
      rawPaletteHits(
        "text-green-600 hover:bg-red-50 from-amber-50 border-t-blue-500 group-[.destructive]:focus:ring-offset-red-600",
      ),
    ).toHaveLength(5);
    expect(
      rawPaletteHits(
        "bg-neutral-100 text-status-success bg-primary/10 text-chart-2 border-white/30 text-sun",
      ),
    ).toEqual([]);
  });

  it("no component paints with Tailwind's stock palette", () => {
    const files = sourceFiles(APP_DIR);
    expect(files.length).toBeGreaterThan(100);

    const offenders = files.flatMap((file) =>
      rawPaletteHits(stripComments(readFileSync(file, "utf8"))).map(
        (hit) => `${path.relative(APP_DIR, file)}: ${hit}`,
      ),
    );
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
