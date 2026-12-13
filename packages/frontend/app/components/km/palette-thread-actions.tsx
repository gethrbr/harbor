/**
 * ⌘K on the Threads page: the open chat's actions, first in the palette. New
 * chat in its folder, rename, pin, done, fork, the terminal, the folder in the
 * editor, and handing the next message to another agent. The Threads page
 * publishes the chat (threads/thread-commands.ts); elsewhere this draws nothing.
 */
import {
  ArrowRightLeft,
  Check,
  FolderCode,
  GitFork,
  Pencil,
  Pin,
  PinOff,
  SquarePen,
  SquareTerminal,
  Undo2,
} from "lucide-react";

import { CommandGroup, CommandItem } from "@/components/ui/command";

import { AgentLogo } from "./agent-logo";
import {
  agentIdOf,
  agentName,
  isWritableAgent,
  threadsBridge,
} from "./threads/model";
import { useAgentCatalog } from "./threads/model-picker";
import { openFolderInEditor } from "./threads/open-in-editor";
import { canOpenTerminal, openTerminalFocused } from "./threads/terminal-model";
import { folderName } from "./threads/terminal-model";
import {
  type ThreadCommands,
  useThreadCommands,
} from "./threads/thread-commands";

/** The key that does the same on the page, shown at the row's end. */
function Hint({ keys }: { keys: string }): React.ReactElement {
  return (
    <span className="ml-auto flex-none font-mono text-2xs font-normal text-text-tertiary">
      {keys}
    </span>
  );
}

/**
 * The open chat's group. `onRun` closes the palette and then runs the action,
 * so a field it opens (rename) keeps the cursor.
 */
export function PaletteThreadActions({
  onRun,
}: {
  onRun: (action: () => void) => void;
}): React.ReactElement | null {
  const commands = useThreadCommands();
  // Off the Threads page nothing more is read.
  if (!commands) return null;
  return <ThreadActions commands={commands} onRun={onRun} />;
}

function ThreadActions({
  commands,
  onRun,
}: {
  commands: ThreadCommands;
  onRun: (action: () => void) => void;
}): React.ReactElement {
  const catalog = useAgentCatalog();
  const { info, actions } = commands;
  const folder = info.cwd;
  const others = info.canSwitch
    ? catalog.filter(
        (entry) =>
          entry.installed &&
          isWritableAgent(entry.vendor) &&
          entry.vendor !== info.vendor,
      )
    : [];
  const canEditor = Boolean(folder && threadsBridge()?.openFolderInEditor);
  // Values carry the chat's id, so they never match a chat row's or the Chat group's.
  const value = (label: string): string => `${label} (this chat ${info.id})`;

  return (
    <CommandGroup heading="This chat">
      {folder && (
        <CommandItem
          value={value("New chat here")}
          keywords={["new", "start", "chat", folderName(folder)]}
          onSelect={() => onRun(actions.newChat)}
        >
          <SquarePen className="text-text-tertiary" />
          <span className="min-w-0 truncate">
            New chat in {folderName(folder)}
          </span>
        </CommandItem>
      )}
      <CommandItem
        value={value("Rename chat")}
        keywords={["rename", "name", "title"]}
        onSelect={() => onRun(actions.rename)}
      >
        <Pencil className="text-text-tertiary" />
        Rename chat
        <Hint keys="N" />
      </CommandItem>
      <CommandItem
        value={value(info.pinned ? "Unpin chat" : "Pin chat")}
        keywords={["pin", "top"]}
        onSelect={() => onRun(actions.pin)}
      >
        {info.pinned ? (
          <PinOff className="text-text-tertiary" />
        ) : (
          <Pin className="text-text-tertiary" />
        )}
        {info.pinned ? "Unpin chat" : "Pin chat"}
        <Hint keys="P" />
      </CommandItem>
      <CommandItem
        value={value(info.done ? "Bring chat back" : "Mark chat as done")}
        keywords={["done", "archive", "finish"]}
        onSelect={() => onRun(actions.done)}
      >
        {info.done ? (
          <Undo2 className="text-text-tertiary" />
        ) : (
          <Check className="text-text-tertiary" />
        )}
        {info.done ? "Bring chat back" : "Mark chat as done"}
        <Hint keys="E" />
      </CommandItem>
      {info.canFork && (
        <CommandItem
          value={value("Fork chat")}
          keywords={["fork", "copy", "branch", "new chat"]}
          onSelect={() => onRun(actions.fork)}
        >
          <GitFork className="text-text-tertiary" />
          Fork chat
        </CommandItem>
      )}
      {folder && canOpenTerminal() && (
        <CommandItem
          value={value("Open terminal")}
          keywords={["terminal", "shell", "console"]}
          onSelect={() => onRun(() => openTerminalFocused(info.id))}
        >
          <SquareTerminal className="text-text-tertiary" />
          Open terminal
          <Hint keys="Ctrl+`" />
        </CommandItem>
      )}
      {folder && canEditor && (
        <CommandItem
          value={value("Open folder in editor")}
          keywords={["editor", "folder", "code", "cursor", "vs code"]}
          onSelect={() => onRun(() => void openFolderInEditor(folder))}
        >
          <FolderCode className="text-text-tertiary" />
          Open folder in editor
        </CommandItem>
      )}
      {others.map((entry) => {
        const id = agentIdOf(entry.vendor);
        return (
          <CommandItem
            key={entry.vendor}
            value={value(`Switch to ${entry.name}`)}
            keywords={["switch", "agent", "hand", entry.vendor]}
            onSelect={() => onRun(() => actions.switchAgent(entry.vendor))}
          >
            {id ? (
              <AgentLogo id={id} size={16} />
            ) : (
              <ArrowRightLeft className="text-text-tertiary" />
            )}
            Switch to {agentName(entry.vendor)}
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}
