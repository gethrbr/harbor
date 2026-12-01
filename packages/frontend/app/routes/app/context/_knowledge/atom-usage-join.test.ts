import { describe, expect, it } from "vitest";

import type { AtomUsageRow } from "@/lib/api/context-overview";
import type { HowToSummary } from "@/lib/api/how-tos";

import {
  MIN_CITABLE_SERVES_FOR_ADVICE,
  DEFAULT_KNOWLEDGE_SORT,
  filterByUsage,
  indexAtomUsage,
  isDeadWeight,
  sortByUsage,
  usageFor,
} from "./atom-usage-join";
import type { MeasuredUsage } from "./atom-usage-join";
import type { KnowledgeRow } from "./knowledge-rows";

function row(over: Partial<KnowledgeRow> & { id: string }): KnowledgeRow {
  return {
    kind: "RULE",
    title: `title-${over.id}`,
    status: "ACTIVE",
    scopeLevel: "WORKSPACE",
    spaceId: null,
    spaceIds: [],
    spaceNames: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    measurable: true,
    addedBy: null,
    search: over.id,
    entity: { type: "convention", data: {} as never },
    ...over,
  };
}

/** After every fixture row's `createdAt`, so a miss is never "too new". */
const AS_OF = "2026-06-01T00:00:00.000Z";

function usageRow(over: Partial<AtomUsageRow> & { entityId: string | null }) {
  const served = over.served ?? 0;
  return {
    atomId: `ka_${over.entityId}`,
    served,
    // Default: everything served was citable. The cases that care about the gap
    // pass it explicitly.
    citableServed: served,
    cited: 0,
    citeRate: 0,
    lastUsedAt: null,
    label: "label",
    kind: "CONVENTION",
    status: "ACTIVE",
    ...over,
  } as AtomUsageRow;
}

const index = (rows: ReturnType<typeof usageRow>[] = [], asOf = AS_OF) =>
  indexAtomUsage(rows, asOf);

describe("indexAtomUsage", () => {
  it("keys on entityId, which is what a list row's id is", () => {
    const built = index([usageRow({ entityId: "c1", served: 84, cited: 0 })]);
    expect(built.byEntity.get("c1")).toMatchObject({ served: 84, cited: 0 });
  });

  it("drops rows with no entityId: they name nothing this list can show", () => {
    expect(index([usageRow({ entityId: null })]).byEntity.size).toBe(0);
  });

  it("carries the as-of, so no caller can resolve a miss without one", () => {
    expect(index([], AS_OF).asOf).toBe(AS_OF);
  });
});

describe("usageFor: WHICH kind of nothing", () => {
  it("returns unmeasured for a source, with the reason", () => {
    const usage = usageFor(
      row({ id: "s1", kind: "SOURCE", measurable: false }),
      index(),
    );
    expect(usage).toEqual({ state: "unmeasured", reason: "source" });
  });

  it("calls any unmeasurable row a source: the only unmeasurable kind left", () => {
    const usage = usageFor(
      row({ id: "p1", kind: "ALWAYS_ON", measurable: false }),
      index(),
    );
    expect(usage).toEqual({ state: "unmeasured", reason: "source" });
  });

  it("returns unmeasured, NOT a zero, for a measurable row with no observation", () => {
    expect(usageFor(row({ id: "c1" }), index())).toEqual({
      state: "unmeasured",
      reason: "no-observation",
    });
  });

  it("distinguishes a row added since the last join from one the join looked at", () => {
    const fresh = row({ id: "new", createdAt: "2026-07-01T00:00:00.000Z" });
    const old = row({ id: "old", createdAt: "2026-01-01T00:00:00.000Z" });

    expect(usageFor(fresh, index())).toEqual({
      state: "unmeasured",
      reason: "not-yet-joined",
    });
    expect(usageFor(old, index())).toEqual({
      state: "unmeasured",
      reason: "no-observation",
    });
  });

  it("treats a workspace whose join has never run as not-yet-joined, not empty", () => {
    expect(usageFor(row({ id: "c1" }), index([], null as never))).toEqual({
      state: "unmeasured",
      reason: "not-yet-joined",
    });
  });

  // The backend keeps always-on atoms out of the payload entirely (the
  // always-on exclusion), so this row can only ever miss, and "always sent" is a
  // different sentence from "never served".
  it("names an always-on miss as always-on rather than as an absence of data", () => {
    expect(usageFor(row({ id: "pinned", kind: "ALWAYS_ON" }), index())).toEqual(
      {
        state: "unmeasured",
        reason: "always-on",
      },
    );
  });

  it("still shows an always-on row's real numbers when the payload has them", () => {
    const built = index([
      usageRow({ entityId: "pinned", served: 12, cited: 4 }),
    ]);
    expect(
      usageFor(row({ id: "pinned", kind: "ALWAYS_ON" }), built),
    ).toMatchObject({ state: "measured", served: 12, cited: 4 });
  });

  it("creates no phantom row for usage whose entity is gone", () => {
    const built = index([
      usageRow({ entityId: "deleted", served: 40, cited: 12 }),
    ]);
    const rows = [row({ id: "alive" })];

    expect(rows).toHaveLength(1);
    expect(usageFor(rows[0], built)).toMatchObject({ state: "unmeasured" });
  });
});

/**
 * A how-to counts its own opens and uses over its whole life,
 * and the columns name a window. A number we cannot stand behind is not
 * rendered, so the row says why it has none and its page shows the counts.
 */
describe("usageFor: a how-to is not measured by window", () => {
  const howToRow = (over: Partial<HowToSummary> = {}): KnowledgeRow =>
    row({
      id: "ht1",
      kind: "HOW_TO",
      // As `buildKnowledgeRows` files one.
      measurable: false,
      entity: {
        type: "howTo",
        data: {
          id: "ht1",
          title: "Cut a release",
          whenToUse: "When the release branch is green",
          spaceId: null,
          spaceName: null,
          status: "ACTIVE",
          version: 1,
          openCount: 12,
          citedCount: 4,
          lastOpenedAt: "2026-05-30T00:00:00.000Z",
          createdAt: "2026-05-01T00:00:00.000Z",
          updatedAt: "2026-05-01T00:00:00.000Z",
          heldCount: 0,
          lastEditor: null,
          ...over,
        },
      },
    });

  it("has no windowed number, and says it is a how-to", () => {
    expect(usageFor(howToRow(), index())).toEqual({
      state: "unmeasured",
      reason: "how-to",
    });
    expect(usageFor(howToRow(), indexAtomUsage([], null))).toMatchObject({
      reason: "how-to",
    });
  });

  it("ignores a join row that happens to share its id", () => {
    const built = index([usageRow({ entityId: "ht1", served: 99, cited: 1 })]);
    expect(usageFor(howToRow(), built)).toEqual({
      state: "unmeasured",
      reason: "how-to",
    });
  });

  // A lifetime `0 of 5` in a "Never cited" list read as this window would be
  // advice built on a number from another question.
  it("is in no usage list, not even Never sent", () => {
    const rows = [howToRow({ openCount: 5, citedCount: 0 })];
    for (const filter of [
      "NEVER_SENT",
      "NEVER_CITED",
      "GOING_QUIET",
      "USED",
    ] as const) {
      expect(filterByUsage(rows, index(), filter)).toEqual([]);
    }
  });
});

describe("isDeadWeight: the bar for ADVICE, which is not the bar for a number", () => {
  const dead = (over: Partial<MeasuredUsage> = {}): MeasuredUsage => ({
    state: "measured",
    served: 200,
    citableServed: 120,
    cited: 0,
    lastUsedAt: null,
    ...over,
  });

  it("holds for a rule served far past the floor and never cited", () => {
    expect(isDeadWeight(dead())).toBe(true);
  });

  it("refuses a single citable serve, which is a sample and not a verdict", () => {
    expect(isDeadWeight(dead({ citableServed: 1 }))).toBe(false);
  });

  it("switches exactly at the floor", () => {
    expect(
      isDeadWeight(dead({ citableServed: MIN_CITABLE_SERVES_FOR_ADVICE - 1 })),
    ).toBe(false);
    expect(
      isDeadWeight(dead({ citableServed: MIN_CITABLE_SERVES_FOR_ADVICE })),
    ).toBe(true);
  });

  it("refuses a rule that was cited, and a row with nothing citable", () => {
    expect(isDeadWeight(dead({ cited: 1 }))).toBe(false);
    expect(isDeadWeight(dead({ citableServed: 0 }))).toBe(false);
  });

  it("refuses every unmeasured row", () => {
    expect(isDeadWeight({ state: "unmeasured", reason: "always-on" })).toBe(
      false,
    );
    expect(
      isDeadWeight({ state: "unmeasured", reason: "not-yet-joined" }),
    ).toBe(false);
  });
});

describe("filterByUsage", () => {
  const built = index([
    usageRow({ entityId: "dead", served: 84, cited: 0 }),
    usageRow({ entityId: "thin", served: 2, cited: 0 }),
    usageRow({ entityId: "quiet", served: 30, cited: 3 }),
    usageRow({ entityId: "live", served: 40, cited: 19 }),
    usageRow({ entityId: "unasked", served: 60, citableServed: 0, cited: 0 }),
  ]);
  const rows = [
    row({ id: "dead" }),
    row({ id: "thin" }),
    row({ id: "quiet" }),
    row({ id: "live" }),
    row({ id: "unasked" }),
    row({ id: "never" }),
    row({ id: "doc", kind: "SOURCE", measurable: false }),
  ];

  it("puts served-but-never-cited in Never cited, and nothing else", () => {
    expect(filterByUsage(rows, built, "NEVER_CITED").map((r) => r.id)).toEqual([
      "dead",
      "thin",
    ]);
  });

  it("lists a thin uncited row that isDeadWeight would refuse to advise on", () => {
    const listed = filterByUsage(rows, built, "NEVER_CITED").map((r) => r.id);

    expect(listed).toContain("thin");
    expect(isDeadWeight(usageFor(row({ id: "thin" }), built))).toBe(false);
  });

  it("keeps a row with no citable serves out of Never cited", () => {
    expect(
      filterByUsage(rows, built, "NEVER_CITED").map((r) => r.id),
    ).not.toContain("unasked");
  });

  it("puts a row with no observation in Never sent, and nothing that was sent", () => {
    expect(filterByUsage(rows, built, "NEVER_SENT").map((r) => r.id)).toEqual([
      "never",
    ]);
  });

  it("keeps a document, a pinned rule and a row added since the last pass out of Never sent", () => {
    const edges = [
      row({ id: "never" }),
      row({ id: "doc", kind: "SOURCE", measurable: false }),
      row({ id: "pinned", kind: "ALWAYS_ON" }),
      // Created after `AS_OF`: the join has not had a chance to see it, which
      // is "come back tomorrow" and not a verdict.
      row({ id: "fresh", createdAt: "2026-07-01T00:00:00.000Z" }),
    ];

    expect(filterByUsage(edges, built, "NEVER_SENT").map((r) => r.id)).toEqual([
      "never",
    ]);
  });

  it("claims nothing is unsent before the first measurement pass", () => {
    const unmeasured = indexAtomUsage([], null);
    expect(filterByUsage(rows, unmeasured, "NEVER_SENT")).toEqual([]);
  });

  it("separates going quiet from used recently", () => {
    expect(filterByUsage(rows, built, "GOING_QUIET").map((r) => r.id)).toEqual([
      "quiet",
    ]);
    expect(filterByUsage(rows, built, "USED").map((r) => r.id)).toEqual([
      "live",
    ]);
  });

  it("never sweeps an unmeasured row into a usage bucket", () => {
    for (const filter of ["NEVER_CITED", "GOING_QUIET", "USED"] as const) {
      expect(filterByUsage(rows, built, filter).map((r) => r.id)).not.toContain(
        "doc",
      );
    }
    expect(filterByUsage(rows, built, "ALL")).toHaveLength(7);
  });
});

describe("sortByUsage", () => {
  const built = index([
    usageRow({ entityId: "wasted", served: 84, cited: 0 }),
    usageRow({ entityId: "alsoWasted", served: 12, cited: 0 }),
    usageRow({
      entityId: "used",
      served: 40,
      cited: 19,
      lastUsedAt: "2026-06-01T00:00:00.000Z",
    }),
  ]);

  it("ranks the most-served-never-cited first under Least used", () => {
    const rows = [
      row({ id: "used" }),
      row({ id: "alsoWasted" }),
      row({ id: "wasted" }),
    ];
    expect(sortByUsage(rows, built, "leastUsed").map((r) => r.id)).toEqual([
      "wasted",
      "alsoWasted",
      "used",
    ]);
  });

  it("ranks by citations under Most used", () => {
    const rows = [row({ id: "wasted" }), row({ id: "used" })];
    expect(sortByUsage(rows, built, "mostUsed").map((r) => r.id)).toEqual([
      "used",
      "wasted",
    ]);
  });

  it("sorts never-used last under Recently used, not first", () => {
    const rows = [row({ id: "wasted" }), row({ id: "used" })];
    expect(sortByUsage(rows, built, "recentlyUsed").map((r) => r.id)).toEqual([
      "used",
      "wasted",
    ]);
  });

  it("sorts unmeasured rows last in every usage ordering", () => {
    const rows = [
      row({ id: "doc", kind: "SOURCE", measurable: false }),
      row({ id: "used" }),
    ];
    for (const sort of ["leastUsed", "mostUsed"] as const) {
      expect(sortByUsage(rows, built, sort)[0].id).toBe("used");
    }
  });
});

describe("DEFAULT_KNOWLEDGE_SORT", () => {
  it("is Recently added", () => {
    expect(DEFAULT_KNOWLEDGE_SORT).toBe("recentlyAdded");
  });
});
