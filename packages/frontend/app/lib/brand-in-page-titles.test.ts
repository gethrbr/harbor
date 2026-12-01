import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** `{ title: "…" }`, which is the shape React Router's meta export takes. */
const TITLE = /\btitle:\s*["'`]([^"'`]*)["'`]/g;

/** The brand spelled lowercase, as a whole word. */
const LOWERCASE_BRAND = /(?<![\w.-])harbor(?![\w.-])/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function titlesIn(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(TITLE)].map((match) => match[1]);
}

describe("page titles", () => {
  const files = sourceFiles(APP_DIR);

  it("finds the titles at all", () => {
    const all = files.flatMap(titlesIn);
    expect(all.length).toBeGreaterThan(25);
    expect(all).toContain("Harbor");
  });

  it("spells the brand with a capital H", () => {
    const offenders = files.flatMap((file) =>
      titlesIn(file)
        .filter((title) => LOWERCASE_BRAND.test(title))
        .map((title) => `${path.relative(APP_DIR, file)}: ${title}`),
    );

    expect(offenders).toEqual([]);
  });

  it("recognises the shape it is looking for", () => {
    // Positive control #2, on the pattern itself.
    expect(LOWERCASE_BRAND.test("Knowledge | harbor")).toBe(true);
    expect(LOWERCASE_BRAND.test("harbor")).toBe(true);
    expect(LOWERCASE_BRAND.test("Knowledge | Harbor")).toBe(false);
    expect(LOWERCASE_BRAND.test("npx harborloop init")).toBe(false);
  });
});
