import { describe, expect, it } from "vitest";

import type { KgAtom, KgAtomType } from "@/lib/api/kg";
import { STORED_FACT_ATOM_TYPE } from "@/lib/stored-values";

import {
  KIND_FILTERS,
  filterAtomsByKind,
  kindLabel,
  parseKindKey,
} from "./graph-filters";

const atom = (id: string, type?: KgAtomType): KgAtom => ({
  id,
  ...(type ? { type } : {}),
  tags: [],
  body: `body of ${id}`,
  confidence: 1,
  lastAccessedAt: "2026-09-01T00:00:00.000Z",
  reverted: false,
  edges: [],
});

describe("KIND_FILTERS", () => {
  it("offers no kind the product has stopped writing", () => {
    const offered = KIND_FILTERS.flatMap((f) => f.types ?? []);

    expect(offered).not.toContain("skill");
    expect(offered).not.toContain("doc");
  });

  it("offers exactly All, Rules and Memory", () => {
    expect(KIND_FILTERS.map((f) => f.key)).toEqual(["ALL", "RULES", "MEMORY"]);
    expect(KIND_FILTERS.map((f) => f.label)).toEqual(["All", "Rules", "Facts"]);
  });

  it("keeps `All` as a true no-op, not an allowlist", () => {
    expect(KIND_FILTERS.find((f) => f.key === "ALL")?.types).toBeNull();
  });
});

describe("filterAtomsByKind", () => {
  const atoms = [
    atom("c1", "convention"),
    atom("c2", "convention"),
    atom("m1", STORED_FACT_ATOM_TYPE),
    atom("r1", "run-outcome"),
    atom("untyped"),
  ];

  it("passes every atom through `All`, including untyped and exotic kinds", () => {
    expect(filterAtomsByKind(atoms, "ALL")).toHaveLength(5);
  });

  it("selects conventions for `Rules`", () => {
    expect(filterAtomsByKind(atoms, "RULES").map((a) => a.id)).toEqual([
      "c1",
      "c2",
    ]);
  });

  it("selects memories for `Memory`", () => {
    expect(filterAtomsByKind(atoms, "MEMORY").map((a) => a.id)).toEqual(["m1"]);
  });

  it("treats an untyped atom as `task`, the same default the canvas paints", () => {
    // So the filter and the dot can never disagree about what a node is.
    expect(filterAtomsByKind(atoms, "RULES").map((a) => a.id)).not.toContain(
      "untyped",
    );
  });

  it("returns an empty list rather than everything when a kind matches nothing", () => {
    // Falling back to `KIND_FILTERS[0]` on a miss would make an
    // empty result look like an unfiltered graph.
    expect(
      filterAtomsByKind([atom("m1", STORED_FACT_ATOM_TYPE)], "RULES"),
    ).toEqual([]);
  });
});

describe("kindLabel", () => {
  it("names each key for the filtered-to-empty state", () => {
    expect(kindLabel("RULES")).toBe("Rules");
    expect(kindLabel("MEMORY")).toBe("Facts");
    expect(kindLabel("ALL")).toBe("All");
  });
});

describe("parseKindKey, `?kind=` on arrival", () => {
  it("reads a kind the lens offers", () => {
    expect(parseKindKey("RULES")).toBe("RULES");
    expect(parseKindKey("MEMORY")).toBe("MEMORY");
  });

  it("falls back to All for no param, a typo or a retired kind", () => {
    for (const raw of [undefined, null, "", "rules", "SKILLS"]) {
      expect(parseKindKey(raw)).toBe("ALL");
    }
  });
});
