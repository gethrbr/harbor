import { describe, expect, it } from "vitest";

import {
  ageLine,
  agoLabel,
  isStale,
  shortAge,
  sortFrom,
  sortRows,
  staleFrom,
  useLine,
  withSort,
  withStale,
} from "./note-age";

const NOW = new Date("2026-12-07T12:00:00Z");
const daysAgo = (n: number): string =>
  new Date(NOW.getTime() - n * 86_400_000).toISOString();

describe("how old a note is", () => {
  it("says when it was added and when it changed, only from what the scan knows", () => {
    expect(
      ageLine({ addedAt: "2026-10-16T09:00:00Z", writtenAt: daysAgo(2) }, NOW),
    ).toBe("Added Oct 16 · changed 2 days ago");
    // Never changed since it was made: one fact.
    expect(ageLine({ addedAt: daysAgo(3), writtenAt: daysAgo(3) }, NOW)).toBe(
      "Added Dec 4",
    );
    expect(ageLine({ writtenAt: daysAgo(40) }, NOW)).toBe(
      "Changed 5 weeks ago",
    );
    expect(ageLine({ writtenAt: null }, NOW)).toBeNull();
    expect(
      ageLine({ addedAt: "2024-05-01T00:00:00Z", writtenAt: daysAgo(0) }, NOW),
    ).toBe("Added May 1, 2024 · changed today");
  });

  it("says use only when it is measured", () => {
    expect(useLine({ usedCount: null })).toBeNull();
    expect(useLine({ usedCount: 0 })).toBe("Not used in the last 30 days");
    expect(useLine({ usedCount: 1 })).toBe("Used once in the last 30 days");
    expect(useLine({ usedCount: 7 })).toBe("Used 7 times in the last 30 days");
  });

  it("words and short ages", () => {
    expect(agoLabel(daysAgo(1), NOW)).toBe("yesterday");
    expect(agoLabel(daysAgo(200), NOW)).toBe("6 months ago");
    expect(agoLabel(daysAgo(800), NOW)).toBe("2 years ago");
    expect(shortAge(daysAgo(3), NOW)).toBe("3d");
    expect(shortAge(daysAgo(21), NOW)).toBe("3w");
    expect(shortAge(daysAgo(120), NOW)).toBe("4mo");
    expect(shortAge(null, NOW)).toBeNull();
  });

  it("is old at 90 days without a change; Harbor's rules, with no file, never are", () => {
    expect(isStale({ writtenAt: daysAgo(90) }, NOW)).toBe(true);
    expect(isStale({ writtenAt: daysAgo(89) }, NOW)).toBe(false);
    expect(isStale({ writtenAt: null }, NOW)).toBe(false);
  });

  it("sorts newest or oldest by the last change, undated rows last, ties in file order", () => {
    const rows = [
      { id: "a", writtenAt: daysAgo(10) },
      { id: "harbor", writtenAt: null },
      { id: "b", writtenAt: daysAgo(1) },
      { id: "c", writtenAt: daysAgo(10) },
    ];
    expect(sortRows(rows, "newest").map((r) => r.id)).toEqual([
      "b",
      "a",
      "c",
      "harbor",
    ]);
    expect(sortRows(rows, "oldest").map((r) => r.id)).toEqual([
      "a",
      "c",
      "b",
      "harbor",
    ]);
    expect(sortRows(rows, "file")).toEqual(rows);
  });

  it("keeps the order and the old filter in the address", () => {
    const params = withStale(
      withSort(new URLSearchParams("type=notes"), "oldest"),
      true,
    );
    expect(params.toString()).toBe("type=notes&sort=oldest&old=1");
    expect(sortFrom(params)).toBe("oldest");
    expect(staleFrom(params)).toBe(true);
    expect(sortFrom(new URLSearchParams("sort=sideways"))).toBe("file");
    expect(withSort(withStale(params, false), "file").toString()).toBe(
      "type=notes",
    );
  });
});
