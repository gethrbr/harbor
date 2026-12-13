/**
 * Stashed drafts: Cmd+S in the box puts its words aside and empties it, and
 * the box's Stashed menu brings them back, in any chat. Kept on this computer
 * (localStorage), newest first, `MAX_STASHED` at most.
 *
 * Different from the per-chat draft (drafts.ts), which only remembers what is
 * in the box: a stash is words you chose to set aside to write something else
 * first.
 */
import { useSyncExternalStore } from "react";

import { Archive } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import { MAX_DRAFT } from "./drafts";
import { agoLabel } from "./model";

const STORE = "harbor.threads.stashed";
/** The most stashes kept; the oldest goes first. */
export const MAX_STASHED = 20;

export interface Stashed {
  readonly id: string;
  readonly text: string;
  /** ISO time it was stashed. */
  readonly at: string;
}

let cache: Stashed[] | null = null;
const listeners = new Set<() => void>();

function read(): Stashed[] {
  if (cache) return cache;
  let parsed: unknown = [];
  try {
    parsed = JSON.parse(window.localStorage.getItem(STORE) ?? "[]");
  } catch {
    parsed = [];
  }
  cache = Array.isArray(parsed)
    ? parsed.filter(
        (entry): entry is Stashed =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as Stashed).id === "string" &&
          typeof (entry as Stashed).text === "string" &&
          typeof (entry as Stashed).at === "string",
      )
    : [];
  return cache;
}

function write(next: Stashed[]): void {
  cache = next;
  try {
    window.localStorage.setItem(STORE, JSON.stringify(next));
  } catch {
    // Storage full or blocked: kept for this run of the app.
  }
  for (const listener of listeners) listener();
}

const EMPTY: Stashed[] = [];

/** The stashes, newest first. */
export function useStashed(): Stashed[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (typeof window === "undefined" ? EMPTY : read()),
    () => EMPTY,
  );
}

/** Put words aside; false when there are none. */
export function stashWords(text: string, now: Date = new Date()): boolean {
  if (text.trim() === "") return false;
  const entry: Stashed = {
    id: `${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
    text: text.slice(0, MAX_DRAFT),
    at: now.toISOString(),
  };
  write([entry, ...read()].slice(0, MAX_STASHED));
  return true;
}

/** Take one back out (it leaves the list); null when it is gone. */
export function takeStashed(id: string): string | null {
  const found = read().find((entry) => entry.id === id);
  if (!found) return null;
  write(read().filter((entry) => entry.id !== id));
  return found.text;
}

export function clearStashed(): void {
  write([]);
}

/** For tests: forget the cache, so storage is read again. */
export function resetStashCache(): void {
  cache = null;
}

/** The words a restore leaves in the box: the stash alone, or after what is there. */
export function restoredText(box: string, stashed: string): string {
  return box.trim() === ""
    ? stashed
    : `${box.replace(/\s+$/, "")}\n\n${stashed}`;
}

/** The first line, short, for the menu. */
export function stashPreview(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 60).trimEnd()}...` : line;
}

/** The box's Stashed menu; nothing while nothing is stashed. */
export function StashButton({
  onRestore,
  disabled,
  className,
}: {
  onRestore: (text: string) => void;
  disabled: boolean;
  className: string;
}): React.ReactElement | null {
  const stashed = useStashed();
  if (stashed.length === 0) return null;
  const now = new Date();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Stashed drafts, ${stashed.length}`}
          title="Words you set aside with Cmd+S"
          className={cn(className, "tabular-nums")}
        >
          <Archive aria-hidden />
          {stashed.length}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[300px]">
        <DropdownMenuLabel className="text-2xs font-normal text-text-tertiary">
          Stashed, newest first
        </DropdownMenuLabel>
        {stashed.map((entry) => (
          <DropdownMenuItem
            key={entry.id}
            onSelect={() => {
              const text = takeStashed(entry.id);
              if (text !== null) onRestore(text);
            }}
            className="gap-2 text-xs"
          >
            <span dir="auto" className="min-w-0 flex-1 truncate">
              {stashPreview(entry.text)}
            </span>
            <span className="flex-none tabular-nums text-text-tertiary">
              {agoLabel(entry.at, now)}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
