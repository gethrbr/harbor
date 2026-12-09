// Harbor's rules moved from `/knowledge` to `/library` when the knowledge
// manager took `/knowledge`. Every way into a rule, a new rule or the how-tos
// list must land on the library, with its params intact.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { getKindPageLink } from "@/components/kg/kg-graph-model";
import { harborRulePath } from "@/components/km/paths";
import type { KgAtom } from "@/lib/api/kg";
import {
  HOW_TOS_LIST_PATH,
  LIBRARY_PATH,
  NEW_RULE_PATH,
  rulePath,
} from "@/lib/constants/routes";
import { resolveTrail } from "@/lib/navigation/breadcrumb-trail";
import { STORED_FACT_ATOM_TYPE, STORED_FACT_ID_KEY } from "@/lib/stored-values";

import routes from "../../routes";

interface RouteEntry {
  path?: string;
  file: string;
  children?: RouteEntry[];
}

function flatten(entries: RouteEntry[]): RouteEntry[] {
  return entries.flatMap((e) => [e, ...flatten(e.children ?? [])]);
}

function atom(extra: Partial<KgAtom> & Record<string, unknown>): KgAtom {
  return {
    id: "ka_1",
    tags: [],
    body: "Use pnpm",
    confidence: 1,
    lastAccessedAt: "2026-12-01T00:00:00.000Z",
    reverted: false,
    edges: [],
    ...extra,
  } as KgAtom;
}

describe("links into Harbor's rules", () => {
  it("/library is a route, served by the restored library page", () => {
    const entry = flatten(routes as RouteEntry[]).find(
      (e) => e.path === "library",
    );
    expect(entry?.file).toBe("routes/app/context/library.tsx");
    const appDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../..",
    );
    expect(existsSync(path.join(appDir, entry?.file ?? "missing"))).toBe(true);
    // The knowledge manager keeps `/knowledge`; how-tos keep their page.
    const paths = flatten(routes as RouteEntry[]).map((e) => e.path);
    expect(paths).toContain("knowledge");
    expect(paths).toContain("knowledge/how-tos/:howToId");
  });

  it("opens a rule or a memory with ?edit=<id>", () => {
    expect(LIBRARY_PATH).toBe("/library");
    expect(rulePath("conv 1")).toBe("/library?edit=conv%201");
  });

  it("starts a new rule with ?new=rule", () => {
    expect(NEW_RULE_PATH).toBe("/library?new=rule");
  });

  it("lists the how-tos as a kind of the library, and a how-to's crumb goes back there", () => {
    expect(HOW_TOS_LIST_PATH).toBe("/library?kind=HOW_TO");
    expect(resolveTrail("/knowledge/how-tos/h1")[0]).toEqual({
      label: "Harbor's rules",
      to: "/library?kind=HOW_TO",
    });
    expect(resolveTrail("/library")).toEqual([{ label: "Harbor's rules" }]);
  });

  it("the graph opens a rule and a memory in the library", () => {
    expect(
      getKindPageLink(atom({ type: "convention", conventionId: "c1" })),
    ).toEqual({ to: "/library?edit=c1", label: "Open in Harbor's rules" });
    expect(
      getKindPageLink(
        atom({ type: STORED_FACT_ATOM_TYPE, [STORED_FACT_ID_KEY]: "f1" }),
      ),
    ).toEqual({ to: "/library?edit=f1", label: "Open in Harbor's rules" });
  });

  it("a Harbor rule in the knowledge manager links to its library page; a file does not", () => {
    expect(harborRulePath("harbor:conv_api_port")).toBe(
      "/library?edit=conv_api_port",
    );
    expect(harborRulePath("harbor:")).toBeNull();
    expect(harborRulePath("/repo/CLAUDE.md")).toBeNull();
  });
});
