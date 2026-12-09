import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Tailwind's stock elevation scale, plus the two glows the config dropped. */
const NAMED_SHADOW =
  /(?<![\w-])shadow(?:-(?:sm|md|lg|xl|2xl|inner|card-glow|primary-glow))?(?=["'`\s]|$)/gm;
const ARBITRARY_SHADOW = /(?<![\w-])shadow-\[([^\]]+)\]/g;

/** Block and line comments out; `https://` and `"//cdn"` strings survive. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .map((file) => path.join(dir, file));
}

/** An inset, or a spread with no offset and no blur, is not a drop shadow. */
function isFlat(value: string): boolean {
  return (
    value.startsWith("inset") ||
    /^0_0_0_/.test(value) ||
    /^0_0_#0000$/.test(value)
  );
}

function dropShadowHits(source: string): string[] {
  const named = source.match(NAMED_SHADOW) ?? [];
  const arbitrary = [...source.matchAll(ARBITRARY_SHADOW)]
    .filter((match) => !isFlat(match[1]))
    .map((match) => match[0]);
  return [...named, ...arbitrary];
}

describe("drop shadow guard", () => {
  it("the pattern catches the shapes it exists for, and nothing flat", () => {
    // Guards the regexes: a pattern that matches nothing passes vacuously.
    expect(
      dropShadowHits(
        '"rounded-xl shadow-sm" "hover:shadow-md" "shadow" `shadow-card-glow` "shadow-[0_2px_8px_rgba(0,0,0,0.1)]"',
      ),
    ).toHaveLength(5);
    expect(
      dropShadowHits(
        '"shadow-float" "shadow-lifted" "shadow-none" "shadow-[inset_0_-1px_0_hsl(var(--border))]" "shadow-[0_0_0_1px_hsl(var(--sidebar-border))]" "drop-shadow-sm" "--shadow-float"',
      ),
    ).toEqual([]);
  });

  // shadow-lifted is the one named exception: the floating picked bar, which
  // must read as an object over the rows (decided 2026-12-07).
  it("no component draws a drop shadow outside shadow-float and shadow-lifted", () => {
    // components/ui is stock shadcn (decided 2026-12-07: the real
    // shadcn components), shadows included; the guard holds for our own code.
    const UI_DIR = path.join(APP_DIR, "components", "ui") + path.sep;
    const files = sourceFiles(APP_DIR).filter(
      (file) => !file.startsWith(UI_DIR),
    );
    expect(files.length).toBeGreaterThan(100);

    const offenders = files.flatMap((file) =>
      dropShadowHits(stripComments(readFileSync(file, "utf8"))).map(
        (hit) => `${path.relative(APP_DIR, file)}: ${hit}`,
      ),
    );
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
