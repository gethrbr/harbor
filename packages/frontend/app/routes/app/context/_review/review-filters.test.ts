/**
 * The narrowing and ordering rules, on their own.
 *
 * Three of the falsifiers live here because they are properties of the rules
 * rather than of the render: search must span all four families, the
 * contributors sort must treat a draft as unmeasured rather than as zero, and
 * the window must never reorder what it slices.
 */
import { describe, expect, it } from "vitest";

import {
  ALL_SOURCES,
  buildSearchText,
  conflictMatchesReview,
  filterReviewRows,
  heldHowToMatchesReview,
  pagesToReach,
  parseReviewKind,
  parseReviewShown,
  parseReviewSort,
  REVIEW_PAGE_SIZE,
  reviewShownParam,
  reviewWindow,
  sortReviewRows,
  type ReviewFacts,
} from "./review-filters";

const row = (overrides: Partial<ReviewFacts> & { id: string }) => ({
  id: overrides.id,
  facts: {
    kind: "RULE",
    createdAt: "2026-08-12T10:00:00.000Z",
    contributorCount: 1,
    origin: "chat",
    search: "",
    ...overrides,
  } as ReviewFacts,
});

const factsOf = (r: { facts: ReviewFacts }) => r.facts;
const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id);

describe("Review: parsing the URL", () => {
  it("falls back rather than trusting a hand-typed param", () => {
    expect(parseReviewKind("RULE")).toBe("RULE");
    expect(parseReviewKind("CONFLICT")).toBe("CONFLICT");
    expect(parseReviewKind("HOW_TO")).toBe("HOW_TO");
    expect(parseReviewKind("nonsense")).toBe("ALL");
    expect(parseReviewKind(undefined)).toBe("ALL");
    expect(parseReviewSort("origin")).toBe("origin");
    expect(parseReviewSort("bogus")).toBe("newest");
  });
});

describe("Review: search spans every family", () => {
  it("matches a memory's content, not just a rule body", () => {
    const rows = [
      row({
        id: "rule",
        search: buildSearchText(["Prisma migrations are hand-authored"]),
      }),
      row({
        id: "memory",
        kind: "MEMORY",
        search: buildSearchText([
          null,
          undefined,
          "We never reset the prisma dev DB",
        ]),
      }),
      row({
        id: "other",
        search: buildSearchText(["Feature flags die with the feature"]),
      }),
    ];

    expect(ids(filterReviewRows(rows, { query: "prisma" }, factsOf))).toEqual([
      "rule",
      "memory",
    ]);
  });

  it("is case-insensitive and ignores surrounding whitespace", () => {
    const rows = [
      row({
        id: "a",
        search: buildSearchText(["Rollback notes ship with it"]),
      }),
    ];
    expect(
      ids(filterReviewRows(rows, { query: "  ROLLBACK " }, factsOf)),
    ).toEqual(["a"]);
  });
});

describe("Review: the three filters compose", () => {
  const rows = [
    row({
      id: "chat-rule",
      origin: "chat",
      kind: "RULE",
      search: "migrations",
    }),
    row({
      id: "gh-rule",
      origin: "GitHub",
      kind: "RULE",
      search: "migrations",
    }),
    row({
      id: "gh-memory",
      origin: "GitHub",
      kind: "MEMORY",
      search: "reviewer",
    }),
  ];

  it("narrows by kind, by origin and by query independently", () => {
    expect(ids(filterReviewRows(rows, { kind: "MEMORY" }, factsOf))).toEqual([
      "gh-memory",
    ]);
    expect(ids(filterReviewRows(rows, { source: "GitHub" }, factsOf))).toEqual([
      "gh-rule",
      "gh-memory",
    ]);
    expect(
      ids(filterReviewRows(rows, { source: ALL_SOURCES }, factsOf)),
    ).toHaveLength(3);
  });

  it("intersects when more than one is set", () => {
    expect(
      ids(
        filterReviewRows(
          rows,
          { source: "GitHub", query: "migrations" },
          factsOf,
        ),
      ),
    ).toEqual(["gh-rule"]);
  });
});

describe("Review: conflicts answer the same narrowing", () => {
  const search = buildSearchText([
    "Refunds are issued to store credit.",
    "Refunds go back to the original card.",
  ]);
  const state = { query: "", kind: "ALL", source: ALL_SOURCES } as const;

  it("matches either rule's text, case-blind, and nothing else", () => {
    expect(conflictMatchesReview(search, state)).toBe(true);
    expect(
      conflictMatchesReview(search, { ...state, query: " Store Credit " }),
    ).toBe(true);
    expect(
      conflictMatchesReview(search, { ...state, query: "original card" }),
    ).toBe(true);
    expect(conflictMatchesReview(search, { ...state, query: "deploy" })).toBe(
      false,
    );
  });

  it("is a kind of its own: shown under All kinds and Conflicts only", () => {
    expect(conflictMatchesReview(search, { ...state, kind: "CONFLICT" })).toBe(
      true,
    );
    for (const kind of ["RULE", "MEMORY"] as const) {
      expect(conflictMatchesReview(search, { ...state, kind })).toBe(false);
    }
  });

  it("no proposal row matches the Conflicts kind", () => {
    const rows = [row({ id: "rule" }), row({ id: "memory", kind: "MEMORY" })];
    expect(filterReviewRows(rows, { kind: "CONFLICT" }, factsOf)).toEqual([]);
  });

  it("hides while one source is picked", () => {
    expect(conflictMatchesReview(search, { ...state, source: "chat" })).toBe(
      false,
    );
  });
});

// a held how-to edit is a Review row from its own read,
// narrowed by the conflicts' rules.
describe("Review: held how-to edits answer the same narrowing", () => {
  const search = buildSearchText([
    "Release payments-service",
    "Cutting a new vX.Y.Z release of payments-service",
  ]);
  const state = { query: "", kind: "ALL", source: ALL_SOURCES } as const;

  it("matches the title or the when-line, case-blind", () => {
    expect(heldHowToMatchesReview(search, state)).toBe(true);
    expect(
      heldHowToMatchesReview(search, { ...state, query: " RELEASE payments" }),
    ).toBe(true);
    expect(heldHowToMatchesReview(search, { ...state, query: "vx.y.z" })).toBe(
      true,
    );
    expect(heldHowToMatchesReview(search, { ...state, query: "refund" })).toBe(
      false,
    );
  });

  it("is a kind of its own: shown under All kinds and How-tos only", () => {
    expect(heldHowToMatchesReview(search, { ...state, kind: "HOW_TO" })).toBe(
      true,
    );
    for (const kind of ["RULE", "MEMORY", "CONFLICT"] as const) {
      expect(heldHowToMatchesReview(search, { ...state, kind })).toBe(false);
    }
  });

  it("no proposal row matches the How-tos kind", () => {
    const rows = [row({ id: "rule" }), row({ id: "memory", kind: "MEMORY" })];
    expect(filterReviewRows(rows, { kind: "HOW_TO" }, factsOf)).toEqual([]);
  });

  it("hides while one source is picked", () => {
    expect(heldHowToMatchesReview(search, { ...state, source: "chat" })).toBe(
      false,
    );
  });
});

describe("Review: sorting", () => {
  const older = row({ id: "older", createdAt: "2026-08-10T10:00:00.000Z" });
  const newer = row({ id: "newer", createdAt: "2026-08-12T10:00:00.000Z" });

  it("orders by age in both directions without mutating the input", () => {
    const input = [older, newer];
    expect(ids(sortReviewRows(input, "newest", factsOf))).toEqual([
      "newer",
      "older",
    ]);
    expect(ids(sortReviewRows(input, "oldest", factsOf))).toEqual([
      "older",
      "newer",
    ]);
    expect(ids(input)).toEqual(["older", "newer"]);
  });

  it("sinks unmeasured rows under `contributors`, below every measured one", () => {
    const rows = [
      row({
        id: "draft",
        contributorCount: 0,
        createdAt: "2026-08-13T10:00:00.000Z",
      }),
      row({ id: "one", contributorCount: 1 }),
      row({ id: "four", contributorCount: 4 }),
    ];
    expect(ids(sortReviewRows(rows, "contributors", factsOf))).toEqual([
      "four",
      "one",
      "draft",
    ]);
  });

  it("clusters by origin, newest first inside a cluster", () => {
    const rows = [
      row({
        id: "gh-old",
        origin: "GitHub",
        createdAt: "2026-08-10T10:00:00.000Z",
      }),
      row({ id: "chat", origin: "chat" }),
      row({
        id: "gh-new",
        origin: "GitHub",
        createdAt: "2026-08-12T10:00:00.000Z",
      }),
    ];
    expect(ids(sortReviewRows(rows, "origin", factsOf))).toEqual([
      "chat",
      "gh-new",
      "gh-old",
    ]);
  });
});

describe("Review: the page window", () => {
  const many = Array.from({ length: REVIEW_PAGE_SIZE * 3 }, (_, i) =>
    row({ id: `row-${i}` }),
  );

  it("opens one page at a time and keeps the total honest", () => {
    const first = reviewWindow(many, 1);
    expect(first.rows).toHaveLength(REVIEW_PAGE_SIZE);
    expect(first.total).toBe(many.length);
    expect(first.to).toBe(REVIEW_PAGE_SIZE);

    const second = reviewWindow(many, 2);
    expect(second.rows).toHaveLength(REVIEW_PAGE_SIZE * 2);
    // Cumulative, not a slice: infinite scroll never drops what it has shown.
    expect(ids(second.rows).slice(0, REVIEW_PAGE_SIZE)).toEqual(
      ids(first.rows),
    );
  });

  it("stops growing at the end of the match set", () => {
    const page = reviewWindow(many, 99);
    expect(page.rows).toHaveLength(many.length);
    expect(page.to).toBe(page.total);
  });

  it("says how many pages an index needs, which is what `j` opens", () => {
    expect(pagesToReach(0)).toBe(1);
    expect(pagesToReach(REVIEW_PAGE_SIZE - 1)).toBe(1);
    expect(pagesToReach(REVIEW_PAGE_SIZE)).toBe(2);
    expect(pagesToReach(REVIEW_PAGE_SIZE * 2)).toBe(3);
  });
});

describe("`?shown=`, the window Back returns to", () => {
  it("counts rows, and leaves the first page without a param", () => {
    expect(reviewShownParam(1)).toBeNull();
    expect(reviewShownParam(4)).toBe(String(REVIEW_PAGE_SIZE * 4));
  });

  it("reads back the pages it wrote", () => {
    expect(parseReviewShown(reviewShownParam(4))).toBe(4);
    expect(parseReviewShown(null)).toBe(1);
  });

  it("rounds a count between pages up to the page that holds it", () => {
    expect(parseReviewShown(String(REVIEW_PAGE_SIZE + 1))).toBe(2);
    expect(parseReviewShown(String(REVIEW_PAGE_SIZE))).toBe(1);
  });

  it("treats a hand-typed value it cannot read as the first page", () => {
    for (const raw of ["", "0", "-50", "12.5", "lots"]) {
      expect(parseReviewShown(raw)).toBe(1);
    }
  });
});
