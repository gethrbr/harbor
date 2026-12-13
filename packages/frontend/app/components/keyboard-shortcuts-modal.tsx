import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
// The shared key cap.
import { Kbd } from "@/components/ui/kbd";
import { useCommandStore } from "@/stores/command";

export interface Shortcut {
  keys: string[];
  /** Second half of a two-key sequence - rendered after a "then". */
  then?: string[];
  label: string;
  contextNote?: string;
}

export interface ShortcutGroup {
  title: string;
  shortcuts: Shortcut[];
}

/** The keys the core binds: the `?` and `Esc` handlers and Review's list. */
const CORE_GROUPS: readonly ShortcutGroup[] = [
  {
    title: "General",
    shortcuts: [
      { keys: ["?"], label: "Show keyboard shortcuts" },
      { keys: ["Esc"], label: "Close dialog / panel" },
      { keys: ["Cmd", "B"], label: "Show or hide the sidebar" },
      // `km/search-palette.tsx`.
      { keys: ["Cmd", "K"], label: "Search everything" },
      // `GO_TO` in `hooks/use-global-shortcuts.ts`.
      { keys: ["G"], then: ["H"], label: "Go to Home" },
      { keys: ["G"], then: ["T"], label: "Go to Threads" },
      { keys: ["G"], then: ["F"], label: "Go to To fix" },
      { keys: ["G"], then: ["M"], label: "Go to Memory" },
      { keys: ["G"], then: ["P"], label: "Go to Projects" },
      { keys: ["G"], then: ["S"], label: "Go to Settings" },
    ],
  },
  {
    title: "Review",
    shortcuts: [
      { keys: ["J", "K"], label: "Move down / up" },
      { keys: ["X"], label: "Select" },
      { keys: ["A"], label: "Approve" },
      { keys: ["D"], label: "Dismiss" },
      { keys: ["U"], label: "Undo" },
    ],
  },
  {
    // `use-thread-keys.ts` and the j/k handler in `routes/app/km/threads.tsx`.
    title: "Threads",
    shortcuts: [
      { keys: ["J", "K"], label: "Next / previous thread" },
      { keys: ["Cmd", "Shift", "]"], label: "Next thread, from anywhere" },
      { keys: ["Cmd", "Shift", "["], label: "Previous thread, from anywhere" },
      { keys: ["Cmd", "1-9"], label: "Open the first to ninth thread" },
      { keys: ["Cmd", "N"], label: "New chat" },
      { keys: ["Cmd", "F"], label: "Find in the chat" },
      { keys: ["Ctrl", "`"], label: "Open or hide the terminal" },
      { keys: ["R"], label: "Write to the agent" },
      { keys: ["/"], label: "Search threads" },
      { keys: ["P"], label: "Pin or unpin the thread" },
      { keys: ["E"], label: "Mark the thread as done, or bring it back" },
      { keys: ["N"], label: "Rename the thread" },
      { keys: ["F6"], label: "Move to the list, chat, box or side panel" },
      { keys: ["Shift", "F6"], label: "Move back a place" },
      { keys: ["]"], label: "Show or hide the rules beside the chat" },
      { keys: ["Cmd", "Alt", "B"], label: "Show or hide the side panel" },
      { keys: ["Ctrl", "Tab"], label: "Next side panel tab" },
      { keys: ["Ctrl", "Shift", "Tab"], label: "Previous side panel tab" },
    ],
  },
  {
    // The box under the chat: `composer.tsx` and `use-thread-keys.ts`.
    title: "Chat box",
    shortcuts: [
      { keys: ["Cmd", "L"], label: "Write to the agent, from anywhere" },
      { keys: ["Enter"], label: "Send" },
      { keys: ["Esc"], label: "Stop the agent (in the box)" },
      { keys: ["Cmd", "/"], label: "Pick the model" },
      { keys: ["Cmd", "."], label: "Pick what the agent may do" },
      { keys: ["Cmd", "Shift", "."], label: "Pick the effort" },
      { keys: ["PageUp", "PageDown"], label: "Scroll the chat" },
      { keys: ["Cmd", "Up"], label: "Top of the chat" },
      { keys: ["Cmd", "Down"], label: "Foot of the chat" },
      { keys: ["Up"], label: "Bring back your last message (empty box)" },
      { keys: ["Cmd", "S"], label: "Stash the words in the box" },
      {
        keys: ["Cmd", "Shift", "D"],
        label: "Dictate: tap to start or stop, hold to talk (Mac app)",
      },
      {
        keys: ["Cmd", "Shift", "L"],
        label: "Switch the dictation language (in the box)",
      },
    ],
  },
];

/**
 * Every key this product actually binds, by group.
 *
 * This lists the shortcuts that are wired, not the ones we document, so it
 * must change with the handlers. Sources of truth: the `down` handler in
 * `hooks/use-global-shortcuts.ts`, the `keyHandlerRef` switch in
 * and `routes/app/context/recommendations.tsx`, and the Threads page's keys
 * (`components/km/threads/use-thread-keys.ts`).
 */
export function shortcutGroups(): ShortcutGroup[] {
  return [...CORE_GROUPS];
}

function ShortcutRow({ shortcut }: { shortcut: Shortcut }) {
  return (
    <div className="flex items-center justify-between gap-4 py-1">
      <span className="text-sm text-text-primary">
        {shortcut.label}
        {shortcut.contextNote && (
          <span className="ml-1 text-xs text-text-tertiary">
            ({shortcut.contextNote})
          </span>
        )}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {shortcut.keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
        {shortcut.then && (
          <>
            <span className="text-xs text-text-tertiary">then</span>
            {shortcut.then.map((key) => (
              <Kbd key={key}>{key}</Kbd>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

export function KeyboardShortcutsModal() {
  const { shortcutsOpen, closeShortcuts } = useCommandStore();
  const groups = shortcutGroups();

  return (
    <Dialog
      open={shortcutsOpen}
      onOpenChange={(open) => {
        if (!open) closeShortcuts();
      }}
    >
      <DialogContent className="max-h-[80vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <div className="grid gap-x-8 gap-y-5 pt-1 sm:grid-cols-2">
          {groups.map((group) => (
            <div key={group.title}>
              <p className="mb-2 text-xs font-medium uppercase tracking-wider text-text-tertiary">
                {group.title}
              </p>
              <div className="space-y-1">
                {group.shortcuts.map((shortcut) => (
                  <ShortcutRow
                    key={`${shortcut.label}-${shortcut.keys.join()}`}
                    shortcut={shortcut}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
