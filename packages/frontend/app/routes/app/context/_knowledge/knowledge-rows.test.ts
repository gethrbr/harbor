import { describe, expect, it } from "vitest";

import type { Convention, ConventionKind } from "@/lib/api/conventions";
import type { Fact } from "@/lib/api/facts";
import type { HowToSummary } from "@/lib/api/how-tos";
import type { KnowledgeTree } from "@/lib/api/knowledge-tree";

import {
  buildKnowledgeRows,
  type KnowledgeRow,
  spaceLabel,
} from "./knowledge-rows";

function convention(over: Partial<Convention> & { id: string }): Convention {
  return {
    body: `body-${over.id}`,
    category: "CODING",
    source: "MANUAL",
    status: "ACTIVE",
    kind: "CONVENTION",
    context: null,
    injectionCount: 0,
    scopeLevel: "WORKSPACE",
    workspaceId: "w1",
    spaceId: null,
    createdById: "u1",
    ownerId: null,
    lastReviewedAt: null,
    recommendationId: null,
    agentRole: null,
    alwaysInject: false,
    autoApproved: false,
    autoProvisional: false,
    createdBy: { id: "u1", name: "u", email: "u@x.com" },
    owner: null,
    space: null,
    recommendation: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  } as Convention;
}

function memory(over: Partial<Fact> & { id: string }): Fact {
  return {
    name: `memory-${over.id}`,
    description: "",
    content: "",
    type: "REFERENCE",
    category: "OTHER",
    source: "MANUAL",
    status: "ACTIVE",
    injectionCount: 0,
    scopeLevel: "WORKSPACE",
    workspaceId: "w1",
    spaceId: null,
    createdById: "u1",
    ownerId: null,
    lastReviewedAt: null,
    createdBy: { id: "u1", name: "u", email: "u@x.com" },
    owner: null,
    space: null,
    createdAt: "2026-01-03T00:00:00.000Z",
    updatedAt: "2026-01-03T00:00:00.000Z",
    ...over,
  } as Fact;
}

const emptyTree: KnowledgeTree = {
  workspaceRoot: { sources: [] },
  spaces: [],
};

describe("buildKnowledgeRows", () => {
  it("does not double-count a shared always-on rule returned by both endpoints", () => {
    const pinned = convention({ id: "c1", alwaysInject: true });

    const rows = buildKnowledgeRows({
      conventions: [pinned, convention({ id: "c2" })],
      alwaysOn: [pinned],
      memories: undefined,
      tree: emptyTree,
    });

    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.id === "c1")).toHaveLength(1);
    expect(rows.find((row) => row.id === "c1")?.kind).toBe("ALWAYS_ON");
  });

  it("keeps an always-on rule that only the always-on endpoint returns", () => {
    const rows = buildKnowledgeRows({
      conventions: [convention({ id: "c1" })],
      alwaysOn: [convention({ id: "p1", alwaysInject: true })],
      memories: undefined,
      tree: emptyTree,
    });

    expect(rows.map((row) => row.id).sort()).toEqual(["c1", "p1"]);
  });

  it("splits conventions into RULE / PATTERN / GOTCHA, with pinned winning", () => {
    const rows = buildKnowledgeRows({
      conventions: [
        convention({ id: "r", kind: "CONVENTION" }),
        convention({ id: "p", kind: "PATTERN" }),
        convention({ id: "g", kind: "GOTCHA" }),
        convention({ id: "a", kind: "GOTCHA", alwaysInject: true }),
      ],
      alwaysOn: undefined,
      memories: undefined,
      tree: emptyTree,
    });

    const kindOf = (id: string) => rows.find((row) => row.id === id)?.kind;
    expect(kindOf("r")).toBe("RULE");
    expect(kindOf("p")).toBe("PATTERN");
    expect(kindOf("g")).toBe("GOTCHA");
    expect(kindOf("a")).toBe("ALWAYS_ON");
  });

  it("absorbs all four kinds into one list", () => {
    const rows = buildKnowledgeRows({
      conventions: [convention({ id: "c1" })],
      alwaysOn: [convention({ id: "a1", alwaysInject: true })],
      memories: [memory({ id: "m1" })],
      tree: {
        workspaceRoot: {
          sources: [
            {
              id: "src1",
              name: "architecture.pdf",
              sourceType: "FILE",
              status: "ACTIVE",
              url: null,
              fileName: "architecture.pdf",
              fileSizeBytes: 10,
              tags: [],
              lastExtractedAt: null,
              extractionError: null,
              scopeLevel: "WORKSPACE",
              spaceId: null,
              contentTruncatedAt: null,
              contentReadTo: null,
              createdById: "u1",
              createdAt: "2026-01-04T00:00:00.000Z",
              conventionCount: 0,
            },
          ],
        },
        spaces: [],
      },
    });

    expect([...new Set(rows.map((row) => row.kind))].sort()).toEqual([
      "ALWAYS_ON",
      "MEMORY",
      "RULE",
      "SOURCE",
    ]);
  });

  // The `Added by` filter is an equality on this field across three payload
  // shapes, so the merge is where "one list, one person column" is either true
  // or quietly false for one of them.
  describe("addedBy", () => {
    const dana = {
      id: "u2",
      name: "Dana Levi",
      email: "dana@harbor.dev",
      avatar: null,
    };

    const source = (over: Record<string, unknown>) => ({
      id: "src1",
      name: "architecture.pdf",
      sourceType: "FILE" as const,
      status: "ACTIVE" as const,
      url: null,
      fileName: "architecture.pdf",
      fileSizeBytes: 10,
      tags: [],
      lastExtractedAt: null,
      extractionError: null,
      scopeLevel: "WORKSPACE" as const,
      spaceId: null,
      contentTruncatedAt: null,
      contentReadTo: null,
      createdById: "u2",
      createdAt: "2026-01-04T00:00:00.000Z",
      conventionCount: 0,
      ...over,
    });

    it("carries the person off a rule, a memory and a source alike", () => {
      const rows = buildKnowledgeRows({
        conventions: [convention({ id: "c1", createdBy: dana })],
        alwaysOn: undefined,
        memories: [memory({ id: "m1", createdBy: dana })],
        tree: {
          workspaceRoot: { sources: [source({ createdBy: dana })] },
          spaces: [],
        },
      });

      expect(rows.map((row) => row.addedBy?.id)).toEqual(["u2", "u2", "u2"]);
    });

    it("is null for a source whose payload predates the column", () => {
      const rows = buildKnowledgeRows({
        conventions: undefined,
        alwaysOn: undefined,
        memories: undefined,
        tree: { workspaceRoot: { sources: [source({})] }, spaces: [] },
      });

      expect(rows[0].addedBy).toBeNull();
    });
  });

  describe("measurable", () => {
    it("is false for a source: a document is not an atom", () => {
      const rows = buildKnowledgeRows({
        conventions: undefined,
        alwaysOn: undefined,
        memories: undefined,
        tree: {
          workspaceRoot: { sources: [] },
          spaces: [
            {
              id: "proj1",
              name: "Platform",
              icon: null,
              rulesLive: 0,
              sources: [
                {
                  id: "src1",
                  name: "runbook.md",
                  sourceType: "FILE",
                  status: "ACTIVE",
                  url: null,
                  fileName: "runbook.md",
                  fileSizeBytes: 1,
                  tags: [],
                  lastExtractedAt: null,
                  extractionError: null,
                  scopeLevel: "PROJECT",
                  spaceId: "proj1",
                  contentTruncatedAt: null,
                  contentReadTo: null,
                  createdById: "u1",
                  createdAt: "2026-01-05T00:00:00.000Z",
                  conventionCount: 0,
                },
              ],
            },
          ],
        },
      });

      expect(rows[0].measurable).toBe(false);
      expect(rows[0].spaceNames).toEqual(["Platform"]);
    });

    it.each<ConventionKind>(["CONVENTION", "PATTERN", "GOTCHA"])(
      "is true for a %s convention: no kind is excluded from measurement",
      (kind) => {
        const rows = buildKnowledgeRows({
          conventions: [convention({ id: `c-${kind}`, kind })],
          alwaysOn: undefined,
          memories: undefined,
          tree: emptyTree,
        });

        expect(rows[0].measurable).toBe(true);
      },
    );

    it("is true for a rule and a memory", () => {
      const rows = buildKnowledgeRows({
        conventions: [convention({ id: "c1" })],
        alwaysOn: undefined,
        memories: [memory({ id: "m1" })],
        tree: emptyTree,
      });

      expect(rows.every((row) => row.measurable)).toBe(true);
    });
  });

  it("orders newest first, which is Q3's pre-readiness default", () => {
    const rows = buildKnowledgeRows({
      conventions: [
        convention({ id: "old", createdAt: "2026-01-01T00:00:00.000Z" }),
        convention({ id: "new", createdAt: "2026-06-01T00:00:00.000Z" }),
      ],
      alwaysOn: undefined,
      memories: undefined,
      tree: emptyTree,
    });

    expect(rows.map((row) => row.id)).toEqual(["new", "old"]);
  });

  describe("a how-to", () => {
    const howTo = (over: Partial<HowToSummary> = {}): HowToSummary => ({
      id: "ht1",
      title: "Cut a release",
      whenToUse: "When the release branch is green",
      spaceId: "proj1",
      spaceName: "Platform",
      status: "ACTIVE",
      version: 3,
      openCount: 12,
      citedCount: 4,
      lastOpenedAt: "2026-10-13T09:00:00.000Z",
      createdAt: "2026-09-30T09:00:00.000Z",
      updatedAt: "2026-10-12T09:00:00.000Z",
      heldCount: 0,
      lastEditor: { id: "u2", name: "Dana Levi", avatarUrl: "https://a/x.png" },
      ...over,
    });
    const rowsFor = (howTos: HowToSummary[]) =>
      buildKnowledgeRows({
        conventions: undefined,
        alwaysOn: undefined,
        memories: undefined,
        tree: emptyTree,
        howTos,
      });

    it("becomes a HOW_TO row filed in its Space", () => {
      const [row] = rowsFor([howTo()]);

      expect(row).toMatchObject({
        id: "ht1",
        kind: "HOW_TO",
        title: "Cut a release",
        status: "ACTIVE",
        scopeLevel: "PROJECT",
        spaceId: "proj1",
        spaceIds: ["proj1"],
        spaceNames: ["Platform"],
        // When it was first written, not its last edit: the Added column
        // and the "Recently added" sort read this.
        createdAt: "2026-09-30T09:00:00.000Z",
        // Its counts are lifetime, the columns windowed: see `usageFor`.
        measurable: false,
      });
      expect(row.entity).toEqual({ type: "howTo", data: howTo() });
      // Found by what it is for, not only by its title.
      expect(row.search).toBe("cut a release when the release branch is green");
    });

    it("names its last editor in the Added by shape", () => {
      const [row] = rowsFor([howTo()]);

      expect(row.addedBy).toEqual({
        id: "u2",
        name: "Dana Levi",
        email: null,
        avatar: "https://a/x.png",
        external: null,
        basis: "created",
      });
      expect(rowsFor([howTo({ lastEditor: null })])[0].addedBy).toBeNull();
    });

    it("reads a pending first version as Draft, and archived as Archived", () => {
      const rows = rowsFor([
        howTo({ id: "p", status: "PENDING" }),
        howTo({ id: "a", status: "ARCHIVED" }),
      ]);

      expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
        p: "DRAFT",
        a: "ARCHIVED",
      });
    });

    it("is a workspace row when it has no Space", () => {
      const [row] = rowsFor([howTo({ spaceId: null, spaceName: null })]);

      expect(row).toMatchObject({
        scopeLevel: "WORKSPACE",
        spaceIds: [],
        spaceNames: [],
      });
      expect(spaceLabel(row).text).toBe("Workspace");
    });
  });

  it("survives every payload being undefined mid-flight", () => {
    expect(
      buildKnowledgeRows({
        conventions: undefined,
        alwaysOn: undefined,
        memories: undefined,
        tree: undefined,
      }),
    ).toEqual([]);
  });
});

describe("a rule's Space set", () => {
  const twoSpaces: KnowledgeTree = {
    workspaceRoot: { sources: [] },
    spaces: [
      { id: "p1", name: "Platform", icon: null, rulesLive: 0, sources: [] },
      { id: "p2", name: "Frontend", icon: null, rulesLive: 0, sources: [] },
    ],
  };

  const rowFor = (over: Partial<Convention>): KnowledgeRow =>
    buildKnowledgeRows({
      conventions: [convention({ id: "c1", ...over })],
      alwaysOn: undefined,
      memories: undefined,
      tree: twoSpaces,
    })[0];

  it("carries every target, and names them off the tree", () => {
    const row = rowFor({
      scopeLevel: "PROJECT",
      spaceId: "p1",
      spaceIds: ["p1", "p2"],
      space: { id: "p1", name: "Platform" },
    });

    expect(row.spaceIds).toEqual(["p1", "p2"]);
    expect(row.spaceNames).toEqual(["Platform", "Frontend"]);
    expect(spaceLabel(row)).toEqual({
      text: "Platform",
      extra: 1,
      names: ["Platform", "Frontend"],
      unnamed: 0,
    });
  });

  // The server's own fallback: a row written before the column existed carries
  // the mirror alone, and both must resolve to the same one-Space reach.
  it("falls back to the mirror when the set is absent", () => {
    const row = rowFor({
      scopeLevel: "PROJECT",
      spaceId: "p1",
      space: { id: "p1", name: "Platform" },
    });

    expect(row.spaceIds).toEqual(["p1"]);
    expect(spaceLabel(row)).toEqual({
      text: "Platform",
      extra: 0,
      names: ["Platform"],
      unnamed: 0,
    });
  });

  it("counts a Space it cannot name", () => {
    const row = rowFor({
      scopeLevel: "PROJECT",
      spaceId: "p1",
      spaceIds: ["p1", "p9"],
      space: { id: "p1", name: "Platform" },
    });

    expect(row.spaceNames).toEqual(["Platform"]);
    expect(spaceLabel(row)).toEqual({
      text: "Platform",
      extra: 1,
      names: ["Platform"],
      unnamed: 1,
    });
  });

  it("names the mirror target with no tree at all", () => {
    const row = buildKnowledgeRows({
      conventions: [
        convention({
          id: "c1",
          scopeLevel: "PROJECT",
          spaceId: "p1",
          spaceIds: ["p1", "p2"],
          space: { id: "p1", name: "Platform" },
        }),
      ],
      alwaysOn: undefined,
      memories: undefined,
      tree: undefined,
    })[0];

    expect(spaceLabel(row)).toEqual({
      text: "Platform",
      extra: 1,
      names: ["Platform"],
      unnamed: 1,
    });
  });

  it("says Workspace when the row is filed at the root", () => {
    expect(spaceLabel(rowFor({}))).toEqual({
      text: "Workspace",
      extra: 0,
      names: [],
      unnamed: 0,
    });
  });

  // Nothing readable, so nothing nameable: the count is the only honest thing
  // left to print, and it beats a blank cell that reads as "workspace-wide".
  it("counts anonymous Spaces rather than claiming the workspace", () => {
    const row = rowFor({
      scopeLevel: "PROJECT",
      spaceId: "p8",
      spaceIds: ["p8", "p9"],
    });

    expect(spaceLabel(row)).toEqual({
      text: "2 Spaces",
      extra: 0,
      names: [],
      unnamed: 2,
    });
  });
});
