/**
 * "Open in editor" for a file in a chat or a diff: the file opens in the code
 * editor the app found (the one chosen under Settings, "Open files in", else
 * the first of Cursor, VS Code, Windsurf, Zed or Sublime Text on this
 * computer), and the button's tooltip names it. Only the desktop app can do
 * it, so in a browser or an older app the button is not drawn.
 */
import { FolderCode, SquareArrowOutUpRight } from "lucide-react";

import { useEditors } from "@/components/km/open-file";
import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/api/error-toast";
import { cn } from "@/lib/utils";

import { threadsBridge } from "./model";

/**
 * The file a chat line names, when it can be opened: a whole path on this
 * computer (`/Users/...`, `C:\...`) with no spaces around it. Null otherwise.
 */
export function editablePath(detail: string): string | null {
  const path = detail.trim();
  if (path === "" || /\s/.test(path)) return null;
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  return null;
}

/** Opens `path` in the editor; a failure says why in a toast. */
export async function openInEditor(path: string): Promise<boolean> {
  const open = threadsBridge()?.openInEditor;
  if (!open) return false;
  try {
    const reply = await open(path);
    if (reply.ok) return true;
    toastError("The file did not open", reply.error);
  } catch (failure) {
    toastError(
      "The file did not open",
      failure instanceof Error ? failure.message : undefined,
    );
  }
  return false;
}

/** A quiet icon button: "Open in Cursor". Nothing where the app cannot open files. */
export function OpenInEditorButton({
  path,
  className,
}: {
  path: string;
  className?: string;
}): React.ReactElement | null {
  // Checked before any query runs: a browser has neither the app nor its editors.
  if (!threadsBridge()?.openInEditor) return null;
  return <EditorButton path={path} className={className} />;
}

function EditorButton({
  path,
  className,
}: {
  path: string;
  className?: string;
}): React.ReactElement {
  const { choice } = useEditors();
  const label = choice ? `Open in ${choice.chosen}` : "Open in editor";
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`${label}: ${path}`}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        void openInEditor(path);
      }}
      className={cn(
        "size-5 flex-none rounded text-text-tertiary hover:text-text-primary [&_svg]:size-3",
        KM_FOCUS,
        className,
      )}
    >
      <SquareArrowOutUpRight aria-hidden />
    </Button>
  );
}

/** A diff's top line: "Open in Cursor" at its right. Nothing where the app cannot open files. */
export function OpenInEditorBar({
  path,
}: {
  path: string;
}): React.ReactElement | null {
  if (!threadsBridge()?.openInEditor) return null;
  return <EditorBar path={path} />;
}

function EditorBar({ path }: { path: string }): React.ReactElement {
  const { choice } = useEditors();
  const label = choice ? `Open in ${choice.chosen}` : "Open in editor";
  return (
    <div className="flex justify-end border-b border-border px-1.5 py-0.5 font-sans">
      <Button
        variant="ghost"
        size="sm"
        title={`${label}: ${path}`}
        onClick={() => void openInEditor(path)}
        className={cn(
          "h-6 gap-1.5 rounded-md px-1.5 text-xs font-normal text-text-tertiary hover:text-text-primary [&_svg]:size-3",
          KM_FOCUS,
        )}
      >
        <SquareArrowOutUpRight aria-hidden />
        {label}
      </Button>
    </div>
  );
}

/** Opens the folder `path` in the editor; a failure says why in a toast. */
export async function openFolderInEditor(path: string): Promise<boolean> {
  const open = threadsBridge()?.openFolderInEditor;
  if (!open) return false;
  try {
    const reply = await open(path);
    if (reply.ok) return true;
    toastError("The folder did not open", reply.error);
  } catch (failure) {
    toastError(
      "The folder did not open",
      failure instanceof Error ? failure.message : undefined,
    );
  }
  return false;
}

/**
 * A chat header's "Open folder in Cursor": the chat's folder in the editor
 * chosen under Settings. Nothing in a browser, an older app, or a chat with
 * no folder.
 */
export function OpenFolderButton({
  folder,
  className,
}: {
  folder: string | null | undefined;
  className?: string;
}): React.ReactElement | null {
  if (!folder || !threadsBridge()?.openFolderInEditor) return null;
  return <FolderButton folder={folder} className={className} />;
}

function FolderButton({
  folder,
  className,
}: {
  folder: string;
  className?: string;
}): React.ReactElement {
  const { choice } = useEditors();
  const label = choice
    ? `Open folder in ${choice.chosen}`
    : "Open folder in editor";
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={`${label}: ${folder}`}
      onClick={() => void openFolderInEditor(folder)}
      className={cn(
        "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
        KM_FOCUS,
        className,
      )}
    >
      <FolderCode aria-hidden />
    </Button>
  );
}
