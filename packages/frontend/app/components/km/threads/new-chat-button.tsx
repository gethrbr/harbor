/**
 * The Threads header's New chat: shadcn's split button (ButtonGroup with a
 * DropdownMenu, ui.shadcn.com/docs/components/base/button-group). The main
 * half starts a chat as Cmd+N does; the chevron starts one right away in a
 * folder chats ran in, newest first.
 */
import { ChevronDown } from "lucide-react";

import type { AgentThread } from "@/components/km/threads/model";
import { shortFolder } from "@/components/km/threads/model";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** How many folders the menu lists; the composer's folder picker has them all. */
const MENU_FOLDERS = 10;

/** A folder a new chat can start in, with the repo and branch its newest chat saw. */
export interface FolderRow {
  readonly path: string;
  readonly name: string;
  readonly repo: string | null;
  readonly branch: string | null;
}

/** The folders chats ran in, newest first (as `recentFolders`), each with its repo and branch. */
export function folderRows(
  threads: readonly AgentThread[],
  folders: readonly string[],
): FolderRow[] {
  return folders.map((path) => {
    const newest = threads.find((thread) => thread.cwd === path);
    return {
      path,
      name: path.split("/").filter(Boolean).pop() ?? path,
      repo: newest?.repo ?? null,
      branch: newest?.branch ?? null,
    };
  });
}

/** "repo · branch", leaving out the repo when it is the folder's own name. */
function whereLine(row: FolderRow): string | null {
  const parts = [row.repo === row.name ? null : row.repo, row.branch].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function NewChatButton({
  folders,
  onNew,
  onNewIn,
  newDisabled = false,
}: {
  folders: readonly FolderRow[];
  /** New chat as Settings > Chats starts it (Cmd+N). */
  onNew: () => void;
  /** New chat, started in this folder. */
  onNewIn: (folder: string) => void;
  /** The main half only: New chat is already open. */
  newDisabled?: boolean;
}): React.ReactElement {
  const shown = folders.slice(0, MENU_FOLDERS);
  return (
    <ButtonGroup aria-label="New chat">
      <Button
        variant="outline"
        size="sm"
        onClick={onNew}
        disabled={newDisabled}
        title="New chat (Cmd+N)"
      >
        New chat
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {/* The split button's small half: 28px tall, the chevron 6px in each side. */}
          <Button
            variant="outline"
            size="sm"
            className="px-1.5"
            aria-label="New chat in a folder"
            title="New chat in a folder"
            disabled={shown.length === 0}
          >
            <ChevronDown aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          <DropdownMenuLabel>New chat in</DropdownMenuLabel>
          {shown.map((row) => {
            const where = whereLine(row);
            return (
              <DropdownMenuItem
                key={row.path}
                title={shortFolder(row.path)}
                onSelect={() => onNewIn(row.path)}
                className="justify-between gap-3"
              >
                <span className="truncate">{row.name}</span>
                {where && (
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    {where}
                  </span>
                )}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}
