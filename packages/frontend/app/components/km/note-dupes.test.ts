import { describe, expect, it } from "vitest";

import type { KnowledgeLink } from "./knowledge-links";
import { harborCopies, inHarbor, sameGroups, sameOrder } from "./note-dupes";

const link = (
  source: string,
  target: string,
  kind: KnowledgeLink["kind"] = "similar",
): KnowledgeLink => ({ source, target, kind });

describe("notes that say the same thing", () => {
  it("joins copies of copies into one group, by the lines that mean the same", () => {
    const same = sameGroups(
      [
        link("a", "b"),
        link("b", "c", "same-words"),
        link("d", "e", "double"),
        // A shared topic is not a copy.
        link("a", "f", "topic"),
      ],
      ["a", "b", "c", "d", "e", "f"],
    );
    expect(same.groups).toEqual([
      ["a", "b", "c"],
      ["d", "e"],
    ]);
    expect(same.byRow.get("c")).toEqual(["a", "b", "c"]);
    expect(same.byRow.has("f")).toBe(false);
  });

  it("counts only the rows in view, so a filter never leaves half a pair", () => {
    const same = sameGroups([link("a", "b"), link("b", "c")], ["a", "c"]);
    expect(same.groups).toEqual([]);
  });

  it("lists each group's rows side by side, where its first one was", () => {
    const rows = ["a", "x", "c", "b", "d"].map((id) => ({ id }));
    const same = sameGroups(
      [link("a", "b"), link("c", "d")],
      ["a", "b", "c", "d", "x"],
    );
    expect(sameOrder(rows, same).map((r) => r.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("knows a note Harbor already keeps as a rule in its project", () => {
    const copies = harborCopies([
      {
        source: { kind: "harbor", path: "harbor:1", line: null },
        repoId: "shop",
        text: "Never  run git stash",
      },
    ]);
    const note = {
      source: { kind: "claude-memory" as const, path: "/m/a.md", line: 1 },
      repoId: "shop",
      text: "never run git stash",
    };
    expect(inHarbor(note, copies)).toBe(true);
    expect(inHarbor({ ...note, repoId: "web" }, copies)).toBe(false);
    expect(
      inHarbor(
        {
          ...note,
          source: { kind: "claude-md", path: "/r/CLAUDE.md", line: 1 },
        },
        copies,
      ),
    ).toBe(false);
  });
});
