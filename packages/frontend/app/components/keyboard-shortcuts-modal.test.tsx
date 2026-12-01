import { describe, expect, it } from "vitest";

import { shortcutGroups } from "./keyboard-shortcuts-modal";

const SHORTCUT_GROUPS = shortcutGroups();

const labels = SHORTCUT_GROUPS.flatMap((group) =>
  group.shortcuts.map((shortcut) => shortcut.label),
);
const titles = SHORTCUT_GROUPS.map((group) => group.title);

describe("shortcutGroups, the core's", () => {
  it("lists the keys that are actually wired, and nothing else", () => {
    expect(labels).toEqual([
      "Show keyboard shortcuts",
      "Close dialog / panel",
      // Review: the `keyHandlerRef` switch in `recommendations.tsx`.
      "Move down / up",
      "Select",
      "Approve",
      "Dismiss",
      "Undo",
    ]);
  });

  it("carries the keys Review used to print under its list", () => {
    const keysOf = (title: string): string[] =>
      (
        SHORTCUT_GROUPS.find((group) => group.title === title)?.shortcuts ?? []
      ).map((shortcut) => shortcut.keys.join("+"));

    expect(keysOf("Review")).toEqual(["J+K", "X", "A", "D", "U"]);
  });

  it("keeps no group that lost all its keys", () => {
    expect(titles).toEqual(["General", "Review"]);
    expect(SHORTCUT_GROUPS.every((group) => group.shortcuts.length > 0)).toBe(
      true,
    );
  });

  it("names no surface the product no longer has", () => {
    const gone =
      /\b(tasks?|issues?|boards?|backlog|cycles?|milestones?|my work)\b/i;
    expect(labels.filter((label) => gone.test(label))).toEqual([]);
    expect(titles.filter((title) => gone.test(title))).toEqual([]);
  });
});
