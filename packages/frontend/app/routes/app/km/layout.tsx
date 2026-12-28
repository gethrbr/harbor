/**
 * The knowledge manager's screens: First open, Needs you, Knowledge, Every
 * prompt, Map and History (plan, section 4).
 *
 * One frame for all of them: the screens fill the card edge to edge with their
 * own scrolling panes, and ⌘Z takes back the last decision on every one.
 * ⌘K, the command palette, is the app shell's (`search-palette.tsx`).
 *
 * The app rescans this Mac when a rules file changes on disk (an edit in the
 * editor, a `git checkout`); the layout listens for every scan, so the page
 * that is open shows the new words, not only First look.
 */
import { useEffect } from "react";

import { Outlet } from "react-router";

import { useLaunchScan } from "@/components/km/launch-scan";
import { undoLastDecision } from "@/components/km/session-store";
import { isOverlayOpen, isTypingTarget } from "@/lib/keyboard";

export default function KnowledgeManagerLayout(): React.ReactElement {
  // Every finished scan fetches the knowledge reads again (`launch-scan.ts`).
  useLaunchScan();
  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      const command = event.metaKey || event.ctrlKey;
      if (!command || event.altKey || event.shiftKey) return;
      // ⌘Z in a text field or behind a dialog/command palette is theirs.
      if (
        event.key.toLowerCase() === "z" &&
        !isTypingTarget(event) &&
        !isOverlayOpen()
      ) {
        event.preventDefault();
        void undoLastDecision();
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);

  return (
    <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col bg-background">
      <Outlet />
    </div>
  );
}
