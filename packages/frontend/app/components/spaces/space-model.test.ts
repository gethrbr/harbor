import { describe, expect, it } from "vitest";

import type { KnowledgeTreeSpace } from "@/lib/api/knowledge-tree";

import { bindChoices, remoteName, repoViews, spaceViews } from "./space-model";

const SHOP = "https://github.com/acme/shop-api";
const DOCS = "https://github.com/acme/docs";
const LOCAL = "https://local.harbor.invalid/abc123";

const BINDINGS = [
  { id: "b-shop", originUrl: SHOP, displayName: null, spaceId: "p-web" },
  { id: "b-docs", originUrl: DOCS, displayName: null, spaceId: null },
  { id: "b-notes", originUrl: LOCAL, displayName: "notes", spaceId: "p-web" },
];
const LISTED = [
  { id: "shop", name: "shop", path: "/code/shop", origin: SHOP },
  {
    id: "billing",
    name: "billing",
    path: "/code/billing",
    origin: "https://github.com/acme/billing",
  },
];
const TREE: KnowledgeTreeSpace[] = [
  { id: "p-web", name: "Web", icon: null, sources: [], rulesLive: 4 },
  { id: "p-ops", name: "Ops", icon: "⚙️", sources: [], rulesLive: 0 },
];

describe("the Spaces page's model", () => {
  it("names a remote by its last part", () => {
    expect(remoteName("https://github.com/acme/shop-api.git")).toBe("shop-api");
    expect(remoteName("https://github.com/acme/docs/")).toBe("docs");
  });

  it("names each repo by its folder, then its stored name, then its remote", () => {
    expect(repoViews(BINDINGS, LISTED).map((r) => [r.name, r.path])).toEqual([
      ["shop", "/code/shop"],
      ["docs", null],
      ["notes", null],
    ]);
  });

  it("gives each Space its repos", () => {
    const spaces = spaceViews(TREE, repoViews(BINDINGS, LISTED));
    expect(spaces.map((s) => [s.name, s.repos.map((r) => r.name)])).toEqual([
      ["Web", ["shop", "notes"]],
      ["Ops", []],
    ]);
  });

  it("offers a Space every bound repo from elsewhere and every project Harbor is off in", () => {
    const repos = repoViews(BINDINGS, LISTED);
    const spaces = spaceViews(TREE, repos);
    const ops = spaces.find((s) => s.id === "p-ops")!;
    expect(
      bindChoices(ops, spaces, repos).map((c) => [c.name, c.where]),
    ).toEqual([
      // Harbor is off in billing: it is turned on from Projects, not here.
      ["docs", "In no Space"],
      ["notes", "In Web"],
      ["shop", "In Web"],
    ]);
    const web = spaces.find((s) => s.id === "p-web")!;
    expect(bindChoices(web, spaces, repos).map((c) => c.name)).toEqual([
      "docs",
    ]);
  });
});
