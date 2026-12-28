import { describe, expect, it } from "vitest";

import { isInPlace, placeAt, PLACES } from "./places";

describe("places", () => {
  it("has To fix, then Memory (Vault, Graph, Blocked commands) and Projects", () => {
    expect(
      PLACES.map((place) => [place.label, place.tabs.map((tab) => tab.label)]),
    ).toEqual([
      ["To fix", ["To fix"]],
      ["Memory", ["Vault", "Graph", "Blocked commands"]],
      ["Projects", ["Overview", "Spaces", "Who gets what"]],
    ]);
  });

  it.each([
    ["/fix", "overview", "overview"],
    ["/knowledge", "memory", "vault"],
    ["/knowledge?agent=codex", "memory", "vault"],
    ["/knowledge?type=harbor", "memory", "vault"],
    ["/knowledge?type=learnings", "memory", "vault"],
    ["/knowledge?type=rules", "memory", "vault"],
    ["/knowledge?view=graph", "memory", "graph"],
    // The Graph of one kind is still the Graph.
    ["/knowledge?view=graph&type=notes", "memory", "graph"],
    ["/blocked", "memory", "blocked"],
    ["/changes", "memory", "vault"],
    ["/handoffs", "memory", "vault"],
    ["/review", "memory", "vault"],
    ["/library", "memory", "vault"],
    ["/knowledge/how-tos/how-1", "memory", "vault"],
    ["/library/graph", "memory", "vault"],
    ["/knowledge?type=notes", "memory", "vault"],
    ["/knowledge?repo=docs&type=notes&kind=feedback", "memory", "vault"],
    ["/knowledge?type=skills", "memory", "vault"],
    ["/skills", "memory", "vault"],
    ["/skills?agent=codex", "memory", "vault"],
    ["/tools", "memory", "vault"],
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
