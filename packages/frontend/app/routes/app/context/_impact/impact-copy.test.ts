/**
 * The framing rules on Home: counts are never invented, but the page leads with
 * what happened and says a comparison only when it is good news.
 */
import { describe, expect, it } from "vitest";

import {
  firstActiveIndex,
  longerWindow,
  parseImpactWindow,
  previousLine,
  runningTotal,
  shortDate,
} from "./impact-copy";

describe("previousLine", () => {
  it("says growth as a percent once it is at least 10%", () => {
    expect(previousLine(9, 4, 30)).toEqual({
      direction: "up",
      text: "Up 125% on the 30 days before",
    });
  });

  it("says small growth as the earlier count", () => {
    expect(previousLine(105, 100, 7)?.text).toBe(
      "Up from 100 the 7 days before",
    );
  });

  it("calls a first window new, not up from zero", () => {
    expect(previousLine(9, 0, 30)?.text).toBe("New in the last 30 days");
  });

  it("calls an equal window steady", () => {
    expect(previousLine(5, 5, 30)).toEqual({
      direction: "flat",
      text: "Steady with the 30 days before",
    });
  });

  it("says nothing about a dip, a zero, or an all-time count", () => {
    expect(previousLine(3, 10, 30)).toBeNull();
    expect(previousLine(0, 10, 30)).toBeNull();
    expect(previousLine(30, null, 30)).toBeNull();
  });
});

describe("runningTotal", () => {
  it("adds each day to the days before it", () => {
    expect(runningTotal([1, 0, 2, 0])).toEqual([1, 1, 3, 3]);
    expect(runningTotal([])).toEqual([]);
  });
});

describe("windows", () => {
  it("reads the window from the URL, 30 by default", () => {
    expect(parseImpactWindow("7")).toBe(7);
    expect(parseImpactWindow("365")).toBe(30);
    expect(parseImpactWindow(null)).toBe(30);
  });

  it("offers the next longer window, none past 90", () => {
    expect(longerWindow(7)).toBe(30);
    expect(longerWindow(30)).toBe(90);
    expect(longerWindow(90)).toBeNull();
  });
});

describe("shortDate", () => {
  it("adds the year only when it is not this year", () => {
    const now = new Date("2026-11-08T12:00:00Z");
    expect(shortDate("2026-05-21T12:00:00Z", now)).not.toMatch(/2026/);
    expect(shortDate("2025-10-15T12:00:00Z", now)).toMatch(/2025/);
  });
});

describe("firstActiveIndex", () => {
  it("starts one day before the first count in any series", () => {
    expect(firstActiveIndex([0, 0, 0, 3, 1], [0, 0, 0, 0, 2])).toBe(2);
    expect(firstActiveIndex([5, 0], [0, 0])).toBe(0);
    expect(firstActiveIndex([0, 0], [0, 0])).toBeNull();
  });
});
