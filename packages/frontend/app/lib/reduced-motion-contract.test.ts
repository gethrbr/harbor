import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const CSS = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

const PLUGIN = readFileSync(
  createRequire(import.meta.url).resolve("tailwindcss-animate"),
  "utf8",
);

/** The plugin's transform variables: everything but the opacity fade. */
const TRAVEL_VARS = [
  ...new Set(PLUGIN.match(/--tw-(?:enter|exit)-[a-z-]+/g) ?? []),
].filter((name) => !name.endsWith("-opacity"));

/** The bodies of every `@media (prefers-reduced-motion: reduce)` block. */
const REDUCED_BLOCKS = [
  ...CSS.matchAll(
    /@media \(prefers-reduced-motion: reduce\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g,
  ),
].map((match) => match[1]);

describe("reduced motion holds overlay travel at rest", () => {
  it("found the plugin's variables and the stylesheet's blocks", () => {
    // Either list coming back empty would make the case below vacuous.
    expect(TRAVEL_VARS.length).toBeGreaterThanOrEqual(8);
    expect(REDUCED_BLOCKS.length).toBeGreaterThan(0);
  });

  it("pins every zoom, slide and spin variable, outranking the utilities", () => {
    const reduced = REDUCED_BLOCKS.join("\n");
    const unpinned = TRAVEL_VARS.filter(
      (name) => !new RegExp(`${name}:\\s*[01]\\s*!important`).test(reduced),
    );

    expect(unpinned).toEqual([]);
  });

  it("leaves the fade alone", () => {
    const reduced = REDUCED_BLOCKS.join("\n");

    expect(reduced).not.toMatch(/--tw-(?:enter|exit)-opacity/);
  });
});
