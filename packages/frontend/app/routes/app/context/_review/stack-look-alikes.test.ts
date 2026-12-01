import { describe, expect, it } from "vitest";

import {
  LOOK_ALIKE_THRESHOLD,
  type LookAlikeFacts,
  lookAlikeWords,
  stackLookAlikes,
  suggestionLookAlike,
  suggestionRowCount,
  wordOverlap,
} from "./stack-look-alikes";

interface Row {
  id: string;
  kind: string;
  text: string;
  /** A conflict row, which must never stack. */
  conflict?: boolean;
}

const factsOf = (row: Row): LookAlikeFacts | null =>
  row.conflict ? null : { kind: row.kind, text: row.text };

const ids = (clusters: Row[][]): string[][] =>
  clusters.map((cluster) => cluster.map((row) => row.id));

describe("lookAlikeWords", () => {
  it("lowercases, strips punctuation and drops the stopwords", () => {
    expect([...lookAlikeWords("Run the linter, before EVERY commit!")]).toEqual(
      ["run", "linter", "before", "every", "commit"],
    );
  });

  it("reads every run of digits as one `#`", () => {
    // So "Bump to 1.2" and "Bump to 1.3" are the same words.
    expect([...lookAlikeWords("Bump node to 20.11.1")]).toEqual([
      "bump",
      "node",
      "#",
    ]);
    expect(lookAlikeWords("Bump node to 22.3")).toEqual(
      lookAlikeWords("Bump node to 20.11.1"),
    );
  });

  it("keeps a word's apostrophe inside it", () => {
    expect([...lookAlikeWords("Don't force-push")]).toEqual([
      "dont",
      "force",
      "push",
    ]);
  });

  it("keeps the words that turn a rule around", () => {
    // "not", "never" and "always" carry the claim; they are not stopwords.
    expect(lookAlikeWords("Never use npm")).toContain("never");
    expect(lookAlikeWords("Do not use npm")).toContain("not");
  });
});

describe("wordOverlap", () => {
  it("is shared words over all words (Jaccard)", () => {
    const a = new Set(["run", "linter", "commit"]);
    const b = new Set(["run", "linter", "push"]);
    expect(wordOverlap(a, b)).toBe(2 / 4);
  });

  it("is 0 when either side has no words, so an empty title never stacks", () => {
    expect(wordOverlap(new Set(), new Set())).toBe(0);
    expect(wordOverlap(new Set(["run"]), new Set())).toBe(0);
  });
});

describe("stackLookAlikes", () => {
  it("stacks same-kind rows that share at least half their words", () => {
    const rows: Row[] = [
      { id: "a", kind: "RULE", text: "Run the linter before every commit" },
      { id: "b", kind: "RULE", text: "Always run the linter before a commit" },
      { id: "c", kind: "RULE", text: "Hosting is per region in three tiers" },
    ];

    expect(ids(stackLookAlikes(rows, factsOf))).toEqual([["a", "b"], ["c"]]);
  });

  it("never stacks two kinds, however alike they read", () => {
    const rows: Row[] = [
      { id: "rule", kind: "RULE", text: "Run the linter before every commit" },
      {
        id: "gotcha",
        kind: "GOTCHA",
        text: "Run the linter before every commit",
      },
    ];

    expect(ids(stackLookAlikes(rows, factsOf))).toEqual([["rule"], ["gotcha"]]);
  });

  it("never stacks a conflict, even with its own twin", () => {
    // A conflict has no checkbox and its own decision; `factsOf` says null.
    const rows: Row[] = [
      { id: "s", kind: "RULE", text: "Run the linter before every commit" },
      {
        id: "conflict",
        kind: "RULE",
        text: "Run the linter before every commit",
        conflict: true,
      },
    ];

    expect(ids(stackLookAlikes(rows, factsOf))).toEqual([["s"], ["conflict"]]);
  });

  it("leaves a row that looks like nothing else as a cluster of one", () => {
    const rows: Row[] = [
      { id: "only", kind: "RULE", text: "Deploys run from main only" },
    ];

    expect(ids(stackLookAlikes(rows, factsOf))).toEqual([["only"]]);
  });

  it("stacks at exactly half, and not below it", () => {
    // {a, b, c} and {a, b, d}: 2 shared of 4 = 0.5.
    const half: Row[] = [
      { id: "x", kind: "RULE", text: "alpha bravo charlie" },
      { id: "y", kind: "RULE", text: "alpha bravo delta" },
    ];
    // {a, b, c} and {a, d, e}: 1 shared of 5 = 0.2.
    const less: Row[] = [
      { id: "x", kind: "RULE", text: "alpha bravo charlie" },
      { id: "y", kind: "RULE", text: "alpha delta echo" },
    ];

    expect(LOOK_ALIKE_THRESHOLD).toBe(0.5);
    expect(ids(stackLookAlikes(half, factsOf))).toEqual([["x", "y"]]);
    expect(ids(stackLookAlikes(less, factsOf))).toEqual([["x"], ["y"]]);
  });

  it("is transitive: a chain of rewordings is one stack", () => {
    // a~b (3 of 5 = 0.6) and b~c (3 of 5 = 0.6), while a and c share only
    // 2 of 6. One suggestion said three ways.
    const rows: Row[] = [
      { id: "a", kind: "RULE", text: "alpha bravo charlie delta" },
      { id: "b", kind: "RULE", text: "bravo charlie delta echo" },
      { id: "c", kind: "RULE", text: "charlie delta echo foxtrot" },
    ];

    expect(
      wordOverlap(lookAlikeWords(rows[0].text), lookAlikeWords(rows[2].text)),
    ).toBeLessThan(0.5);
    expect(ids(stackLookAlikes(rows, factsOf))).toEqual([["a", "b", "c"]]);
  });

  it("keeps the input order, so a newest-first list leads each stack with its newest", () => {
    const rows: Row[] = [
      { id: "new-hosting", kind: "RULE", text: "Hosting is per region" },
      { id: "new-lint", kind: "RULE", text: "Run the linter before commit" },
      {
        id: "old-hosting",
        kind: "RULE",
        text: "Hosting is per region, monthly",
      },
      { id: "old-lint", kind: "RULE", text: "Run linter before each commit" },
    ];

    expect(ids(stackLookAlikes(rows, factsOf))).toEqual([
      ["new-hosting", "old-hosting"],
      ["new-lint", "old-lint"],
    ]);
  });

  it("holds the same stacks from 0.45 to 0.6", () => {
    // The demo measurement's stability, on a connector-shaped fixture: one
    // Slack thread restating a rule, a second restating a gotcha, and
    // bystanders that share a word or two with them.
    const rows: Row[] = [
      {
        id: "r1",
        kind: "RULE",
        text: "Use pnpm for all installs in the monorepo",
      },
      { id: "r2", kind: "RULE", text: "Use pnpm for installs in the monorepo" },
      {
        id: "r3",
        kind: "RULE",
        text: "Always use pnpm for installs in this monorepo",
      },
      {
        id: "g1",
        kind: "GOTCHA",
        text: "The staging database resets every Sunday night",
      },
      {
        id: "g2",
        kind: "GOTCHA",
        text: "Staging database resets every Sunday",
      },
      { id: "x1", kind: "RULE", text: "Pin the node version in the monorepo" },
      { id: "x2", kind: "RULE", text: "Hosting is per region in three tiers" },
    ];
    const at = (threshold: number): string[][] =>
      ids(stackLookAlikes(rows, factsOf, threshold));

    const expected = [["r1", "r2", "r3"], ["g1", "g2"], ["x1"], ["x2"]];
    for (const threshold of [0.45, 0.5, 0.55, 0.6]) {
      expect(at(threshold)).toEqual(expected);
    }
  });
});

describe("suggestionLookAlike", () => {
  it("reads a rule's lead sentence, the text its row shows", () => {
    const body =
      "Run the linter before every commit on any branch. It catches the import order rules that CI enforces later, and a red build costs every developer a rerun of every job in the pipeline.";

    expect(suggestionLookAlike({ type: "CONVENTION", body })).toEqual({
      kind: "CONVENTION",
      text: "Run the linter before every commit on any branch.",
    });
  });

  it("reads a memory's name, which is its row's title", () => {
    expect(
      suggestionLookAlike({
        type: "FACT",
        body: "raw capture",
        fact: { name: "Staging resets on Sunday" },
      }).text,
    ).toBe("Staging resets on Sunday");
  });

  it("falls back to the body for a captured memory with no entity yet", () => {
    expect(
      suggestionLookAlike({
        type: "FACT",
        body: "Staging resets on Sunday",
        fact: null,
      }).text,
    ).toBe("Staging resets on Sunday");
  });
});

describe("suggestionRowCount", () => {
  const suggestion = (
    id: string,
    body: string,
    extra: { sourceId?: string; type?: string; createdAt?: string } = {},
  ) => ({
    id,
    type: extra.type ?? "CONVENTION",
    body,
    sourceId: extra.sourceId ?? null,
    createdAt: extra.createdAt ?? "2026-10-01T10:00:00.000Z",
  });

  it("is 0 for no suggestions", () => {
    expect(suggestionRowCount([])).toBe(0);
  });

  it("counts a Space fan-out once, then stacks it with its look-alikes", () => {
    const recs = [
      // One learning fanned out to three Spaces: one row before stacking.
      suggestion("f1", "Run the linter before every commit", { sourceId: "s" }),
      suggestion("f2", "Run the linter before every commit", { sourceId: "s" }),
      suggestion("f3", "Run the linter before every commit", { sourceId: "s" }),
      // Its look-alike, said elsewhere: the same stack.
      suggestion("l1", "Always run the linter before a commit"),
      // And something else entirely.
      suggestion("p1", "Hosting is per region in three tiers"),
    ];

    expect(suggestionRowCount(recs)).toBe(2);
  });

  it("counts a payload with no body as a row of its own, without throwing", () => {
    // The sidebar count reads this on every route.
    const bare = { id: "x", sourceId: null, createdAt: "2026-10-01" };

    expect(suggestionRowCount([bare, { ...bare, id: "y" }])).toBe(2);
  });

  it("keeps different kinds apart", () => {
    const recs = [
      suggestion("a", "Run the linter before every commit"),
      suggestion("b", "Run the linter before every commit", { type: "GOTCHA" }),
    ];

    expect(suggestionRowCount(recs)).toBe(2);
  });
});
