/**
 * Which folder a new chat runs in: a control in the composer opening a
 * list of the folders chats ran in, newest first, then the projects Harbor
 * lists: each one's name, and where it is set to the right. Type to find, Up
 * and Down, Enter, Escape. Under the list, in the app: "Open a folder..." for
 * any other folder, and "Chat with no project", which runs in ~/Harbor Chats.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Folder, FolderOpen, MessageSquare } from "lucide-react";

import { useMainCapabilities } from "@/components/km/project-menu";
import {
  COMPOSER_CONTROL,
  ControlCaret,
} from "@/components/km/threads/composer";
import { PopoverSurface } from "@/components/km/threads/composer-motion";
import { listMove } from "@/components/km/threads/list-keys";
import { shortFolder, threadsBridge } from "@/components/km/threads/model";
import { cn } from "@/lib/utils";

/** "Open a folder..." and "Chat with no project", under the list. */
const EXTRA_ROW =
  "flex h-[30px] w-full cursor-default select-none items-center gap-2 rounded-md px-2 text-left text-xs text-text-secondary outline-none hover:bg-text-primary/[0.06] hover:text-text-primary focus-visible:bg-text-primary/[0.06]";

/** A folder's last part, the name Harbor gives its project. */
function folderName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

export function FolderPicker({
  folder,
  folders,
  onFolder,
  disabled = false,
}: {
  folder: string | null;
  /** Folders chats ran in, newest first, then the listed projects. */
  folders: readonly string[];
  onFolder: (folder: string) => void;
  disabled?: boolean;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const capabilities = useMainCapabilities();
  // An app from before this update has no folder picker for chats.
  const canChoose =
    Boolean(threadsBridge()?.chatFolder) &&
    !(Array.isArray(capabilities) && !capabilities.includes("chatFolder"));

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    return words
      ? folders.filter((path) => path.toLowerCase().includes(words))
      : [...folders];
  }, [folders, query]);

  useEffect(() => {
    const at = folder ? shown.indexOf(folder) : -1;
    setActive(at >= 0 && !query ? at : 0);
    // Only a new list moves the highlight.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [shown]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-row="${active}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const pick = (path: string | undefined): void => {
    if (!path) return;
    onFolder(path);
    setOpen(false);
  };

  /** "Open a folder..." or "Chat with no project", through the app. */
  const choose = async (kind: "pick" | "plain"): Promise<void> => {
    const ask = threadsBridge()?.chatFolder;
    if (!ask) return;
    setFailed(null);
    // The native picker sits over the window: close the list under it.
    if (kind === "pick") setOpen(false);
    try {
      const reply = await ask(kind);
      if (reply.ok) pick(reply.folder);
      else if ("error" in reply) {
        setFailed(reply.error);
        setOpen(true);
      }
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
      setOpen(true);
    }
  };

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQuery("");
        if (!next) setFailed(null);
      }}
    >
      <PopoverPrimitive.Trigger
        disabled={disabled || (folders.length === 0 && !canChoose)}
        aria-label={`Folder: ${folder ?? "none"}`}
        className={COMPOSER_CONTROL}
      >
        <Folder aria-hidden />
        <span className="truncate">
          {folder ? folderName(folder) : "Pick a folder"}
        </span>
        <ControlCaret />
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        side="bottom"
        className="flex max-h-[20rem] w-[24rem] flex-col overflow-hidden"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          search.current?.focus();
        }}
      >
        <div className="flex h-10 flex-none items-center border-b border-border px-3.5">
          <input
            ref={search}
            value={query}
            role="combobox"
            aria-expanded
            aria-controls="new-chat-folders"
            aria-activedescendant={
              shown.length > 0 ? `new-chat-folder-${active}` : undefined
            }
            aria-autocomplete="list"
            aria-label="Search folders"
            placeholder="Find a folder"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              const to = listMove(event.key, active, shown.length, {
                query,
              });
              if (to !== null) {
                event.preventDefault();
                setActive(to);
              } else if (event.key === "Enter") {
                event.preventDefault();
                pick(shown[active]);
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary"
          />
        </div>
        <div
          ref={list}
          id="new-chat-folders"
          role="listbox"
          aria-label="Folders"
          className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
        >
          {shown.length === 0 ? (
            <p className="px-2.5 py-3 text-xs text-text-tertiary">
              {folders.length === 0
                ? "No folders yet. Open one below, or add a project on the Projects page."
                : "No folder matches."}
            </p>
          ) : (
            shown.map((path, index) => (
              <div
                key={path}
                id={`new-chat-folder-${index}`}
                data-row={index}
                role="option"
                aria-selected={path === folder}
                tabIndex={-1}
                onPointerMove={() => {
                  if (index !== active) setActive(index);
                }}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => pick(path)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    pick(path);
                  }
                }}
                className={cn(
                  "flex h-[30px] cursor-default select-none items-center gap-2 rounded-md pl-2 pr-2.5",
                  index === active && "bg-text-primary/[0.06]",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 flex-none rounded-full",
                    path === folder ? "bg-text-primary" : "bg-transparent",
                  )}
                />
                <span className="flex-none truncate text-xs text-text-primary">
                  {folderName(path)}
                </span>
                <span className="ml-auto min-w-0 truncate pl-3 text-right font-mono text-2xs text-text-tertiary">
                  {shortFolder(path)}
                </span>
              </div>
            ))
          )}
        </div>
        {canChoose && (
          <div className="flex-none border-t border-border px-1.5 py-1.5">
            {failed && (
              <p
                role="alert"
                className="px-2.5 pb-1.5 pt-1 text-2xs leading-4 text-destructive"
              >
                {failed}
              </p>
            )}
            <button
              type="button"
              onClick={() => void choose("pick")}
              className={EXTRA_ROW}
            >
              <FolderOpen aria-hidden className="size-3.5 flex-none" />
              Open a folder...
            </button>
            <button
              type="button"
              onClick={() => void choose("plain")}
              className={EXTRA_ROW}
            >
              <MessageSquare aria-hidden className="size-3.5 flex-none" />
              Chat with no project
            </button>
          </div>
        )}
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}
