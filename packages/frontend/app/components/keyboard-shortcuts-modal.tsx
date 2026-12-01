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
];

/**
 * Every key this product actually binds, by group.
 *
 * This lists the shortcuts that are wired, not the ones we document, so it
 * must change with the handlers. Sources of truth: the `down` handler in
 * `hooks/use-global-shortcuts.ts`, the `keyHandlerRef` switch in
 * and `routes/app/context/recommendations.tsx`.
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
