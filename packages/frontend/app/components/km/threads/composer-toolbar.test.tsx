import { describe, expect, it } from "vitest";

import { foldedKeys, type ToolbarItem } from "./composer-toolbar";

const item = (key: string, priority: number, pinned = false): ToolbarItem => ({
  key,
  priority,
  pinned,
  node: null,
});

const ITEMS = [
  item("attach", 110, true),
  item("agent", 100, true),
  item("folder", 90, true),
  item("effort", 20),
  item("mode", 40),
  item("worktree", 30),
];
const WIDTHS = new Map([
  ["attach", 30],
  ["agent", 100],
  ["folder", 100],
  ["effort", 80],
  ["mode", 100],
  ["worktree", 200],
]);

describe("which controls fold into the more menu", () => {
  it("folds nothing when they all fit", () => {
    expect([...foldedKeys(ITEMS, WIDTHS, 700)]).toEqual([]);
  });

  it("folds the lowest priority first, leaving room for the more button", () => {
    // 615 wide in all; without effort 534, plus the button 563.
    expect([...foldedKeys(ITEMS, WIDTHS, 600)]).toEqual(["effort"]);
  });

  it("keeps a narrow, lower one where a wider, higher one does not fit", () => {
    // Worktree (200) does not fit beside mode, but effort (80) does.
    expect([...foldedKeys(ITEMS, WIDTHS, 500)]).toEqual(["worktree"]);
  });

  it("never folds attach, agent or folder", () => {
    expect([...foldedKeys(ITEMS, WIDTHS, 100)].sort()).toEqual([
      "effort",
      "mode",
      "worktree",
    ]);
  });
});
