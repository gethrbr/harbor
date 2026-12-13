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
      // The sidebar's own Cmd+B handler in `ui/sidebar.tsx`.
      "Show or hide the sidebar",
      // The palette's own Cmd+K handler in `km/search-palette.tsx`.
      "Search everything",
      // The G prefix: `GO_TO` in `use-global-shortcuts.ts`.
      "Go to Home",
      "Go to Threads",
      "Go to To fix",
      "Go to Memory",
      "Go to Projects",
      "Go to Settings",
      // Review: the `keyHandlerRef` switch in `recommendations.tsx`.
      "Move down / up",
      "Select",
      "Approve",
      "Dismiss",
      "Undo",
      // Threads: `use-thread-keys.ts` and the j/k handler in `threads.tsx`.
      "Next / previous thread",
      "Next thread, from anywhere",
      "Previous thread, from anywhere",
      "Open the first to ninth thread",
      "New chat",
      "Find in the chat",
      // The terminal drawer: `terminal-drawer.tsx`.
      "Open or hide the terminal",
      "Write to the agent",
      "Search threads",
      "Pin or unpin the thread",
      "Mark the thread as done, or bring it back",
      "Rename the thread",
      // F6 regions, the side panel's keys (`use-thread-keys.ts`,
      // `page-regions.ts`) and the rail's own `]` (`memory-rail.tsx`).
      "Move to the list, chat, box or side panel",
      "Move back a place",
      "Show or hide the rules beside the chat",
      "Show or hide the side panel",
      "Next side panel tab",
      "Previous side panel tab",
      // Chat box: `composer.tsx` and the picker keys in `use-thread-keys.ts`.
      "Write to the agent, from anywhere",
      "Send",
      "Stop the agent (in the box)",
      "Pick the model",
      "Pick what the agent may do",
      "Pick the effort",
      "Scroll the chat",
      "Top of the chat",
      "Foot of the chat",
      "Bring back your last message (empty box)",
      "Stash the words in the box",
      "Dictate: tap to start or stop, hold to talk (Mac app)",
      "Switch the dictation language (in the box)",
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
    expect(titles).toEqual(["General", "Review", "Threads", "Chat box"]);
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
