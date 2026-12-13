import { describe, expect, it } from "vitest";

import { isInPlace, placeAt, PLACES } from "./places";

describe("places", () => {
  it("has To fix, then Memory and Projects holding every other page as a tab", () => {
    expect(
      PLACES.map((place) => [place.label, place.tabs.map((tab) => tab.label)]),
    ).toEqual([
      ["To fix", ["To fix"]],
      [
        "Memory",
        [
          "Learnings",
          "Rules files",
          "Agent memory",
          "Skills",
          "Tools",
          "Blocked commands",
          "Handoffs",
          "Changes",
          "Graph",
        ],
      ],
      ["Projects", ["Overview", "Spaces", "Who gets what"]],
    ]);
  });

  it.each([
    ["/fix", "overview", "overview"],
    ["/knowledge", "memory", "rules"],
    ["/knowledge?agent=codex", "memory", "rules"],
    ["/knowledge?type=harbor", "memory", "learnings"],
    ["/knowledge?type=learnings", "memory", "learnings"],
    ["/knowledge?type=rules", "memory", "rules"],
    ["/knowledge?view=graph", "memory", "graph"],
    // The Graph of one kind is still the Graph.
    ["/knowledge?view=graph&type=notes", "memory", "graph"],
    ["/blocked", "memory", "blocked"],
    ["/changes", "memory", "changes"],
    ["/handoffs", "memory", "handoffs"],
    ["/review", "memory", "learnings"],
    ["/library", "memory", "learnings"],
    ["/knowledge/how-tos/how-1", "memory", "learnings"],
    ["/library/graph", "memory", "learnings"],
    ["/knowledge?type=notes", "memory", "notes"],
    ["/knowledge?repo=docs&type=notes&kind=feedback", "memory", "notes"],
    ["/knowledge?type=skills", "memory", "skills"],
    ["/skills", "memory", "skills"],
    ["/skills?agent=codex", "memory", "skills"],
    ["/tools", "memory", "tools"],
    ["/projects", "projects", "projects"],
    ["/projects/shop-api", "projects", "projects"],
    ["/spaces", "projects", "spaces"],
    ["/coverage", "projects", "coverage"],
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
    expect(isInPlace("/review", "memory")).toBe(true);
    expect(isInPlace("/review", "overview")).toBe(false);
    expect(isInPlace("/library", "memory")).toBe(true);
    expect(isInPlace("/skills", "memory")).toBe(true);
    expect(isInPlace("/fix", "overview")).toBe(true);
  });
});
