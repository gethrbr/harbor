import { describe, expect, it } from "vitest";

import { isInPlace, placeAt, PLACES } from "./places";

describe("places", () => {
  it("has every sidebar page, Knowledge with its kinds and the Graph", () => {
    expect(
      PLACES.map((place) => [place.label, place.tabs.map((tab) => tab.label)]),
    ).toEqual([
      ["To fix", ["To fix"]],
      [
        "Knowledge",
        [
          "Graph",
          "Learnings",
          "Rules files",
          "Agent memory",
          "Skills",
          "Tools",
        ],
      ],
      ["Blocked commands", ["Blocked commands"]],
      ["Spaces", ["Spaces"]],
      ["Who gets what", ["Who gets what"]],
      ["Changes", ["Changes"]],
      ["Handoffs", ["Handoffs"]],
    ]);
  });

  it.each([
    ["/fix", "overview", "overview"],
    ["/knowledge", "knowledge", "rules"],
    ["/knowledge?agent=codex", "knowledge", "rules"],
    ["/knowledge?type=harbor", "knowledge", "learnings"],
    ["/knowledge?type=learnings", "knowledge", "learnings"],
    ["/knowledge?type=rules", "knowledge", "rules"],
    ["/knowledge?view=graph", "knowledge", "graph"],
    // The Graph of one kind is still the Graph.
    ["/knowledge?view=graph&type=notes", "knowledge", "graph"],
    ["/blocked", "blocked", "blocked"],
    ["/coverage", "coverage", "coverage"],
    ["/changes", "changes", "changes"],
    ["/handoffs", "handoffs", "handoffs"],
    ["/review", "knowledge", "learnings"],
    ["/library", "knowledge", "learnings"],
    ["/knowledge/how-tos/how-1", "knowledge", "learnings"],
    ["/library/graph", "knowledge", "learnings"],
    ["/knowledge?type=notes", "knowledge", "notes"],
    ["/knowledge?repo=docs&type=notes&kind=feedback", "knowledge", "notes"],
    ["/knowledge?type=skills", "knowledge", "skills"],
    ["/skills", "knowledge", "skills"],
    ["/skills?agent=codex", "knowledge", "skills"],
    ["/tools", "knowledge", "tools"],
  ])("puts %s in %s, on the %s tab", (url, placeId, tabId) => {
    const [pathname = "", search = ""] = url.split("?");
    const found = placeAt(pathname, search);
    expect(found?.place.id).toBe(placeId);
    expect(found?.tab.id).toBe(tabId);
  });

  it.each(["/graph", "/map", "/first-open", "/settings"])(
    "leaves %s on its own",
    (pathname) => {
      expect(placeAt(pathname)).toBeNull();
    },
  );

  it("does not take a page whose name only starts like a tab's", () => {
    expect(placeAt("/fixes")).toBeNull();
    expect(placeAt("/knowledge-old")).toBeNull();
  });

  it("answers whether a page lights a place's row", () => {
    expect(isInPlace("/review", "knowledge")).toBe(true);
    expect(isInPlace("/review", "overview")).toBe(false);
    expect(isInPlace("/library", "knowledge")).toBe(true);
    expect(isInPlace("/skills", "knowledge")).toBe(true);
    expect(isInPlace("/fix", "overview")).toBe(true);
  });
});
